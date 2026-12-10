import { db } from '../config/firebase.js';
import logger from '../utils/logger.js';
import { downloadFile } from '../utils/download.js';
import { transcribeAudio } from '../utils/transcription.js';
import { extractBookingData, extractCallIntent, extractManagerMessageData } from '../utils/extraction.js';
import { v4 as uuidv4 } from 'uuid';
import smsService from './smsService.js';
import { sendBookingNotificationEmail } from './emailService.js';
import { getRestaurantDetails } from '../utils/config.js';
import { resolveSittingIdForReservation } from './capacityService.js';
import { normaliseTime } from './restaurantAvailabilityService.js';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const RESERVATION_API_BASE = 'https://mybookiapis.booki.co.za/restaurants';

const getRestaurantNotificationEmail = (restaurantDetails) => {
    return (
        restaurantDetails?.RestaurantEmail ||
        restaurantDetails?.notificationEmail ||
        restaurantDetails?.email ||
        restaurantDetails?.settings?.RestaurantEmail ||
        restaurantDetails?.settings?.notificationEmail ||
        restaurantDetails?.settings?.email ||
        null
    );
};

/**
 * Creates a new CallLog document when a call starts.
 *
 * Restaurant identity is NOT resolved here — it is patched in ~1s later by
 * patchCallLogTenant() once the WebSocket 'start' event fires and the
 * dispatcher resolves the tenant from prompts.json.
 *
 * @param {Object} params
 * @param {string} params.callSid
 * @param {string} params.from - Customer Phone (forwarded restaurant number)
 * @param {string} params.to  - Bot Phone (shared Twilio number)
 */
export const createCallLog = async ({ callSid, from, to }) => {
    logger.info(`📝 Creating CallLog for SID: ${callSid}`);

    try {
        const paymentId = uuidv4();

        const callLogData = {
            callSid,
            customerPhone: from,
            botPhone: to,
            restaurantId:   null,   // patched by patchCallLogTenant() once WebSocket resolves tenant
            restaurantName: null,   // patched by patchCallLogTenant() once WebSocket resolves tenant
            paymentId,
            status: 'active',
            bookingStatus: 'pending',
            startTime: new Date(),
            recordingUrl: null,
            localFilePath: null,
            transcription: null,
            booking: {
                name: null,
                date: null,
                time: null,
                guests: null,
                phoneNo: null,
                allergy: null,
                notes: null,
                bookingAmount: 0
            },
            duration: 0,
            smsSent: false,
            smsDetails: {
                sid: null,
                sentAt: null,
                status: null,
                error: null
            },
            createdAt: new Date(),
            updatedAt: new Date()
        };

        await db.collection('callLogs').doc(callSid).set(callLogData);

        logger.info(`✅ CallLog Created: ${callSid} (Payment ID: ${paymentId}) — restaurant identity will be patched by WebSocket start event`);
        return callLogData;
    } catch (error) {
        logger.error(`❌ Error creating CallLog for ${callSid}: ${error.message}`);
        throw error;
    }
};

/**
 * Classifies a booking as 'complete' or 'failed' based on critical fields.
 * Complete = has name + phone + date (all 3 required)
 * Failed = missing any of the 3 critical fields
 * @param {Object|null} bookingData 
 * @returns {'complete'|'failed'}
 */
export const classifyBooking = (bookingData) => {
    if (!bookingData) return 'failed';

    const hasName = bookingData.name && bookingData.name.trim() !== '';
    const hasPhone = bookingData.phoneNo && bookingData.phoneNo.trim() !== '';
    const hasDate = bookingData.date && bookingData.date.trim() !== '';

    if (hasName && hasPhone && hasDate) {
        return 'complete';
    }
    return 'failed';
};

/**
 * Posts the booking to the external reservation API.
 * @param {string} restaurantId 
 * @param {Object} bookingData 
 * @param {string} transcriptText 
 */
export const sendReservationToApi = async (restaurantId, paymentId, bookingData, transcriptText, source = 'phone') => {
    const url = `${RESERVATION_API_BASE}/${restaurantId}/reservations`;

    let sittingId = null;
    try {
        sittingId = await resolveSittingIdForReservation(
            restaurantId,
            bookingData.date,
            bookingData.time,
            bookingData.guests
        );
    } catch (sittingErr) {
        logger.error(`❌ [Capacity] Could not resolve sitting for reservation: ${sittingErr.message}`);
    }

    const apiTime = normaliseTime(bookingData.time) || null;
    if (bookingData.time && !apiTime) {
        logger.error(`❌ Reservation time "${bookingData.time}" is not HH:mm and could not be converted`);
    }

    const payload = {
        reference_id: paymentId || null,
        name: bookingData.name || null,
        phone: bookingData.phoneNo || null,
        date: bookingData.date || null,
        time: apiTime,
        party_size: bookingData.guests || 0,
        allergies: bookingData.allergy || null,
        notes: bookingData.notes || null,
        transcription: transcriptText || null,
        source: source || 'phone',
        ...(sittingId != null ? { sitting_id: sittingId } : {})
    };

    logger.info(`📡 Sending reservation to API: ${url}`);
    logger.info(`📦 Payload: ${JSON.stringify(payload, null, 2)}`);

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const errorText = await response.text();
            logger.error(`❌ Reservation API error (${response.status}): ${errorText}`);
            return { success: false, status: response.status, error: errorText };
        }

        const result = await response.json();
        logger.info(`✅ Reservation API success: ${JSON.stringify(result, null, 2)}`);
        return { success: true, data: result };

    } catch (apiError) {
        logger.error(`❌ Reservation API request failed: ${apiError.message}`);
        return { success: false, error: apiError.message };
    }
};

/**
 * Posts a manager message to the dashboard API.
 * Endpoint: POST /restaurants/:restaurantId/other-messages
 * @param {string} restaurantId
 * @param {Object|null} messageData - { name, phoneNo, message }
 */
export const sendManagerMessageToApi = async (restaurantId, messageData) => {
    const url = `${RESERVATION_API_BASE}/${restaurantId}/other-messages`;

    const now = new Date();
    const callDate = now.toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });
    const callTime = now.toLocaleTimeString('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', minute: '2-digit', hour12: false });

    const payload = {
        call_date: callDate,
        call_time: callTime,
        name: messageData?.name || 'Not Provided',
        phonenumber: messageData?.phoneNo || 'Not Provided',
        message: messageData?.message || 'Not Provided'
    };

    logger.info(`📡 [Manager Message] Sending to API: ${url}`);
    logger.info(`📦 [Manager Message] Payload: ${JSON.stringify(payload, null, 2)}`);

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const errorText = await response.text();
            logger.error(`❌ Manager Message API error (${response.status}): ${errorText}`);
            return { success: false, status: response.status, error: errorText };
        }

        const result = await response.json();
        logger.info(`✅ Manager Message API success: ${JSON.stringify(result, null, 2)}`);
        return { success: true, data: result };

    } catch (apiError) {
        logger.error(`❌ Manager Message API request failed: ${apiError.message}`);
        return { success: false, error: apiError.message };
    }
};

/**
 * Posts failed/incomplete booking to the failed-bookings API.
 * Missing fields are sent as "Not Provided".
 * @param {string} restaurantId 
 * @param {Object|null} bookingData 
 * @param {string} transcriptText 
 */
export const sendFailedBookingToApi = async (restaurantId, bookingData, transcriptText) => {
    const url = `${RESERVATION_API_BASE}/${restaurantId}/failed-bookings`;

    // Get current date/time in Africa/Johannesburg timezone for call_date and call_time
    const now = new Date();
    const callDate = now.toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' }); // "YYYY-MM-DD"
    const callTime = now.toLocaleTimeString('en-GB', { timeZone: 'Africa/Johannesburg', hour: '2-digit', minute: '2-digit', hour12: false }); // "HH:mm"

    const payload = {
        call_date: callDate,
        call_time: callTime,
        guest_name: bookingData?.name || 'Not Provided',
        phone: bookingData?.phoneNo || 'Not Provided',
        date: bookingData?.date || 'Not Provided',
        time: bookingData?.time || 'Not Provided',
        party_size: bookingData?.guests || 0,
        allergies: bookingData?.allergy || 'Not Provided',
        notes: bookingData?.notes || 'Not Provided',
        transcription: transcriptText || 'Not Provided'
    };

    logger.info(`📡 Sending failed booking to API: ${url}`);
    logger.info(`📦 Failed Booking Payload: ${JSON.stringify(payload, null, 2)}`);

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        if (!response.ok) {
            const errorText = await response.text();
            logger.error(`❌ Failed Booking API error (${response.status}): ${errorText}`);
            return { success: false, status: response.status, error: errorText };
        }

        const result = await response.json();
        logger.info(`✅ Failed Booking API success: ${JSON.stringify(result, null, 2)}`);
        return { success: true, data: result };

    } catch (apiError) {
        logger.error(`❌ Failed Booking API request failed: ${apiError.message}`);
        return { success: false, error: apiError.message };
    }
};

/**
 * Updates the CallLog with recording details when the call completes.
 * @param {Object} params
 * @param {string} params.callSid
 * @param {string} params.recordingUrl
 * @param {number} params.duration
 */
export const updateCallLog = async ({ callSid, recordingUrl, duration }) => {
    logger.info(`📝 Updating CallLog for SID: ${callSid}`);

    try {
        if (!callSid) throw new Error("Missing CallSid");

        const fileName = `${callSid}.mp3`;
        const localPath = path.resolve('recordings', fileName);

        let savedPath = null;
        let transcriptText = null;
        let bookingData = null;

        try {
            await downloadFile(recordingUrl, localPath);
            savedPath = localPath;

            // Transcribe only — intent check runs first before any data extraction
            transcriptText = await transcribeAudio(localPath);

        } catch (processErr) {
            logger.error(`❌ Failed processing (download/transcribe) for ${callSid}: ${processErr.message}`);
        }

        // Get reference to the document
        const callLogRef = db.collection('callLogs').doc(callSid);
        const callLogDoc = await callLogRef.get();

        if (!callLogDoc.exists) {
            logger.warn(`⚠️ Warning: No active CallLog found for SID: ${callSid}`);
            return null;
        }

        const existingData = callLogDoc.data();
        logger.info(`🏪 Booking Restaurant: ${existingData.restaurantName} (ID: ${existingData.restaurantId})`);

        // =====================================================================
        // INTENT DETECTION — Classify this call before any reservation logic
        // =====================================================================
        if (transcriptText) {
            const callIntent = await extractCallIntent(transcriptText);
            logger.info(`🔀 Call intent detected: "${callIntent}" for ${callSid}`);

            if (callIntent === 'manager_message') {
                logger.info(`📩 Manager message call detected for ${callSid} — routing to manager message flow`);

                // Extract name, phone, and message from the transcript
                const messageData = await extractManagerMessageData(transcriptText);

                // Persist to Firebase with manager_message type
                await callLogRef.update({
                    callType: 'manager_message',
                    bookingStatus: 'manager_message',
                    recordingUrl,
                    localFilePath: savedPath,
                    transcription: transcriptText,
                    managerMessage: messageData || { name: null, phoneNo: null, message: null },
                    duration,
                    status: 'completed',
                    updatedAt: new Date()
                });
                logger.info(`✅ CallLog updated as manager_message for ${callSid}`);

                // Push to dashboard API
                await sendManagerMessageToApi(existingData.restaurantId, messageData);

                const updatedDoc = await callLogRef.get();
                return updatedDoc.data();
            }
        }
        // =====================================================================

        // RESERVATION PATH: Extract booking data only now (intent confirmed as reservation/unknown)
        try {
            if (transcriptText) {
                bookingData = await extractBookingData(transcriptText);
            }
        } catch (extractErr) {
            logger.error(`❌ Failed to extract booking data for ${callSid}: ${extractErr.message}`);
        }

        // Fetch restaurant details for deposit and notification email
        let depositAmount = 0;
        let restaurantNotificationEmail = null;
        try {
            const restaurantDetails = await getRestaurantDetails(existingData.restaurantId);
            depositAmount = Number(
                restaurantDetails?.depositAmount || restaurantDetails?.settings?.depositAmount || 0
            );
            restaurantNotificationEmail = getRestaurantNotificationEmail(restaurantDetails);
        } catch (configErr) {
            logger.error(`❌ Failed to read restaurant details for ${callSid}: ${configErr.message}`);
        }

        // Calculate total booking amount
        let bookingAmount = 0;
        if (bookingData && bookingData.guests) {
            bookingAmount = Number(bookingData.guests) * depositAmount;
        }

        // Classify the booking: 'complete' (has name+phone+date) or 'failed'
        const bookingStatus = classifyBooking(bookingData);
        logger.info(`📊 Booking classified as: ${bookingStatus} for ${callSid}`);

        // Update the document
        const updateData = {
            recordingUrl,
            localFilePath: savedPath,
            transcription: transcriptText,
            booking: bookingData ? { ...bookingData, bookingAmount } : {
                name: null,
                date: null,
                time: null,
                guests: null,
                phoneNo: null,
                allergy: null,
                notes: null,
                bookingAmount: 0
            },
            duration,
            status: 'completed',
            bookingStatus,
            updatedAt: new Date()
        };

        await callLogRef.update(updateData);
        logger.info(`✅ CallLog Updated: ${callSid} -> URL: ${recordingUrl}`);

        // Route to the correct API based on booking classification
        if (bookingStatus === 'complete') {
            // COMPLETE: Send to existing reservation API
            logger.info(`✅ Complete booking detected for ${callSid} — sending to Reservation API`);
            await sendReservationToApi(existingData.restaurantId, existingData.paymentId, bookingData, transcriptText);

            // Send automated SMS for complete bookings
            logger.info(`📱 Attempting to send automated SMS for ${callSid}...`);
            try {
                const bookingDataForSms = { ...bookingData, bookingAmount };

                const smsResult = await smsService.sendAutomatedSms(
                    bookingDataForSms,
                    existingData.paymentId,
                    existingData.restaurantName
                );

                await callLogRef.update({
                    smsSent: smsResult.success,
                    smsDetails: {
                        sid: smsResult.sid || null,
                        sentAt: smsResult.sentAt,
                        status: smsResult.status || null,
                        error: smsResult.error || null
                    },
                    updatedAt: new Date()
                });

                if (smsResult.success) {
                    logger.info(`✅ Automated SMS sent for ${callSid} (SID: ${smsResult.sid})`);
                } else {
                    logger.warn(`⚠️ SMS failed for ${callSid}: ${smsResult.error}`);
                }
            } catch (smsError) {
                logger.error(`❌ SMS error for ${callSid}: ${smsError.message}`);
            }

            // Trigger restaurant email notification in the same post-booking phase as SMS
            logger.info(`📧 Attempting restaurant email notification for ${callSid}...`);
            const emailResult = await sendBookingNotificationEmail({
                toEmail: restaurantNotificationEmail,
                restaurantName: existingData.restaurantName,
                customerName: bookingData?.name,
                customerPhone: bookingData?.phoneNo,
                guests: bookingData?.guests,
                bookingDate: bookingData?.date,
                bookingTime: bookingData?.time,
                paymentId: existingData.paymentId,
                bookingAmount
            });

            await callLogRef.update({
                emailSent: emailResult.success,
                emailDetails: {
                    to: restaurantNotificationEmail,
                    messageId: emailResult.messageId || null,
                    accepted: emailResult.accepted || [],
                    response: emailResult.response || null,
                    sentAt: emailResult.sentAt || null,
                    error: emailResult.error || null
                },
                updatedAt: new Date()
            });

            if (emailResult.success) {
                logger.info(`✅ Restaurant notification email sent for ${callSid}`);
            } else {
                logger.warn(`⚠️ Restaurant notification email failed for ${callSid}: ${emailResult.error}`);
            }
        } else {
            // FAILED: Send to failed-bookings API
            logger.info(`⚠️ Failed/incomplete booking detected for ${callSid} — sending to Failed Booking API`);
            await sendFailedBookingToApi(existingData.restaurantId, bookingData, transcriptText);
        }

        const updatedDoc = await callLogRef.get();
        return updatedDoc.data();

    } catch (error) {
        logger.error(`❌ Error updating CallLog for ${callSid}: ${error.message}`);
        throw error;
    }
};

/**
 * Patches restaurantId and restaurantName into a CallLog document.
 *
 * Called from the WebSocket 'start' event in server.js, ~1 second after the
 * call log is first created. By this point the dispatcher has resolved the
 * correct tenant from prompts.json, so we have accurate restaurant identity
 * without any hardcoded map in this file.
 *
 * @param {string} callSid       - Twilio CallSid (Firestore document ID)
 * @param {string} restaurantId  - Resolved tenant restaurantId (e.g. "3")
 * @param {string} restaurantName - Resolved tenant name (e.g. "Bjorn's Steakhouse")
 */
export const patchCallLogTenant = async (callSid, restaurantId, restaurantName) => {
    try {
        if (!callSid || !restaurantId || !restaurantName) {
            logger.warn(`⚠️ patchCallLogTenant: missing params — callSid:${callSid}, id:${restaurantId}, name:${restaurantName}`);
            return;
        }

        await db.collection('callLogs').doc(callSid).update({
            restaurantId,
            restaurantName,
            updatedAt: new Date()
        });

        logger.info(`✅ CallLog tenant patched: ${callSid} → ${restaurantName} (${restaurantId})`);
    } catch (error) {
        // Non-fatal — log and continue. The call still works; only the log tag is missing.
        logger.error(`❌ patchCallLogTenant failed for ${callSid}: ${error.message}`);
    }
};

