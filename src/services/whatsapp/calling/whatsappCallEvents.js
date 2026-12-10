// Pulls Meta Cloud API `calls` webhook entries out of a WhatsApp payload.
// Message, status, and template events are ignored.

export function extractCallEvents(body) {
    const events = [];
    for (const entry of body?.entry || []) {
        for (const change of entry?.changes || []) {
            if (change?.field !== 'calls') continue;
            const value = change.value || {};
            const phoneNumberId = String(value.metadata?.phone_number_id || '');
            const displayNumber = String(value.metadata?.display_phone_number || '');
            for (const call of value.calls || []) {
                if (!call?.id) continue;
                events.push({
                    event: call.event || '',
                    callId: String(call.id),
                    from: call.from ? String(call.from) : '',
                    to: call.to ? String(call.to) : displayNumber,
                    direction: call.direction || '',
                    sdp: call.session?.sdp || '',
                    sdpType: call.session?.sdp_type || '',
                    phoneNumberId,
                    displayNumber,
                    status: call.status || '',
                    duration: Number(call.duration) || 0,
                });
            }
        }
    }
    return events;
}
