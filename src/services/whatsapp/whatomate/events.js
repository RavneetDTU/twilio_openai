import { verifyWhatsAppSignature } from '../whatsappSignature.js';
import { getWhatomateConfig } from './config.js';

export function verifyWhatomateSignature(rawBody, header, secret) {
    return verifyWhatsAppSignature(rawBody, header, secret);
}

function mediaId(url) {
    const match = String(url || '').match(/\/api\/media\/([^/?#]+)/);
    return match ? decodeURIComponent(match[1]) : '';
}

/** Whatomate message.incoming → the Meta-shaped body the existing processor already handles. */
export function incomingToMetaBody(event) {
    const data = event?.data || {};
    const phone = String(data.contact_phone || '').replace(/\D/g, '');
    const id = data.whatsapp_message_id || data.message_id;
    const type = String(data.message_type || 'text');
    const message = {
        from: phone,
        id,
        timestamp: event.timestamp || new Date().toISOString(),
        type: 'text',
        text: { body: data.content || '' },
    };
    const storedMediaId = mediaId(data.media_url);
    if (storedMediaId && ['image', 'audio', 'video', 'document', 'sticker'].includes(type)) {
        message.type = type;
        message[type] = { id: storedMediaId, caption: data.content || '', filename: data.media_filename || '' };
    }
    return {
        object: 'whatsapp_business_account',
        entry: [{
            changes: [{
                field: 'messages',
                value: {
                    metadata: { phone_number_id: data.whatsapp_account || '' },
                    contacts: [{ wa_id: phone, profile: { name: data.contact_name || '' } }],
                    messages: [message],
                },
            }],
        }],
    };
}

export function statusToMeta(event) {
    const data = event?.data || {};
    const id = data.whatsapp_message_id || data.message_id;
    if (!id || !data.status) return null;
    const status = {
        id,
        status: String(data.status).toLowerCase(),
        timestamp: event.timestamp || '',
    };
    if (data.error_message) status.errors = [{ title: data.error_message, message: data.error_message }];
    return status;
}

export function templateStatusToMeta(event) {
    const data = event?.data || {};
    if (!data.name) return null;
    return {
        message_template_name: data.name,
        message_template_language: data.language || '',
        event: data.status || '',
        reason: data.reason || '',
    };
}

export function whatomateWebhookConfigured() {
    const { webhookSecret } = getWhatomateConfig();
    return Boolean(webhookSecret);
}
