/*
 * signalEvents.js
 *
 * Handles responses from Brave Signal, the customer alert app, at /api/signal/responses
 */

// Third-party dependencies
const crypto = require('crypto')

// In-house dependencies
const helpers = require('./utils/helpers')
const twilioHelpers = require('./utils/twilioHelpers')
const teamsHelpers = require('./utils/teamsHelpers')
const db = require('./db/db')
const { EVENT_TYPE, SERVICES, SESSION_STATUS } = require('./enums/index')
const { cancelRemindersForSession } = require('./sensorEvents')
const particle = require('./particle')

const toleranceSeconds = 5 * 60

class SignalResponseError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function authorize(req, res, next) {
  const secret = helpers.getEnvVar('SIGNAL_SECRET')
  const timestamp = req.get('X-Signal-Timestamp') || ''
  const signature = req.get('X-Signal-Signature') || ''

  if (secret && /^\d+$/.test(timestamp) && Math.abs(Date.now() / 1000 - Number(timestamp)) <= toleranceSeconds && /^[0-9a-f]{64}$/.test(signature)) {
    const expected = crypto
      .createHmac('sha256', secret)
      .update(`${timestamp}.${req.rawBody || ''}`)
      .digest()
    if (crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
      next()
      return
    }
  }

  helpers.logError(`Unauthorized request to ${req.path}`)
  res.status(401).send({ status: 'error', message: 'Unauthorized' })
}

async function tellOtherServices(client, device, session) {
  if (client.responderPhoneNumbers && client.responderPhoneNumbers.length > 0) {
    const messageKey = 'respondedViaApp'
    const textMessage = helpers.translateMessageKeyToMessage(messageKey, client, device)
    await twilioHelpers.sendMessageToPhoneNumbers(device.deviceTwilioNumber, client.responderPhoneNumbers, textMessage)
    await db.createEvent(session.sessionId, EVENT_TYPE.MSG_SENT, messageKey, client.responderPhoneNumbers)
  }

  const teamsEvent = client.teamsId && client.teamsAlertChannelId ? await db.getLatestRespondableTeamsEvent(session.sessionId) : null
  if (teamsEvent) {
    const teamsMessageKey = 'teamsRespondedViaApp'
    const adaptiveCard = teamsHelpers.createAdaptiveCard(teamsMessageKey, 'Update', client, device)
    const response = await teamsHelpers.sendUpdateTeamsCard(client.teamsId, client.teamsAlertChannelId, teamsEvent.messageId, adaptiveCard)
    if (!response || !response.messageId) throw new Error(`Failed to update Teams card for session ${session.sessionId}`)
    await db.createTeamsEvent(session.sessionId, EVENT_TYPE.MSG_SENT, teamsMessageKey, response.messageId)
  }
}

// Returns whether this is news to responders on the other services
async function handleAccept(session, responder, pgClient) {
  if (session.sessionRespondedVia === SERVICES.APP) return false
  if (session.sessionRespondedVia) throw new SignalResponseError(409, `Already responded via ${session.sessionRespondedVia}`)

  await db.updateSessionRespondedVia(session.sessionId, SERVICES.APP, pgClient)
  await db.updateSessionResponseTime(session.sessionId, pgClient)
  await db.createEvent(session.sessionId, EVENT_TYPE.MSG_RECEIVED, `app: ${responder.name} is on it`, [], pgClient)
  return true
}

// Leaves the sensor and session in the same state as the matching SMS survey response
async function handleOutcome(device, session, responder, outcome, pgClient) {
  if (session.sessionRespondedVia !== SERVICES.APP) throw new SignalResponseError(409, 'Session is not being responded to in the app')

  await db.createEvent(session.sessionId, EVENT_TYPE.MSG_RECEIVED, `app: ${responder.name} recorded ${outcome}`, [], pgClient)
  await db.updateSessionSelectedSurveyCategory(session.sessionId, outcome, pgClient)

  if (!session.doorOpened && outcome === 'Occupant Okay') {
    // Someone is still inside, so keep watching and allow new alerts
    await particle.resetMonitoring(device.particleDeviceId)
    await db.updateSessionRespondedVia(session.sessionId, null, pgClient)
    await db.updateSession(session.sessionId, SESSION_STATUS.ACTIVE, false, false, pgClient)
  } else {
    if (!session.doorOpened) await particle.resetStateToZero(device.particleDeviceId)
    await db.updateSession(session.sessionId, SESSION_STATUS.COMPLETED, true, true, pgClient)
  }
}

async function processResponse({ type, sessionId, responder, outcome }) {
  const pgClient = await db.beginTransaction()
  if (!pgClient) throw new Error('Error starting transaction')

  let client
  let device
  let session
  let isNewlyAccepted = false
  try {
    session = await db.getSessionWithSessionId(sessionId, pgClient)
    if (!session) throw new SignalResponseError(404, 'Session not found')
    if (session.sessionStatus !== SESSION_STATUS.ACTIVE) throw new SignalResponseError(409, `Session is ${session.sessionStatus}`)
    device = await db.getDeviceWithDeviceId(session.deviceId, pgClient)
    client = await db.getClientWithClientId(device.clientId, pgClient)

    if (type === 'accept') isNewlyAccepted = await handleAccept(session, responder, pgClient)
    else await handleOutcome(device, session, responder, outcome, pgClient)

    await db.commitTransaction(pgClient)
  } catch (error) {
    await db.rollbackTransaction(pgClient)
    throw error
  }

  if (isNewlyAccepted) {
    cancelRemindersForSession(sessionId)
    try {
      await tellOtherServices(client, device, session)
    } catch (error) {
      helpers.logError(`Telling other services about app response to session ${sessionId}: ${error.message}`)
    }
  }
}

async function handleSignalResponse(req, res) {
  try {
    const { type, sessionId, responder, outcome } = req.body
    if (!['accept', 'outcome'].includes(type) || !sessionId || !responder || !responder.name || (type === 'outcome' && !outcome)) {
      throw new SignalResponseError(400, 'Bad Request')
    }
    await processResponse(req.body)
    res.status(200).send({ status: 'success' })
  } catch (error) {
    if (!error.status || error.status === 400) helpers.logError(`Error on ${req.path}: ${error.message}`)
    res.status(error.status || 500).send({ status: 'error', message: error.status ? error.message : 'Internal Server Error' })
  }
}

module.exports = {
  authorize,
  handleSignalResponse,
}
