import { createMetaTemplateClient } from '../../marketing/metaClient.js';
import { isWhatomateProvider } from './config.js';
import { whatomateRequest } from './client.js';
import { resolveWhatomateAccount } from './context.js';

function component(components, type) {
    return (components || []).find((item) => String(item.type || '').toUpperCase() === type);
}

function toWhatomateDraft(payload, account) {
    const header = component(payload.components, 'HEADER');
    const body = component(payload.components, 'BODY');
    const footer = component(payload.components, 'FOOTER');
    const buttons = component(payload.components, 'BUTTONS');
    const examples = body?.example?.body_text?.[0] || [];
    return {
        whatsapp_account: account,
        name: payload.name,
        display_name: payload.name,
        language: payload.language || 'en',
        category: String(payload.category || 'UTILITY').toUpperCase(),
        header_type: header ? String(header.format || 'TEXT').toUpperCase() : '',
        header_content: header?.text || '',
        body_content: body?.text || '',
        footer_content: footer?.text || '',
        buttons: (buttons?.buttons || []).map((button) => ({
            type: String(button.type || 'QUICK_REPLY').toUpperCase(),
            text: button.text,
            url: button.url,
            phone_number: button.phone_number,
        })),
        sample_values: examples.map((value) => String(value)),
    };
}

async function findTemplate(account, name, language) {
    const listed = await whatomateRequest('GET', `/api/templates?account=${encodeURIComponent(account)}&search=${encodeURIComponent(name)}&limit=100`);
    if (!listed.ok) return listed;
    const rows = listed.data?.templates || [];
    const match = rows.find((row) => row.name === name && (!language || row.language === language));
    return { ok: true, template: match || null };
}

export function createWhatomateTemplateClient() {
    return {
        async list({ restaurantId } = {}) {
            const account = resolveWhatomateAccount({ restaurantId });
            if (!account.ok) return { ok: false, status: 409, code: 'not_connected', error: account.error };
            const listed = await whatomateRequest('GET', `/api/templates?account=${encodeURIComponent(account.account)}&limit=100`);
            if (!listed.ok) return listed;
            const templates = (listed.data?.templates || []).map((item) => ({
                id: item.meta_template_id || item.id,
                name: item.name,
                status: item.status,
                category: item.category,
                language: item.language,
                rejected_reason: item.rejection_reason || null,
                body: item.body_content || '',
            }));
            return { ok: true, templates };
        },

        async create(payload, { restaurantId } = {}) {
            const account = resolveWhatomateAccount({ restaurantId });
            if (!account.ok) return { ok: false, status: 409, code: 'not_connected', error: account.error };
            const existing = await findTemplate(account.account, payload.name, payload.language);
            if (!existing.ok) return existing;
            let id = existing.template?.id;
            if (!id) {
                const draft = await whatomateRequest('POST', '/api/templates', {
                    body: toWhatomateDraft(payload, account.account),
                });
                if (!draft.ok) return draft;
                id = draft.data?.id;
            }
            if (!id) return { ok: false, status: 502, code: 'whatomate_error', error: 'Whatomate did not return a template id' };
            if (existing.template?.meta_template_id && ['APPROVED', 'PENDING', 'REJECTED'].includes(String(existing.template.status || '').toUpperCase())) {
                return {
                    ok: true,
                    id: existing.template.meta_template_id,
                    status: existing.template.status,
                    rejectionReason: null,
                };
            }
            const published = await whatomateRequest('POST', `/api/templates/${id}/publish`);
            if (!published.ok) return published;
            return {
                ok: true,
                id: published.data?.meta_template_id || null,
                status: published.data?.status || 'PENDING',
                rejectionReason: null,
            };
        },

        async remove(name, { restaurantId } = {}) {
            const account = resolveWhatomateAccount({ restaurantId });
            if (!account.ok) return { ok: false, status: 409, code: 'not_connected', error: account.error };
            const existing = await findTemplate(account.account, name);
            if (!existing.ok) return existing;
            if (!existing.template?.id) return { ok: true };
            return whatomateRequest('DELETE', `/api/templates/${existing.template.id}`);
        },
    };
}

export function createTemplateProvider() {
    return isWhatomateProvider() ? createWhatomateTemplateClient() : createMetaTemplateClient();
}
