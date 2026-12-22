const axios = require('axios')

const helpers = require('./helpers')

const defaultTimeoutMs = 5000
const defaultRetryDelaysMs = [1000, 2000, 4000]
const heartbeatIntervalMs = 30000
let heartbeatTimer

function getConfig() {
  return {
    timeoutMs: parseInt(helpers.getEnvVar('CONNEXALL_TIMEOUT_MS'), 10) || defaultTimeoutMs,
  }
}

function isConfigured(client) {
  return Boolean(client && client.connexallUrl)
}

function buildPayload({ displayName, type, subtype, sessionId, status, body }) {
  const payload = { displayName, type, subtype, status, body }
  if (sessionId !== undefined && sessionId !== null) payload.sessionId = sessionId
  return payload
}

function alertSubtype(eventType) {
  if (eventType === 'DURATION_ALERT') return 'Duration Alert'
  if (eventType === 'STILLNESS_ALERT') return 'Stillness Alert'
  return null
}

function vitalSubtype(notificationType) {
  switch (notificationType) {
    case 'DEVICE_DISCONNECTED':
    case 'DEVICE_RECONNECTED':
      return 'Device Disconnected'
    case 'DOOR_DISCONNECTED':
    case 'DOOR_RECONNECTED':
      return 'Door Sensor Disconnected'
    case 'DOOR_LOW_BATTERY':
      return 'Door Low Battery'
    case 'DOOR_INACTIVITY':
      return 'Door Inactivity'
    default:
      return null
  }
}

function isRetryableError(error) {
  const status = error && error.response && error.response.status
  return !status || status === 408 || status === 429 || status >= 500
}

function sleep(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function sendOnce(payload, config) {
  const headers = { 'Content-Type': 'application/json' }
  const response = await axios.post(config.url, payload, {
    headers,
    timeout: config.timeoutMs,
    validateStatus: status => status >= 200 && status < 300,
  })
  return { status: response.status }
}

async function sendPayload(payload, options = {}) {
  const config = { ...getConfig(), ...options }
  if (!config.url) return { skipped: true, reason: 'Connexall is not configured' }

  const retryDelaysMs = options.retryDelaysMs || defaultRetryDelaysMs
  let lastError
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      const result = await sendOnce(payload, config)
      helpers.log(`Connexall event delivered: ${payload.type}/${payload.subtype}/${payload.status}`)
      return { ...result, attempts: attempt + 1 }
    } catch (error) {
      lastError = error
      const retryable = isRetryableError(error)
      const nextDelay = retryDelaysMs[attempt]
      helpers.logError(`Connexall delivery failed (attempt ${attempt + 1}/${retryDelaysMs.length + 1}, retryable=${retryable}): ${error.message}`)
      if (!retryable || nextDelay === undefined) break
      await sleep(nextDelay)
    }
  }
  throw new Error(`Connexall delivery exhausted after ${retryDelaysMs.length + 1} attempts: ${lastError.message}`)
}

function sendAlert({ client, device, session, eventType, status = 'Start' }) {
  if (!isConfigured(client)) return null
  const subtype = alertSubtype(eventType)
  if (!subtype || !device || !session) return null
  return {
    describe: `Connexall ${status} ${subtype} for session ${session.sessionId}`,
    run: () =>
      sendPayload(
        buildPayload({
          displayName: device.displayName,
          type: 'Alert',
          subtype,
          sessionId: session.sessionId,
          status,
          body: status === 'Resolved' ? `Alert resolved for ${device.displayName}.` : `Alert activated for ${device.displayName}.`,
        }),
        { url: client.connexallUrl },
      ),
  }
}

function sendVital({ client, device, notificationType, status }) {
  if (!isConfigured(client)) return null
  const subtype = vitalSubtype(notificationType)
  if (!subtype || !device) return null
  return {
    describe: `Connexall ${status} ${subtype} for device ${device.displayName}`,
    run: () =>
      sendPayload(
        buildPayload({
          displayName: device.displayName,
          type: 'Vitals',
          subtype,
          status,
          body: `${subtype} ${status.toLowerCase()} for ${device.displayName}.`,
        }),
        { url: client.connexallUrl },
      ),
  }
}

function sendHeartbeat(client) {
  if (!isConfigured(client)) return Promise.resolve({ skipped: true, reason: 'Connexall is not configured for this client' })
  return sendPayload(
    buildPayload({
      displayName: 'BraveSensor',
      type: 'Information',
      subtype: 'Heartbeat',
      status: 'Information',
      body: 'BraveSensor heartbeat',
    }),
    { url: client.connexallUrl },
  )
}

async function sendHeartbeats(loadClients) {
  const clients = await loadClients()
  await Promise.all(
    clients
      .filter(client => isConfigured(client))
      .map(client =>
        sendHeartbeat(client).catch(error => helpers.logError(`Connexall heartbeat failed for ${client.displayName}: ${error.message}`)),
      ),
  )
}

function startHeartbeat(loadClients) {
  if (heartbeatTimer || typeof loadClients !== 'function') return
  heartbeatTimer = setInterval(() => {
    sendHeartbeats(loadClients).catch(error => helpers.logError(`Connexall heartbeat lookup failed: ${error.message}`))
  }, heartbeatIntervalMs)
  heartbeatTimer.unref()
  sendHeartbeats(loadClients).catch(error => helpers.logError(`Connexall heartbeat lookup failed: ${error.message}`))
}

function stopHeartbeat() {
  if (!heartbeatTimer) return
  clearInterval(heartbeatTimer)
  heartbeatTimer = null
}

module.exports = {
  alertSubtype,
  buildPayload,
  isConfigured,
  sendAlert,
  sendHeartbeat,
  sendHeartbeats,
  sendPayload,
  sendVital,
  startHeartbeat,
  stopHeartbeat,
  vitalSubtype,
}
