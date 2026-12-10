// Whatomate provider settings. Read at call time so dotenv has already loaded.
// WHATSAPP_PROVIDER=meta (default) keeps the existing Graph API path.

export function whatsappProvider() {
    const value = String(process.env.WHATSAPP_PROVIDER || 'meta').trim().toLowerCase();
    return value === 'whatomate' ? 'whatomate' : 'meta';
}

export function isWhatomateProvider() {
    return whatsappProvider() === 'whatomate';
}

export function getWhatomateConfig() {
    return {
        baseUrl: String(process.env.WHATOMATE_BASE_URL || '').replace(/\/+$/, ''),
        apiKey: process.env.WHATOMATE_API_KEY || '',
        webhookSecret: process.env.WHATOMATE_WEBHOOK_SECRET || '',
        defaultAccount: String(process.env.WHATOMATE_DEFAULT_ACCOUNT || '').trim(),
        timeoutMs: Number(process.env.WHATOMATE_TIMEOUT_MS) || 15000,
    };
}

/** Restaurant id → Whatomate WhatsApp account name. Invalid JSON is ignored. */
export function whatomateAccountMap() {
    const raw = process.env.WHATOMATE_ACCOUNT_MAP || '';
    if (!raw.trim()) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const map = {};
        for (const [restaurantId, account] of Object.entries(parsed)) {
            const name = String(account || '').trim();
            if (name) map[String(restaurantId)] = name;
        }
        return map;
    } catch {
        return {};
    }
}
