import logger from '../../../utils/logger.js';
import { getWhatomateConfig } from './config.js';

function unwrap(payload) {
    if (payload && typeof payload === 'object' && payload.data !== undefined && payload.status) {
        return payload.data;
    }
    return payload;
}

/**
 * One attempt. Sends are not retried: a timeout may mean Whatomate already
 * accepted the message. Callers mark that result uncertain.
 */
export async function whatomateRequest(method, path, { body, timeoutMs } = {}) {
    const { baseUrl, apiKey, timeoutMs: configured } = getWhatomateConfig();
    if (!baseUrl || !apiKey) {
        return { ok: false, status: 503, code: 'NOT_CONFIGURED', error: 'Whatomate is not configured' };
    }
    const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers = { Accept: 'application/json', 'X-API-Key': apiKey };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
        const response = await fetch(url, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs || configured),
        });
        const payload = await response.json().catch(() => ({}));
        if (response.status === 429) {
            return { ok: false, status: 429, code: 'rate_limit', error: 'Whatomate rate limit' };
        }
        if (!response.ok) {
            const message = payload?.message || payload?.error || `Whatomate request failed (${response.status})`;
            logger.error(`❌ [Whatomate] ${method} ${path} failed (${response.status})`);
            return { ok: false, status: response.status, code: 'whatomate_error', error: message };
        }
        return { ok: true, status: response.status, data: unwrap(payload) };
    } catch (error) {
        const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
        logger.error(`❌ [Whatomate] ${method} ${path} ${timedOut ? 'timed out' : 'unreachable'}`);
        if (timedOut) {
            return { ok: false, status: 504, code: 'timeout', error: 'Whatomate timed out', uncertain: true };
        }
        return { ok: false, status: 502, code: 'unavailable', error: 'Whatomate is unavailable', uncertain: true };
    }
}

export function digits(value) {
    return String(value || '').replace(/\D/g, '');
}

function samePhone(left, right) {
    const a = digits(left);
    const b = digits(right);
    return Boolean(a) && (a === b || a.endsWith(b) || b.endsWith(a));
}

export async function ensureWhatomateContact(phone, account) {
    const phoneNumber = digits(phone);
    if (!phoneNumber) return { ok: false, status: 400, code: 'invalid_phone', error: 'Phone number is missing' };
    const listed = await whatomateRequest('GET', `/api/contacts?search=${encodeURIComponent(phoneNumber)}&limit=20`);
    if (!listed.ok) return listed;
    const rows = listed.data?.contacts || listed.data || [];
    const match = (Array.isArray(rows) ? rows : []).find((row) => samePhone(row.phone_number, phoneNumber)
        && (!account || !row.whatsapp_account || row.whatsapp_account === account));
    if (match?.id) return { ok: true, id: match.id };

    const created = await whatomateRequest('POST', '/api/contacts', {
        body: { phone_number: phoneNumber, whatsapp_account: account },
    });
    if (created.ok && created.data?.id) return { ok: true, id: created.data.id };
    return created.ok
        ? { ok: false, status: 502, code: 'whatomate_error', error: 'Whatomate did not return a contact id' }
        : created;
}

export function messageIdFrom(data) {
    return data?.wamid || data?.whatsapp_message_id || data?.id || null;
}

export async function fetchWhatomateMedia(messageId) {
    const { baseUrl, apiKey, timeoutMs } = getWhatomateConfig();
    if (!baseUrl || !apiKey) return { ok: false, status: 503, error: 'Whatomate is not configured' };
    try {
        const response = await fetch(`${baseUrl}/api/media/${encodeURIComponent(messageId)}`, {
            headers: { 'X-API-Key': apiKey },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) return { ok: false, status: response.status, error: 'Whatomate media is unavailable' };
        return {
            ok: true,
            contentType: response.headers.get('content-type') || 'application/octet-stream',
            body: Buffer.from(await response.arrayBuffer()),
        };
    } catch {
        return { ok: false, status: 502, error: 'Whatomate media is unavailable', uncertain: true };
    }
}
