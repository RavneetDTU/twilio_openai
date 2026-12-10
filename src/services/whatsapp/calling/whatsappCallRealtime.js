// OpenAI Realtime session for one WhatsApp call.
// Uses the same prompt, voice, and check_capacity_for_date tool as a phone call.
// Audio is PCM 24 kHz on this socket. The phone SIP session is not used.

import WebSocket from 'ws';
import logger from '../../../utils/logger.js';
import { capacityToolOutput, getAvailableCapacityForDate } from '../../capacityService.js';
import { AVAILABILITY_TIME_PARAM } from '../../restaurantAvailabilityService.js';

const CLOSING_PHRASES = [
    'look forward to welcoming you',
    'look forward to speaking with you',
    'have a wonderful day',
];

const CHECK_CAPACITY_TOOL = {
    type: 'function',
    name: 'check_capacity_for_date',
    description: 'Check how many seats are left in the sitting that covers a booking date and time. Call this BEFORE confirming any reservation.',
    parameters: {
        type: 'object',
        properties: {
            date: {
                type: 'string',
                description: 'The booking date in YYYY-MM-DD format (e.g. "2026-05-22")',
            },
            time: AVAILABILITY_TIME_PARAM,
        },
        required: ['date', 'time'],
    },
};

export class WhatsAppRealtimeSession {
    constructor(persona, { onAgentPcm, onClosing, playbackRemainingMs }) {
        this.persona = persona;
        this.onAgentPcm = onAgentPcm;
        this.onClosing = onClosing;
        this.playbackRemainingMs = playbackRemainingMs;
        this.ws = null;
        this.closed = false;
        this.greetingSent = false;
        this.vadEnabled = false;
        this.closingScheduled = false;
        this.lines = [];
        this.pendingPcm = [];
    }

    connect() {
        const model = this.persona.model || 'gpt-realtime-2.1';
        const url = `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (error) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve();
            };

            this.ws = new WebSocket(url, {
                headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY || ''}` },
                perMessageDeflate: false,
            });

            this.ws.on('open', () => {
                this.configure();
                finish();
            });
            this.ws.on('message', (data) => {
                try {
                    this.handleEvent(JSON.parse(data.toString()));
                } catch (error) {
                    logger.error(`❌ [WhatsApp Call] Realtime message: ${error.message}`);
                }
            });
            this.ws.on('error', (error) => {
                logger.error(`❌ [WhatsApp Call] Realtime socket: ${error.message}`);
                finish(error);
            });
            this.ws.on('close', () => {
                this.closed = true;
                finish(new Error('Realtime socket closed before it was ready'));
            });
        });
    }

    configure() {
        this.send({
            type: 'session.update',
            session: {
                type: 'realtime',
                model: this.persona.model,
                output_modalities: ['audio'],
                instructions: this.persona.instructions,
                audio: {
                    input: {
                        format: { type: 'audio/pcm', rate: 24000 },
                        transcription: { model: 'gpt-4o-mini-transcribe' },
                        turn_detection: null,
                    },
                    output: {
                        format: { type: 'audio/pcm', rate: 24000 },
                        voice: this.persona.voice,
                        speed: this.persona.speed,
                    },
                },
                tools: [CHECK_CAPACITY_TOOL],
                tool_choice: 'auto',
            },
        });
    }

    sendGreeting() {
        if (this.greetingSent || this.closed) return;
        this.greetingSent = true;
        const greeting = this.persona.greetingMessage
            || `Hello! Welcome to ${this.persona.name}. How can I help you today?`;
        this.send({
            type: 'response.create',
            response: {
                instructions: `Greet the caller by saying exactly this, word for word, and nothing else: "${greeting}"`,
            },
        });
        setTimeout(() => this.enableVad(), 15000);
    }

    appendPcm(pcm) {
        if (this.closed || !pcm?.length) return;
        if (!this.vadEnabled) {
            this.pendingPcm.push(Buffer.from(pcm));
            return;
        }
        this.sendAudio(pcm);
    }

    enableVad() {
        if (this.vadEnabled || this.closed) return;
        this.vadEnabled = true;
        this.send({
            type: 'session.update',
            session: {
                type: 'realtime',
                audio: {
                    input: {
                        turn_detection: { type: 'server_vad' },
                    },
                },
            },
        });
        // Audio captured while the greeting is still playing is echo and line noise.
        // The phone assistant does not feed that into the model.
        this.pendingPcm = [];
    }

    transcript() {
        return this.lines.join('\n');
    }

    close() {
        this.closed = true;
        this.pendingPcm = [];
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.close();
        }
    }

    sendAudio(pcm) {
        this.send({
            type: 'input_audio_buffer.append',
            audio: Buffer.from(pcm).toString('base64'),
        });
    }

    handleEvent(event) {
        if (event.type === 'error') {
            const code = event.error?.code;
            if (code === 'conversation_already_has_active_response') {
                this.greetingSent = true;
                return;
            }
            logger.error(`❌ [WhatsApp Call] OpenAI: ${JSON.stringify(event.error)}`);
            return;
        }

        if (event.type === 'response.done' && this.greetingSent && !this.vadEnabled) {
            const remaining = this.playbackRemainingMs?.() || 0;
            setTimeout(() => this.enableVad(), remaining + 400);
        }

        if (event.type === 'response.function_call_arguments.done' && event.name === 'check_capacity_for_date') {
            this.handleCapacity(event);
            return;
        }

        const agentAudio = event.delta && (event.type === 'response.output_audio.delta' || event.type === 'response.audio.delta');
        if (agentAudio) {
            this.onAgentPcm?.(Buffer.from(event.delta, 'base64'));
        }

        const userText = event.type === 'conversation.item.input_audio_transcription.completed'
            ? event.transcript
            : '';
        if (userText && userText.trim()) {
            this.lines.push(`Customer: ${userText.trim()}`);
            logger.info(`🗣️ [WhatsApp Call] CUSTOMER: ${userText.trim()}`);
        }

        const botText = (event.type === 'response.output_audio_transcript.done' || event.type === 'response.audio_transcript.done')
            ? (event.transcript || '')
            : '';
        if (botText.trim()) {
            this.lines.push(`Assistant: ${botText.trim()}`);
            logger.info(`🤖 [WhatsApp Call] BOT: ${botText.trim()}`);
            const closing = CLOSING_PHRASES.some((phrase) => botText.toLowerCase().includes(phrase));
            if (closing && !this.closingScheduled) {
                this.closingScheduled = true;
                this.onClosing?.();
            }
        }
    }

    async handleCapacity(event) {
        try {
            const args = JSON.parse(event.arguments || '{}');
            const restaurantId = this.persona.restaurantId || this.persona.id;
            const capacity = await getAvailableCapacityForDate(null, restaurantId, args.date, args.time);
            logger.info(`📊 [WhatsApp Call] check_capacity_for_date(${args.date} ${args.time || ''}) → ${capacity.available}`);
            this.send({
                type: 'conversation.item.create',
                item: {
                    type: 'function_call_output',
                    call_id: event.call_id,
                    output: JSON.stringify(capacityToolOutput(capacity)),
                },
            });
            this.send({ type: 'response.create' });
        } catch (error) {
            logger.error(`❌ [WhatsApp Call] capacity tool failed: ${error.message}`);
        }
    }

    send(event) {
        if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.ws.send(JSON.stringify(event));
    }
}
