// Meta Graph calling actions. Media stays on WebRTC. This only signals
// pre-accept, accept, reject, and terminate.

import logger from '../../../utils/logger.js';
import { getWhatsAppConfig } from '../whatsappConfig.js';

export async function preAcceptCall(phoneNumberId, callId, sdp) {
    return callAction(phoneNumberId, callId, 'pre_accept', sdp);
}

export async function acceptCall(phoneNumberId, callId, sdp) {
    return callAction(phoneNumberId, callId, 'accept', sdp);
}

export async function rejectCall(phoneNumberId, callId) {
    return callAction(phoneNumberId, callId, 'reject');
}

export async function terminateCall(phoneNumberId, callId) {
    return callAction(phoneNumberId, callId, 'terminate');
}

async function callAction(phoneNumberId, callId, action, sdp) {
    const { token, graphVersion } = getWhatsAppConfig();
    if (!token || !phoneNumberId || !callId) {
        logger.error(`❌ [WhatsApp Call] Cannot ${action}: missing token, phone number id, or call id`);
        return false;
    }

    const body = {
        messaging_product: 'whatsapp',
        call_id: callId,
        action,
    };
    if (sdp) {
        body.session = { sdp_type: 'answer', sdp };
    }

    const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/calls`;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });
        if (!response.ok) {
            const text = await response.text();
            logger.error(`❌ [WhatsApp Call] ${action} failed (${response.status}): ${text.slice(0, 500)}`);
            return false;
        }
        logger.info(`✅ [WhatsApp Call] ${action} ${callId}`);
        return true;
    } catch (error) {
        logger.error(`❌ [WhatsApp Call] ${action} request failed: ${error.message}`);
        return false;
    }
}
