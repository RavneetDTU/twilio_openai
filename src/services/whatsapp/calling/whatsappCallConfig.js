// WhatsApp voice calling. Independent of WHATSAPP_ENABLED messaging and of
// SIP_TRUNKING_ENABLED phone calls. Default off: the webhook ignores `calls`
// events until this is true.

export function isWhatsAppCallingEnabled() {
    return process.env.WHATSAPP_CALLING_ENABLED === 'true';
}

export function getWhatsAppCallingConfig() {
    return {
        stunUrl: process.env.WHATSAPP_CALLING_STUN || 'stun:stun.l.google.com:19302',
        iceTimeoutMs: Number(process.env.WHATSAPP_CALLING_ICE_MS) || 2500,
        phoneMap: readPhoneMap(process.env.WA_CALLING_PHONE_MAP),
    };
}

/**
 * Optional JSON object: Meta phone_number_id → restaurantId.
 * Empty or invalid JSON yields an empty map (the call is rejected, not routed
 * to another restaurant).
 */
export function readPhoneMap(raw) {
    if (!raw || !String(raw).trim()) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const map = {};
        for (const [phoneNumberId, restaurantId] of Object.entries(parsed)) {
            if (phoneNumberId && restaurantId != null && String(restaurantId).trim()) {
                map[String(phoneNumberId)] = String(restaurantId).trim();
            }
        }
        return map;
    } catch {
        return {};
    }
}
