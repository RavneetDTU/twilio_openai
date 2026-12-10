// Whatomate → MyBooki events. Mounted at /webhooks/whatomate.
// Processed only when WHATSAPP_PROVIDER=whatomate. Signature is HMAC-SHA256
// of the raw body, header X-Webhook-Signature: sha256=<hex>.

import express from 'express';
import logger from '../utils/logger.js';
import { getWhatsAppDeps } from './whatsappWebhook.js';
import { isWhatomateProvider, whatomateAccountMap, getWhatomateConfig } from '../services/whatsapp/whatomate/config.js';
import { bindAccount } from '../services/whatsapp/whatomate/context.js';
import {
    incomingToMetaBody,
    statusToMeta,
    templateStatusToMeta,
    verifyWhatomateSignature,
} from '../services/whatsapp/whatomate/events.js';
import { processWhatsAppWebhook } from '../services/whatsapp/whatsappProcessor.js';

const router = express.Router();

function restaurantForAccount(account) {
    const matches = Object.entries(whatomateAccountMap())
        .filter(([, name]) => name === account)
        .map(([restaurantId]) => restaurantId);
    return matches.length === 1 ? matches[0] : '';
}

async function handleEvent(event) {
    const name = event?.event;
    const deps = getWhatsAppDeps();
    if (name === 'message.incoming') {
        const account = event?.data?.whatsapp_account || '';
        const body = incomingToMetaBody(event);
        await bindAccount(account, () => processWhatsAppWebhook(body, deps));
        return;
    }
    if (name === 'message.status') {
        const status = statusToMeta(event);
        if (!status) return;
        if (deps.marketing) await deps.marketing.applyStatuses([status]);
        if (deps.inbox) await deps.inbox.applyStatuses([status]);
        return;
    }
    if (name === 'template.status') {
        const value = templateStatusToMeta(event);
        if (!value || !deps.marketing) return;
        const restaurantId = restaurantForAccount(event?.data?.whatsapp_account || '');
        if (restaurantId) value.restaurantId = restaurantId;
        await deps.marketing.applyTemplateStatus(value);
    }
}

router.post('/', (req, res) => {
    if (!isWhatomateProvider()) {
        logger.warn('⚠️ [Whatomate] Event ignored because WHATSAPP_PROVIDER is not whatomate');
        return res.status(200).json({ ignored: true });
    }
    const { webhookSecret } = getWhatomateConfig();
    if (!webhookSecret || !verifyWhatomateSignature(req.rawBody, req.get('x-webhook-signature') || '', webhookSecret)) {
        logger.warn('⚠️ [Whatomate] Invalid webhook signature');
        return res.sendStatus(401);
    }
    res.sendStatus(200);
    const event = req.body;
    setImmediate(() => {
        handleEvent(event).catch((error) => {
            logger.error(`❌ [Whatomate] Event processing failed: ${error.stack || error.message}`);
        });
    });
});

export default router;
