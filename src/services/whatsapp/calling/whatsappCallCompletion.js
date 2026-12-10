// After a WhatsApp voice call, run the same reservation path as a phone call:
// intent, booking extraction, reservation API, deposit SMS, and restaurant email.
// The transcript comes from the live session because a WhatsApp call has no
// Twilio recording.

import { v4 as uuidv4 } from 'uuid';
import { db } from '../../../config/firebase.js';
import logger from '../../../utils/logger.js';
import { extractBookingData, extractCallIntent, extractManagerMessageData } from '../../../utils/extraction.js';
import { getRestaurantDetails } from '../../../utils/config.js';
import smsService from '../../smsService.js';
import { sendBookingNotificationEmail } from '../../emailService.js';
import {
    classifyBooking,
    sendFailedBookingToApi,
    sendManagerMessageToApi,
    sendReservationToApi,
} from '../../callService.js';

const RESERVATION_SOURCE = 'whatsapp_call';

export async function beginWhatsAppCallLog({ callId, from, to, restaurantId, restaurantName }) {
    const paymentId = uuidv4();
    const callLogData = {
        callSid: callId,
        channel: 'whatsapp_voice',
        customerPhone: from || null,
        botPhone: to || null,
        restaurantId,
        restaurantName,
        paymentId,
        status: 'active',
        bookingStatus: 'pending',
        startTime: new Date(),
        recordingUrl: null,
        localFilePath: null,
        transcription: null,
        booking: emptyBooking(),
        duration: 0,
        smsSent: false,
        createdAt: new Date(),
        updatedAt: new Date(),
    };
    await db.collection('callLogs').doc(callId).set(callLogData);
    logger.info(`📝 [WhatsApp Call] CallLog ${callId} → ${restaurantName} (${restaurantId})`);
    return callLogData;
}

export async function completeWhatsAppCall({ callId, transcript, duration }) {
    const callLogRef = db.collection('callLogs').doc(callId);
    const callLogDoc = await callLogRef.get();
    if (!callLogDoc.exists) {
        logger.warn(`⚠️ [WhatsApp Call] No CallLog for ${callId}`);
        return null;
    }

    const existing = callLogDoc.data();
    if (existing.status === 'completed') {
        logger.info(`ℹ️ [WhatsApp Call] ${callId} already completed`);
        return existing;
    }

    const transcriptText = String(transcript || '').trim();
    const restaurantId = existing.restaurantId;
    logger.info(`🏪 [WhatsApp Call] Booking restaurant: ${existing.restaurantName} (${restaurantId})`);

    if (transcriptText) {
        const callIntent = await extractCallIntent(transcriptText);
        logger.info(`🔀 [WhatsApp Call] Intent: ${callIntent}`);
        if (callIntent === 'manager_message') {
            const messageData = await extractManagerMessageData(transcriptText);
            await callLogRef.update({
                callType: 'manager_message',
                bookingStatus: 'manager_message',
                transcription: transcriptText,
                managerMessage: messageData || { name: null, phoneNo: null, message: null },
                duration: duration || 0,
                status: 'completed',
                updatedAt: new Date(),
            });
            await sendManagerMessageToApi(restaurantId, messageData);
            return (await callLogRef.get()).data();
        }
    }

    let bookingData = null;
    if (transcriptText) {
        try {
            bookingData = await extractBookingData(transcriptText);
        } catch (error) {
            logger.error(`❌ [WhatsApp Call] Extraction failed for ${callId}: ${error.message}`);
        }
    }

    let depositAmount = 0;
    let restaurantNotificationEmail = null;
    try {
        const restaurantDetails = await getRestaurantDetails(restaurantId);
        depositAmount = Number(restaurantDetails?.depositAmount || restaurantDetails?.settings?.depositAmount || 0);
        restaurantNotificationEmail = restaurantEmail(restaurantDetails);
    } catch (error) {
        logger.error(`❌ [WhatsApp Call] Restaurant details failed for ${callId}: ${error.message}`);
    }

    const bookingAmount = bookingData?.guests ? Number(bookingData.guests) * depositAmount : 0;
    const bookingStatus = classifyBooking(bookingData);
    const booking = bookingData
        ? { ...bookingData, bookingAmount }
        : { ...emptyBooking(), bookingAmount: 0 };

    await callLogRef.update({
        transcription: transcriptText || null,
        booking,
        duration: duration || 0,
        status: 'completed',
        bookingStatus,
        updatedAt: new Date(),
    });

    if (bookingStatus === 'complete') {
        await sendReservationToApi(restaurantId, existing.paymentId, bookingData, transcriptText, RESERVATION_SOURCE);
        await sendDepositSms(callLogRef, booking, existing, bookingAmount);
        await sendRestaurantEmail(callLogRef, {
            toEmail: restaurantNotificationEmail,
            restaurantName: existing.restaurantName,
            bookingData,
            paymentId: existing.paymentId,
            bookingAmount,
        });
    } else {
        await sendFailedBookingToApi(restaurantId, bookingData, transcriptText);
    }

    return (await callLogRef.get()).data();
}

async function sendDepositSms(callLogRef, booking, existing, bookingAmount) {
    try {
        const smsResult = await smsService.sendAutomatedSms(
            { ...booking, bookingAmount },
            existing.paymentId,
            existing.restaurantName
        );
        await callLogRef.update({
            smsSent: smsResult.success,
            smsDetails: {
                sid: smsResult.sid || null,
                sentAt: smsResult.sentAt,
                status: smsResult.status || null,
                error: smsResult.error || null,
            },
            updatedAt: new Date(),
        });
    } catch (error) {
        logger.error(`❌ [WhatsApp Call] SMS failed: ${error.message}`);
    }
}

async function sendRestaurantEmail(callLogRef, { toEmail, restaurantName, bookingData, paymentId, bookingAmount }) {
    const emailResult = await sendBookingNotificationEmail({
        toEmail,
        restaurantName,
        customerName: bookingData?.name,
        customerPhone: bookingData?.phoneNo,
        guests: bookingData?.guests,
        bookingDate: bookingData?.date,
        bookingTime: bookingData?.time,
        paymentId,
        bookingAmount,
    });
    await callLogRef.update({
        emailSent: emailResult.success,
        emailDetails: {
            to: toEmail,
            messageId: emailResult.messageId || null,
            error: emailResult.error || null,
        },
        updatedAt: new Date(),
    });
}

function restaurantEmail(restaurantDetails) {
    return restaurantDetails?.RestaurantEmail
        || restaurantDetails?.notificationEmail
        || restaurantDetails?.email
        || restaurantDetails?.settings?.RestaurantEmail
        || restaurantDetails?.settings?.notificationEmail
        || restaurantDetails?.settings?.email
        || null;
}

function emptyBooking() {
    return {
        name: null,
        date: null,
        time: null,
        guests: null,
        phoneNo: null,
        allergy: null,
        notes: null,
        bookingAmount: 0,
    };
}
