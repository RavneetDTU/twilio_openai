// WebRTC leg for one WhatsApp call. Meta sends Opus. OpenAI Realtime speaks
// PCM at 24 kHz. This file only converts between those two.

import OpusScript from 'opusscript';
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters, RtpHeader, RtpPacket } from 'werift';
import logger from '../../../utils/logger.js';
import { getWhatsAppCallingConfig } from './whatsappCallConfig.js';

const FRAME_24K = 480;
const OPUS_FRAME = 960;

export class WhatsAppCallMedia {
    constructor({ onCallerPcm }) {
        this.onCallerPcm = onCallerPcm;
        this.pc = null;
        this.localTrack = null;
        this.decoder = null;
        this.encoder = null;
        this.channels = 1;
        this.payloadType = 111;
        this.ssrc = cryptoRandom();
        this.sequence = cryptoRandom() & 0xffff;
        this.timestamp = cryptoRandom() >>> 0;
        this.agentPcm = Buffer.alloc(0);
        this.earlyPcm = Buffer.alloc(0);
        this.rtpQueue = [];
        this.pacer = null;
        this.closed = false;
    }

    async answer(offerSdp) {
        const { stunUrl, iceTimeoutMs } = getWhatsAppCallingConfig();
        const codec = opusFromSdp(offerSdp);
        if (!codec) throw new Error('WhatsApp offer has no Opus audio');
        this.payloadType = codec.payloadType;
        this.channels = codec.channels;

        this.decoder = new OpusScript(48000, this.channels, OpusScript.Application.VOIP);
        this.encoder = new OpusScript(48000, this.channels, OpusScript.Application.VOIP);
        this.encoder.setBitrate(24000);

        this.pc = new RTCPeerConnection({
            iceServers: [{ urls: stunUrl }],
        });
        this.localTrack = new MediaStreamTrack({ kind: 'audio' });
        this.localTrack.codec = new RTCRtpCodecParameters({
            mimeType: 'audio/opus',
            clockRate: 48000,
            channels: this.channels,
            payloadType: this.payloadType,
        });
        this.pc.addTrack(this.localTrack);
        this.pc.addEventListener('connectionstatechange', () => {
            if (this.pc?.connectionState !== 'connected' || !this.earlyPcm?.length) return;
            const buffered = this.earlyPcm;
            this.earlyPcm = Buffer.alloc(0);
            this.writeAgentPcm(buffered);
        });
        this.pc.ontrack = (event) => {
            event.track.onReceiveRtp.subscribe((rtp, _extensions, info) => {
                if (info?.type === 'padding' || !rtp?.payload?.length) return;
                this.receiveOpus(rtp.payload);
            });
        };

        await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        await waitForIce(this.pc, iceTimeoutMs);
        const sdp = this.pc.localDescription?.sdp;
        if (!sdp) throw new Error('WebRTC answer has no SDP');
        const answered = opusFromSdp(sdp);
        if (answered) {
            this.payloadType = answered.payloadType;
            this.localTrack.codec = new RTCRtpCodecParameters({
                mimeType: 'audio/opus',
                clockRate: 48000,
                channels: this.channels,
                payloadType: this.payloadType,
            });
        }
        return sdp;
    }

    sendAgentPcm(pcm24) {
        if (this.closed || !pcm24?.length || !this.encoder || !this.localTrack) return;
        if (this.pc?.connectionState !== 'connected') {
            this.earlyPcm = Buffer.concat([this.earlyPcm, Buffer.from(pcm24)]);
            if (this.earlyPcm.length > 480000) {
                this.earlyPcm = this.earlyPcm.subarray(this.earlyPcm.length - 480000);
            }
            return;
        }
        this.writeAgentPcm(pcm24);
    }

    /** Milliseconds of assistant speech still waiting to be played. */
    playbackRemainingMs() {
        const queued = this.rtpQueue.length * 20;
        const pending = Math.round((this.agentPcm.length / 2) / 24);
        return queued + pending;
    }

    writeAgentPcm(pcm24) {
        if (this.closed || !pcm24?.length || !this.encoder || !this.localTrack) return;
        this.agentPcm = Buffer.concat([this.agentPcm, Buffer.from(pcm24)]);
        const bytesPerFrame = FRAME_24K * 2;
        while (this.agentPcm.length >= bytesPerFrame) {
            const frame = this.agentPcm.subarray(0, bytesPerFrame);
            this.agentPcm = this.agentPcm.subarray(bytesPerFrame);
            try {
                const opus = this.encoder.encode(upsampleToOpus(frame, this.channels), OPUS_FRAME);
                this.rtpQueue.push(opus);
            } catch (error) {
                logger.error(`❌ [WhatsApp Call] Opus encode failed: ${error.message}`);
            }
        }
        if (this.rtpQueue.length > 1500) {
            this.rtpQueue.splice(0, this.rtpQueue.length - 1500);
        }
        this.pace();
    }

    pace() {
        if (this.pacer || this.closed) return;
        const sendNext = () => {
            this.pacer = null;
            if (this.closed || !this.localTrack) return;
            const opus = this.rtpQueue.shift();
            if (!opus) return;
            const header = new RtpHeader({
                payloadType: this.payloadType,
                sequenceNumber: this.sequence & 0xffff,
                timestamp: this.timestamp >>> 0,
                ssrc: this.ssrc,
            });
            this.sequence += 1;
            this.timestamp = (this.timestamp + OPUS_FRAME) >>> 0;
            try {
                this.localTrack.writeRtp(new RtpPacket(header, opus));
            } catch (error) {
                logger.error(`❌ [WhatsApp Call] RTP send failed: ${error.message}`);
            }
            if (this.rtpQueue.length) this.pacer = setTimeout(sendNext, 20);
        };
        sendNext();
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        if (this.pacer) clearTimeout(this.pacer);
        this.pacer = null;
        this.rtpQueue = [];
        try { this.pc?.close(); } catch { /* already closed */ }
        try { this.decoder?.delete(); } catch { /* already freed */ }
        try { this.encoder?.delete(); } catch { /* already freed */ }
        this.decoder = null;
        this.encoder = null;
        this.pc = null;
    }

    receiveOpus(payload) {
        if (this.closed || !this.decoder) return;
        try {
            const pcm48 = this.decoder.decode(payload);
            const pcm24 = downsampleTo24k(pcm48, this.channels);
            if (pcm24.length) this.onCallerPcm?.(pcm24);
        } catch (error) {
            logger.error(`❌ [WhatsApp Call] Opus decode failed: ${error.message}`);
        }
    }
}

function opusFromSdp(sdp) {
    const match = String(sdp || '').match(/a=rtpmap:(\d+)\s+opus\/48000(?:\/(\d+))?/i);
    if (!match) return null;
    const channels = Number(match[2] || 1);
    return {
        payloadType: Number(match[1]),
        channels: channels === 2 ? 2 : 1,
    };
}

function downsampleTo24k(pcm48, channels) {
    const view = new Int16Array(pcm48.buffer, pcm48.byteOffset, Math.floor(pcm48.length / 2));
    const frames = Math.floor(view.length / channels);
    const mono = new Int16Array(Math.floor(frames / 2));
    for (let i = 0; i < mono.length; i++) {
        const left = sampleAt(view, (i * 2), channels);
        const right = sampleAt(view, (i * 2) + 1, channels);
        mono[i] = (left + right) / 2;
    }
    return Buffer.from(mono.buffer, mono.byteOffset, mono.byteLength);
}

function sampleAt(view, frame, channels) {
    const start = frame * channels;
    if (channels === 1) return view[start] || 0;
    return ((view[start] || 0) + (view[start + 1] || 0)) / 2;
}

function upsampleToOpus(pcm24, channels) {
    const src = new Int16Array(pcm24.buffer, pcm24.byteOffset, Math.floor(pcm24.length / 2));
    const out = new Int16Array(src.length * 2 * channels);
    for (let i = 0; i < src.length; i++) {
        for (let duplicate = 0; duplicate < 2; duplicate++) {
            const frame = i * 2 + duplicate;
            for (let channel = 0; channel < channels; channel++) {
                out[frame * channels + channel] = src[i];
            }
        }
    }
    return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

function waitForIce(pc, timeoutMs) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
        const finish = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        pc.addEventListener('icegatheringstatechange', () => {
            if (pc.iceGatheringState === 'complete') finish();
        });
    });
}

function cryptoRandom() {
    return Math.floor(Math.random() * 0xffffffff);
}
