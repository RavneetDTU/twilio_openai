import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractCallEvents } from '../../src/services/whatsapp/calling/whatsappCallEvents.js';
import { isWhatsAppCallingEnabled, readPhoneMap } from '../../src/services/whatsapp/calling/whatsappCallConfig.js';

describe('WhatsApp calling webhook', () => {
    it('reads a connect event and ignores text messages', () => {
        const events = extractCallEvents({
            entry: [{
                changes: [
                    {
                        field: 'messages',
                        value: { messages: [{ id: 'm1', from: '27820000000', text: { body: 'book' } }] },
                    },
                    {
                        field: 'calls',
                        value: {
                            metadata: { phone_number_id: '1271533949382752', display_phone_number: '27821111111' },
                            calls: [{
                                id: 'wacid.1',
                                event: 'connect',
                                from: '27820000000',
                                to: '27821111111',
                                direction: 'USER_INITIATED',
                                session: { sdp_type: 'offer', sdp: 'v=0' },
                            }],
                        },
                    },
                ],
            }],
        });

        assert.equal(events.length, 1);
        assert.equal(events[0].callId, 'wacid.1');
        assert.equal(events[0].phoneNumberId, '1271533949382752');
        assert.equal(events[0].sdp, 'v=0');
        assert.equal(events[0].from, '27820000000');
    });

    it('does not invent a call from an empty body', () => {
        assert.deepEqual(extractCallEvents({}), []);
        assert.deepEqual(extractCallEvents({ entry: [{ changes: [{ field: 'messages', value: {} }] }] }), []);
    });
});

describe('WhatsApp calling config', () => {
    it('stays off unless the flag is exactly true', () => {
        const previous = process.env.WHATSAPP_CALLING_ENABLED;
        delete process.env.WHATSAPP_CALLING_ENABLED;
        assert.equal(isWhatsAppCallingEnabled(), false);
        process.env.WHATSAPP_CALLING_ENABLED = 'false';
        assert.equal(isWhatsAppCallingEnabled(), false);
        process.env.WHATSAPP_CALLING_ENABLED = 'true';
        assert.equal(isWhatsAppCallingEnabled(), true);
        if (previous === undefined) delete process.env.WHATSAPP_CALLING_ENABLED;
        else process.env.WHATSAPP_CALLING_ENABLED = previous;
    });

    it('reads a phone map and drops invalid JSON', () => {
        assert.deepEqual(readPhoneMap(''), {});
        assert.deepEqual(readPhoneMap('not-json'), {});
        assert.deepEqual(readPhoneMap('["1"]'), {});
        assert.deepEqual(readPhoneMap('{"1271533949382752":"42"}'), { '1271533949382752': '42' });
    });
});
