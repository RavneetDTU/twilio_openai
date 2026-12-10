import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, describe, it } from 'node:test';

import { bindAccount, resolveWhatomateAccount } from '../../src/services/whatsapp/whatomate/context.js';
import { incomingToMetaBody, statusToMeta, verifyWhatomateSignature } from '../../src/services/whatsapp/whatomate/events.js';
import { createWhatomateTransport } from '../../src/services/whatsapp/whatomate/transport.js';

const KEYS = ['WHATOMATE_ACCOUNT_MAP', 'WHATOMATE_DEFAULT_ACCOUNT', 'WHATOMATE_BASE_URL', 'WHATOMATE_API_KEY'];
const ORIGINAL = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
    for (const key of KEYS) {
        if (ORIGINAL[key] === undefined) delete process.env[key];
        else process.env[key] = ORIGINAL[key];
    }
});

describe('restaurant account mapping', () => {
    it('uses the mapped account and never another restaurant', async () => {
        process.env.WHATOMATE_ACCOUNT_MAP = JSON.stringify({ '1': 'billy', '2': 'ryan' });
        process.env.WHATOMATE_DEFAULT_ACCOUNT = 'shared';
        assert.equal(resolveWhatomateAccount({ restaurantId: '2' }).account, 'ryan');
        assert.equal(resolveWhatomateAccount({ restaurantId: '9' }).account, 'shared');
        const onSharedLine = await bindAccount('shared', () => resolveWhatomateAccount({ restaurantId: '2' }));
        assert.equal(onSharedLine.account, 'ryan');
        const inbound = await bindAccount('shared', () => resolveWhatomateAccount());
        assert.equal(inbound.account, 'shared');
    });

    it('fails when a restaurant has no mapping and no shared account', () => {
        process.env.WHATOMATE_ACCOUNT_MAP = JSON.stringify({ '1': 'billy' });
        delete process.env.WHATOMATE_DEFAULT_ACCOUNT;
        const result = resolveWhatomateAccount({ restaurantId: '2' });
        assert.equal(result.ok, false);
        assert.equal(result.account, undefined);
    });
});

describe('whatomate events', () => {
    it('checks the webhook signature and ignores a bad one', () => {
        const body = Buffer.from('{"event":"message.incoming"}');
        const secret = 'test-secret';
        const good = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
        assert.equal(verifyWhatomateSignature(body, good, secret), true);
        assert.equal(verifyWhatomateSignature(body, good, 'other'), false);
        assert.equal(verifyWhatomateSignature(body, '', secret), false);
    });

    it('turns an incoming event into the existing Meta message shape', () => {
        const body = incomingToMetaBody({
            event: 'message.incoming',
            timestamp: '2026-12-07T10:00:00Z',
            data: {
                message_id: 'uuid-1',
                whatsapp_message_id: 'wamid.1',
                contact_phone: '+27 82 000 0000',
                contact_name: 'Ada',
                message_type: 'text',
                content: 'Book a table',
                whatsapp_account: 'shared',
            },
        });
        const message = body.entry[0].changes[0].value.messages[0];
        assert.equal(body.object, 'whatsapp_business_account');
        assert.equal(message.id, 'wamid.1');
        assert.equal(message.from, '27820000000');
        assert.equal(message.text.body, 'Book a table');
    });

    it('uses the Meta message id for delivery status', () => {
        const status = statusToMeta({
            timestamp: '2026-12-07T10:01:00Z',
            data: { message_id: 'uuid-1', whatsapp_message_id: 'wamid.1', status: 'delivered' },
        });
        assert.equal(status.id, 'wamid.1');
        assert.equal(status.status, 'delivered');
    });
});

describe('whatomate send', () => {
    it('does not call Meta and does not retry a timeout', async () => {
        process.env.WHATOMATE_BASE_URL = 'http://whatomate.test';
        process.env.WHATOMATE_API_KEY = 'whm_test';
        process.env.WHATOMATE_DEFAULT_ACCOUNT = 'shared';
        const urls = [];
        const original = global.fetch;
        global.fetch = async (url) => {
            urls.push(String(url));
            const error = new Error('timed out');
            error.name = 'TimeoutError';
            throw error;
        };
        try {
            const result = await createWhatomateTransport().sendText('27820000000', 'Hello');
            assert.equal(result.ok, false);
            assert.equal(result.uncertain, true);
            assert.equal(urls.length, 1);
            assert.equal(urls.some((url) => url.includes('graph.facebook.com')), false);
        } finally {
            global.fetch = original;
        }
    });
});
