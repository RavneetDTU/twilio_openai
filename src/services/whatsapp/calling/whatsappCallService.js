// Incoming WhatsApp voice calls. Messaging webhooks are left to the existing
// processor. This module answers only `calls` events, and only when
// WHATSAPP_CALLING_ENABLED=true.

import logger from '../../../utils/logger.js';
import { extractCallEvents } from './whatsappCallEvents.js';
import { acceptCall, preAcceptCall, rejectCall, terminateCall } from './whatsappCallGraph.js';
import { WhatsAppCallMedia } from './whatsappCallMedia.js';
import { WhatsAppRealtimeSession } from './whatsappCallRealtime.js';
import { personaFromTenant, resolveWhatsAppCallRestaurant } from './whatsappCallRestaurant.js';
import { beginWhatsAppCallLog, completeWhatsAppCall } from './whatsappCallCompletion.js';

const active = new Map();
const finished = new Set();
const HANGUP_DELAY_MS = 11000;

export async function handleWhatsAppCallWebhook(body) {
    for (const event of extractCallEvents(body)) {
        if (event.event === 'connect') {
            await answerIncomingCall(event);
        } else if (event.event === 'terminate') {
            await finishIncomingCall(event);
        }
    }
}

async function answerIncomingCall(event) {
    if (!event.callId || active.has(event.callId) || finished.has(event.callId)) return;
    const session = { event, media: null, realtime: null, startedAt: Date.now(), closing: false };
    active.set(event.callId, session);

    try {
        if (!event.sdp) {
            logger.error(`❌ [WhatsApp Call] ${event.callId} has no SDP offer`);
            await rejectCall(event.phoneNumberId, event.callId);
            rememberFinished(event.callId);
            return;
        }

        const tenant = await resolveWhatsAppCallRestaurant(event);
        if (!tenant) {
            await rejectCall(event.phoneNumberId, event.callId);
            rememberFinished(event.callId);
            return;
        }

        const persona = personaFromTenant(tenant);
        session.persona = persona;
        await beginWhatsAppCallLog({
            callId: event.callId,
            from: event.from,
            to: event.to || event.displayNumber,
            restaurantId: persona.restaurantId,
            restaurantName: persona.name,
        });

        session.realtime = new WhatsAppRealtimeSession(persona, {
            onAgentPcm: (pcm) => session.media?.sendAgentPcm(pcm),
            onClosing: () => scheduleHangup(session),
            playbackRemainingMs: () => session.media?.playbackRemainingMs?.() || 0,
        });
        await session.realtime.connect();

        session.media = new WhatsAppCallMedia({
            onCallerPcm: (pcm) => session.realtime?.appendPcm(pcm),
        });
        const answerSdp = await session.media.answer(event.sdp);

        const preAccepted = await preAcceptCall(event.phoneNumberId, event.callId, answerSdp);
        const accepted = preAccepted && await acceptCall(event.phoneNumberId, event.callId, answerSdp);
        if (!accepted) {
            throw new Error('Meta did not accept the WhatsApp call');
        }

        session.media.pc?.addEventListener('connectionstatechange', () => {
            const state = session.media?.pc?.connectionState;
            if (session.released) return;
            if (state === 'failed' || state === 'closed') {
                release(session, elapsedSeconds(session));
            }
        });
        session.realtime.sendGreeting();
        logger.info(`📞 [WhatsApp Call] Answered ${event.callId} for ${persona.name}`);
    } catch (error) {
        logger.error(`❌ [WhatsApp Call] Failed to answer ${event.callId}: ${error.stack || error.message}`);
        await terminateCall(event.phoneNumberId, event.callId);
        await release(session, 0);
    }
}

async function finishIncomingCall(event) {
    const session = active.get(event.callId);
    if (!session) return;
    await release(session, event.duration || elapsedSeconds(session));
}

function scheduleHangup(session) {
    if (session.closing) return;
    session.closing = true;
    setTimeout(() => {
        if (session.released) return;
        terminateCall(session.event.phoneNumberId, session.event.callId)
            .finally(() => release(session, elapsedSeconds(session)));
    }, HANGUP_DELAY_MS);
}

async function release(session, duration) {
    if (!session || session.released) return;
    session.released = true;
    const callId = session.event.callId;
    active.delete(callId);
    rememberFinished(callId);
    try { session.media?.close(); } catch (error) {
        logger.error(`❌ [WhatsApp Call] Media close failed: ${error.message}`);
    }
    const transcript = session.realtime?.transcript() || '';
    try { session.realtime?.close(); } catch (error) {
        logger.error(`❌ [WhatsApp Call] Realtime close failed: ${error.message}`);
    }
    if (!session.persona) return;
    try {
        await completeWhatsAppCall({ callId, transcript, duration });
    } catch (error) {
        logger.error(`❌ [WhatsApp Call] Completion failed for ${callId}: ${error.message}`);
    }
}

function elapsedSeconds(session) {
    return Math.max(0, Math.round((Date.now() - session.startedAt) / 1000));
}

function rememberFinished(callId) {
    active.delete(callId);
    finished.add(callId);
    if (finished.size > 200) {
        const oldest = finished.values().next().value;
        finished.delete(oldest);
    }
}
