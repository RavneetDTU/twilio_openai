import { WA_LIMITS } from '../whatsappConfig.js';

function clip(text, max) {
    const value = String(text ?? '').trim();
    if (value.length <= max) return value;
    return `${value.slice(0, max - 1).trimEnd()}…`;
}
import { ensureWhatomateContact, messageIdFrom, whatomateRequest } from './client.js';
import { resolveWhatomateAccount } from './context.js';

function failed(result) {
    if (result?.uncertain || result?.status >= 500) return { ...result, uncertain: true };
    return result;
}

function accepted(result) {
    if (!result.ok) return failed(result);
    const messageId = messageIdFrom(result.data);
    if (!messageId) {
        return { ok: false, status: 502, code: 'whatomate_error', error: 'Whatomate did not return a message id', uncertain: true };
    }
    return { ok: true, messageId };
}

async function accountOrFail(restaurantId) {
    const resolved = resolveWhatomateAccount({ restaurantId });
    if (!resolved.ok) return { ok: false, status: 409, code: 'not_connected', error: resolved.error };
    return resolved;
}

function templateParams(components = []) {
    const templateParamsMap = {};
    const headerParams = {};
    for (const component of components) {
        const type = String(component?.type || '').toLowerCase();
        const target = type === 'header' ? headerParams : type === 'body' ? templateParamsMap : null;
        if (!target) continue;
        (component.parameters || []).forEach((param, index) => {
            target[String(index + 1)] = String(param?.text ?? param?.payload ?? '');
        });
    }
    return { template_params: templateParamsMap, header_params: headerParams };
}

export function createWhatomateTransport() {
    return {
        async sendText(to, body, { restaurantId } = {}) {
            const account = await accountOrFail(restaurantId);
            if (!account.ok) return account;
            const contact = await ensureWhatomateContact(to, account.account);
            if (!contact.ok) return failed(contact);
            const result = await whatomateRequest('POST', `/api/contacts/${contact.id}/messages`, {
                body: {
                    type: 'text',
                    whatsapp_account: account.account,
                    content: { body: clip(body, WA_LIMITS.TEXT_BODY) },
                },
            });
            return accepted(result);
        },

        async sendButtons(to, body, buttons, { restaurantId } = {}) {
            const account = await accountOrFail(restaurantId);
            if (!account.ok) return account;
            const contact = await ensureWhatomateContact(to, account.account);
            if (!contact.ok) return failed(contact);
            const result = await whatomateRequest('POST', `/api/contacts/${contact.id}/messages`, {
                body: {
                    type: 'interactive',
                    whatsapp_account: account.account,
                    interactive: {
                        type: 'button',
                        body: clip(body, WA_LIMITS.INTERACTIVE_BODY),
                        buttons: (buttons || []).slice(0, WA_LIMITS.MAX_BUTTONS).map((button) => ({
                            id: clip(button.id, WA_LIMITS.REPLY_ID),
                            title: clip(button.title, WA_LIMITS.BUTTON_TITLE),
                        })),
                    },
                },
            });
            return accepted(result);
        },

        async sendList(to, body, buttonText, rows, _sectionTitle, options) {
            const lines = (rows || []).slice(0, WA_LIMITS.MAX_LIST_ROWS)
                .map((row, index) => `${index + 1}. ${row.title}`);
            const text = [body, buttonText ? `(${buttonText})` : '', ...lines].filter(Boolean).join('\n');
            return this.sendText(to, text, options);
        },

        async sendTemplate(to, name, params = [], languageCode = 'en', { restaurantId } = {}) {
            return this.sendTemplateMessage(to, {
                name,
                languageCode,
                restaurantId,
                components: params.length
                    ? [{ type: 'body', parameters: params.map((value) => ({ type: 'text', text: String(value ?? '') })) }]
                    : [],
            });
        },

        async sendTemplateMessage(to, { name, languageCode = 'en', components = [], restaurantId } = {}) {
            const account = await accountOrFail(restaurantId);
            if (!account.ok) return account;
            const params = templateParams(components);
            const result = await whatomateRequest('POST', '/api/messages/template', {
                body: {
                    phone_number: String(to || '').replace(/\D/g, ''),
                    template_name: name,
                    account_name: account.account,
                    ...params,
                },
            });
            return accepted(result);
        },

        async markRead() {
            // Whatomate marks the contact read when its account has auto-read on.
            // The booking flow does not need a second Graph read call.
            return { ok: true, messageId: null };
        },
    };
}
