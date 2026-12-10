// Resolves the restaurant for one WhatsApp voice call.
// The called number fixes the restaurant for the whole call.
// An unknown number is rejected. There is no fallback to another restaurant.

import { buildPromptForTenant } from '../../../prompts/promptBuilder.js';
import { getTenantById, getTenantByPhone } from '../../tenantService.js';
import logger from '../../../utils/logger.js';
import { readPhoneMap } from './whatsappCallConfig.js';

export async function resolveWhatsAppCallRestaurant({ phoneNumberId, displayNumber, to }) {
    const map = readPhoneMap(process.env.WA_CALLING_PHONE_MAP);
    if (phoneNumberId && Object.prototype.hasOwnProperty.call(map, phoneNumberId)) {
        const tenant = await loadActiveTenant(map[phoneNumberId]);
        if (!tenant) {
            logger.error(`❌ [WhatsApp Call] phone_number_id ${phoneNumberId} is mapped to restaurant ${map[phoneNumberId]}, which is missing or inactive`);
        }
        return tenant;
    }

    const numbers = uniqueNumbers(to, displayNumber);
    for (const number of numbers) {
        const tenant = await getTenantByPhone(number);
        if (tenant && tenant.isActive !== false) {
            logger.info(`✅ [WhatsApp Call] ${number} → ${tenant.name} (${tenant.restaurantId})`);
            return tenant;
        }
    }

    logger.error(`❌ [WhatsApp Call] No restaurant for phone_number_id ${phoneNumberId || '(none)'} number ${numbers.join(' / ') || '(none)'}`);
    return null;
}

export function personaFromTenant(tenant) {
    const instructions = buildPromptForTenant(tenant);
    const greetingFromFlow = tenant.questionFlow?.find((question) => question.title === 'Greeting')?.botMessage;
    return {
        id: tenant.restaurantId,
        restaurantId: tenant.restaurantId,
        name: tenant.name,
        model: process.env.OPENAI_REALTIME_MODEL || tenant.model || 'gpt-realtime-2.1',
        voice: tenant.voice || 'marin',
        temperature: tenant.temperature ?? 0.8,
        speed: tenant.speed || undefined,
        greetingMessage: greetingFromFlow
            || tenant.greetingMessage
            || `Hello! Welcome to ${tenant.name}. How can I help you today?`,
        instructions,
    };
}

async function loadActiveTenant(restaurantId) {
    const tenant = await getTenantById(String(restaurantId));
    if (!tenant || tenant.isActive === false) return null;
    return tenant;
}

function uniqueNumbers(...values) {
    const seen = new Set();
    const numbers = [];
    for (const value of values) {
        const raw = String(value || '').trim();
        if (!raw) continue;
        const digits = raw.replace(/[^0-9]/g, '');
        for (const candidate of [raw, digits ? `+${digits}` : '', digits]) {
            if (!candidate || seen.has(candidate)) continue;
            seen.add(candidate);
            numbers.push(candidate);
        }
    }
    return numbers;
}
