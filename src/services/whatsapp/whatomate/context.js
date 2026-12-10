import { AsyncLocalStorage } from 'node:async_hooks';
import { getWhatomateConfig, whatomateAccountMap } from './config.js';

const storage = new AsyncLocalStorage();

export function bindRestaurant(restaurantId, fn) {
    return storage.run({ restaurantId: String(restaurantId || '') }, fn);
}

/** Inbound replies stay on the Whatomate account that received the message. */
export function bindAccount(account, fn) {
    return storage.run({ account: String(account || '').trim() }, fn);
}

/**
 * Pick the Whatomate account for this send.
 * A mapped restaurant never falls through to another restaurant's account.
 * An unmapped restaurant uses the shared default account, which is today's
 * single-number behaviour. With neither, the send fails.
 */
export function resolveWhatomateAccount({ restaurantId } = {}) {
    const store = storage.getStore() || {};
    const id = String(restaurantId || store.restaurantId || '');
    const map = whatomateAccountMap();
    if (id && Object.prototype.hasOwnProperty.call(map, id)) {
        return { ok: true, account: map[id] };
    }
    if (!id && store.account) return { ok: true, account: store.account };
    const fallback = getWhatomateConfig().defaultAccount;
    if (fallback) return { ok: true, account: fallback };
    if (id) {
        return { ok: false, error: 'This restaurant is not connected to a WhatsApp account' };
    }
    return { ok: false, error: 'Whatomate account is not configured' };
}
