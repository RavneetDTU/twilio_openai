// src/routes/whatsappWebhook.js
// =============================================================================
// WHATSAPP CLOUD API WEBHOOK — mounted at /webhook only when WHATSAPP_ENABLED=true
// =============================================================================
// GET  /webhook  Meta verification: hub.mode=subscribe + hub.verify_token → hub.challenge
// POST /webhook  X-Hub-Signature-256 checked on the raw body (req.rawBody, set by
//                the scoped express.json in server.js), then 200 at once and
//                the payload is processed in the background.
// =============================================================================

import express from 'express';
import OpenAI from 'openai';
import admin, { db } from '../config/firebase.js';
import { getAvailableCapacityForDate } from '../services/capacityService.js';
import manualBookingService from '../services/manualBookingService.js';
import smsService from '../services/smsService.js';
import { getTenantById, listTenants } from '../services/tenantService.js';
import logger from '../utils/logger.js';
import { createAvailabilityProvider } from '../services/whatsapp/whatsappAvailability.js';
import { createBookingAdapter } from '../services/whatsapp/whatsappBookingAdapter.js';
import whatsappClient from '../services/whatsapp/whatsappClient.js';
import { createFirestoreInboxStore, createInboxRecorder, wrapWhatsAppClient } from '../services/whatsapp/whatsappInbox.js';
import { getWhatsAppConfig } from '../services/whatsapp/whatsappConfig.js';
import { createContactService } from '../services/whatsapp/whatsappContactService.js';
import { processWhatsAppWebhook, restaurantFromTenant } from '../services/whatsapp/whatsappProcessor.js';
import {
    bookiHostRestaurant,
    createRestaurantDirectory,
} from '../services/whatsapp/whatsappRestaurantDirectory.js';
import { createFirestoreSessionStore } from '../services/whatsapp/whatsappSessionStore.js';
import { safeCompare, verifyWhatsAppSignature } from '../services/whatsapp/whatsappSignature.js';
import { isWhatomateProvider } from '../services/whatsapp/whatomate/config.js';
import { isWhatsAppCallingEnabled } from '../services/whatsapp/calling/whatsappCallConfig.js';
import { createMarketingBridge } from '../services/marketing/bridge.js';

const router = express.Router();

async function loadRestaurant(id) {
    const config = getWhatsAppConfig();
    const tenant = await getTenantById(String(id || ''));
    if (!tenant || tenant.isActive === false) return null;
    return restaurantFromTenant(tenant, config);
}

let deps = null;
export function getWhatsAppDeps() {
    return getDeps();
}
function getDeps() {
    if (!deps) {
        const inboxStore = createFirestoreInboxStore(db);
        const inbox = createInboxRecorder(inboxStore, { phoneNumberId: getWhatsAppConfig().phoneId });
        deps = {
            store: createFirestoreSessionStore(db),
            client: wrapWhatsAppClient(whatsappClient, () => inbox),
            inbox,
            availability: createAvailabilityProvider(),
            booking: createBookingAdapter({
                getAvailableCapacityForDate,
                createManualBooking: (...args) => manualBookingService.createManualBooking(...args),
                paymentBaseUrl: smsService.paymentBaseUrl,
                getConfig: getWhatsAppConfig,
                onBooked: ({ restaurant, waId, data, paymentId, bookingAmount }) => inbox.attachBooking({
                    phoneNumberId: getWhatsAppConfig().phoneId,
                    restaurantId: restaurant.id,
                    waId,
                    name: data?.name,
                    booking: {
                        paymentId,
                        date: data?.date,
                        time: data?.time,
                        guests: data?.guests,
                        name: data?.name,
                        status: 'booked',
                        paymentStatus: bookingAmount > 0 ? 'pending' : 'not_required',
                        bookingAmount,
                    },
                }),
            }),
            contacts: createContactService({ db, FieldValue: admin.firestore.FieldValue }),
            directory: createRestaurantDirectory({ listTenants, getTenantById }),
            loadRestaurant,
            hostRestaurant: () => bookiHostRestaurant(getWhatsAppConfig()),
            getConfig: getWhatsAppConfig,
            ai: process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null,
        };
        deps.marketing = createMarketingBridge({ db, getBookingDeps: () => deps });
    }
    return deps;
}

router.get('/', (req, res) => {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const { verifyToken } = getWhatsAppConfig();

    if (mode === 'subscribe' && verifyToken && typeof token === 'string' && safeCompare(token, verifyToken)) {
        logger.info('✅ [WhatsApp] Webhook verified by Meta');
        return res.status(200).type('text/plain').send(String(challenge ?? ''));
    }

    logger.warn('⚠️ [WhatsApp] Webhook verification failed (mode or verify token mismatch)');
    return res.sendStatus(403);
});

router.post('/', (req, res) => {
    const { appSecret } = getWhatsAppConfig();
    if (!appSecret) {
        logger.error('❌ [WhatsApp] APP_SECRET is not set — rejecting webhook');
        return res.sendStatus(401);
    }
    if (!verifyWhatsAppSignature(req.rawBody, req.get('x-hub-signature-256'), appSecret)) {
        logger.warn('⚠️ [WhatsApp] Invalid X-Hub-Signature-256 — webhook rejected');
        return res.sendStatus(401);
    }

    res.sendStatus(200);
    const body = req.body;
    setImmediate(() => {
        if (isWhatsAppCallingEnabled()) {
            import('../services/whatsapp/calling/whatsappCallService.js')
                .then((calling) => calling.handleWhatsAppCallWebhook(body))
                .catch((error) => logger.error(`❌ [WhatsApp Call] Webhook processing failed: ${error.stack || error.message}`));
        }
        if (isWhatomateProvider()) {
            logger.info('ℹ️ [WhatsApp] Meta webhook acknowledged and not processed (WHATSAPP_PROVIDER=whatomate)');
            return;
        }
        processWhatsAppWebhook(body, getDeps())
            .catch((error) => logger.error(`❌ [WhatsApp] Webhook processing failed: ${error.stack || error.message}`));
        if (shouldForwardToWhatomate(body)) {
            forwardToWhatomate(req.rawBody, req.get('x-hub-signature-256'))
                .catch((error) => logger.error(`❌ [WhatsApp] Whatomate forward failed: ${error.message}`));
        }
    });
});

// Healthiclick (and any other number on this Meta app) is not this bot's
// WA_PHONE_ID. Meta still posts those messages and calls here, and they were
// dropped. Forward the original signed body to the test Whatomate.
function shouldForwardToWhatomate(body) {
    const { phoneId } = getWhatsAppConfig();
    for (const entry of body?.entry || []) {
        for (const change of entry.changes || []) {
            const id = change?.value?.metadata?.phone_number_id;
            if (id && id !== phoneId) return true;
        }
    }
    return false;
}

async function forwardToWhatomate(rawBody, signature) {
    const url = process.env.WHATOMATE_WEBHOOK_URL || 'http://127.0.0.1:5071/api/webhook';
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(signature ? { 'X-Hub-Signature-256': signature } : {}),
        },
        body: rawBody,
    });
    if (!response.ok) {
        const text = await response.text();
        throw new Error(`${response.status} ${text.slice(0, 200)}`);
    }
    logger.info(`↪️ [WhatsApp] Forwarded webhook to Whatomate (${url})`);
}

export default router;
