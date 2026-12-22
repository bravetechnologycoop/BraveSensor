/*
 * signalOutbox.js
 *
 * Sends session events to Brave Signal, the customer alert app.
 * Events are saved in the same transaction as the session change, then sent after it commits and retried until they arrive.
 */

// Third-party dependencies
const axios = require('axios')
const crypto = require('crypto')

// In-house dependencies
const helpers = require('./utils/helpers')
const db = require('./db/db')
const { EVENT_TYPE, SERVICES, SESSION_STATUS } = require('./enums/index')

const sweepIntervalMs = 5000

async function queue(client, sessionId, event, pgClient) {
  if (!client.signalEnabled) return
  await db.createSignalOutboxEvent(sessionId, { ...event, sessionId, clientId: client.clientId }, pgClient)
}

async function queueAlert(client, device, sessionId, eventType, eventData, pgClient) {
  await queue(
    client,
    sessionId,
    {
      type: 'alert',
      kind: eventType === EVENT_TYPE.STILLNESS_ALERT ? 'stillness' : 'duration',
      room: device.displayName,
      deviceId: device.deviceId,
      occupiedMinutes: Math.round(eventData.occupancyDuration || 0),
      outcomes: client.surveyCategories,
    },
    pgClient,
  )
}

async function queueDoorOpened(client, sessionId, pgClient) {
  await queue(client, sessionId, { type: 'door_opened' }, pgClient)
}

// Compares a session before and after an SMS or Teams response, and passes on what changed.
async function queueResponse(client, before, after, pgClient) {
  if (!before.sessionRespondedVia && after.sessionRespondedVia) {
    await queue(client, after.sessionId, { type: 'responded', via: after.sessionRespondedVia === SERVICES.TEAMS ? 'teams' : 'sms' }, pgClient)
  }

  const isCompleted = before.sessionStatus !== SESSION_STATUS.COMPLETED && after.sessionStatus === SESSION_STATUS.COMPLETED
  const isMonitoringAgain = before.sessionRespondedVia && !after.sessionRespondedVia
  if (isCompleted || isMonitoringAgain) {
    await queue(client, after.sessionId, { type: 'closed', outcome: after.selectedSurveyCategory || 'Closed' }, pgClient)
  }
}

async function send(event) {
  const url = helpers.getEnvVar('SIGNAL_URL')
  const secret = helpers.getEnvVar('SIGNAL_SECRET')
  if (!url || !secret) throw new Error('SIGNAL_URL and SIGNAL_SECRET are not configured')

  const body = JSON.stringify({ ...event.payload, eventId: event.event_id })
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
  await axios.post(`${url}/v1/source/sensor/events`, body, {
    headers: { 'Content-Type': 'application/json', 'X-Signal-Timestamp': timestamp, 'X-Signal-Signature': signature },
    timeout: 10000,
  })
}

// Never throws, so it can follow a committed transaction without affecting the other alert services.
async function flush() {
  try {
    // An alert this old would send staff to a room that has long since changed
    const expired = await db.deleteExpiredSignalOutboxEvents()
    expired.forEach(event => helpers.logError(`Brave Signal never received ${event.payload.type} for session ${event.session_id}`))

    let events = await db.claimSignalOutboxEvents()
    while (events.length > 0) {
      // eslint-disable-next-line no-await-in-loop
      const sent = await Promise.all(
        events.map(async event => {
          try {
            await send(event)
            await db.deleteSignalOutboxEvent(event.id)
            return true
          } catch (error) {
            helpers.logError(
              `Sending ${event.payload.type} for session ${event.session_id} to Brave Signal failed (attempt ${event.attempts}): ${error.message}`,
            )
            return false
          }
        }),
      )
      // eslint-disable-next-line no-await-in-loop
      events = sent.includes(true) ? await db.claimSignalOutboxEvents() : []
    }
  } catch (error) {
    helpers.logError(`signalOutbox flush: ${error.message}`)
  }
}

function startSweeping() {
  setInterval(flush, sweepIntervalMs).unref()
}

module.exports = {
  queueAlert,
  queueDoorOpened,
  queueResponse,
  flush,
  startSweeping,
}
