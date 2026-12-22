/*
 * signalDevices.js
 *
 * Lets Brave Signal, the customer alert app, show a client's sensors and calibrate them.
 * Handles /api/signal/devices and /api/signal/tuning
 */

// In-house dependencies
const helpers = require('./utils/helpers')
const db = require('./db/db')
const particle = require('./particle')

const unknownDoorStatus = 0x99
const doorOpenBit = 0x02
const maxReadings = 400
// The firmware stops publishing readings by itself after 30 minutes
const liveTimeoutMs = 30 * 60 * 1000

// How each setting is written to the firmware
const firmwareFunctions = {
  occupancy: 'Occupancy_INS_Threshold',
  stillness: 'Stillness_INS_Threshold',
  stillnessSeconds: 'Stillness_Time',
  durationSeconds: 'Duration_Time',
}

// Sensors being calibrated, by device ID
const liveSensors = new Map()

class SignalDeviceError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function isRecent(timestamp, thresholdSeconds) {
  return Boolean(timestamp) && (Date.now() - new Date(timestamp).getTime()) / 1000 <= Number(thresholdSeconds)
}

function formatDevice({ deviceId, displayName, latestVital }) {
  return {
    id: deviceId,
    kind: 'sensor',
    name: displayName,
    online: latestVital !== null && isRecent(latestVital.createdAt, helpers.getEnvVar('DEVICE_DISCONNECTION_THRESHOLD_SECONDS')),
    lastSeenAt: latestVital && latestVital.createdAt,
    battery: null,
    door: latestVital && {
      online: isRecent(latestVital.doorLastSeenAt, helpers.getEnvVar('DOOR_DISCONNECTION_THRESHOLD_SECONDS')),
      lastSeenAt: latestVital.doorLastSeenAt,
      lowBattery: latestVital.doorLowBattery,
      tampered: latestVital.doorTampered,
    },
  }
}

function parseReading(data) {
  const message = JSON.parse(data)
  const doorStatus = parseInt(message.door_status, 16)
  let door = 'closed'
  if (doorStatus === unknownDoorStatus) door = 'unknown'
  // eslint-disable-next-line no-bitwise
  else if (doorStatus & doorOpenBit) door = 'open'

  return {
    value: Number(message.INS_val),
    door,
    stage: Number(message.state),
    settings: {
      occupancy: Number(message.occupancy_detection_INS),
      stillness: Number(message.stillness_INS),
      stillnessSeconds: Number(message.stillness_alert_time) / 1000,
      durationSeconds: Number(message.duration_alert_time) / 1000,
    },
  }
}

async function stopLive(device) {
  const live = liveSensors.get(device.deviceId)
  if (!live) return
  liveSensors.delete(device.deviceId)
  clearTimeout(live.timer)
  live.stream.abort()
  await particle.callFunction(device.particleDeviceId, 'Toggle_Debug_Publish', '0')
}

async function startLive(device) {
  const existing = liveSensors.get(device.deviceId)
  if (existing) return existing

  const stream = await particle.openReadings(device.particleDeviceId)
  const live = { stream, readings: [], door: 'unknown', stage: 0, settings: null }
  stream.on('event', event => {
    try {
      const { value, ...rest } = parseReading(event.data)
      Object.assign(live, rest)
      live.readings.push({ at: Date.now(), value })
      if (live.readings.length > maxReadings) live.readings.shift()
    } catch (error) {
      helpers.logError(`Unreadable debug message from device ${device.deviceId}: ${error.message}`)
    }
  })

  try {
    const answer = await particle.callFunction(device.particleDeviceId, 'Toggle_Debug_Publish', '1')
    if (answer !== 1) throw new Error(`Toggle_Debug_Publish answered ${answer}`)
  } catch (error) {
    stream.abort()
    throw error
  }

  live.timer = setTimeout(() => {
    stopLive(device).catch(error => helpers.logError(`Stopping readings from device ${device.deviceId}: ${error.message}`))
  }, liveTimeoutMs)
  live.timer.unref()
  liveSensors.set(device.deviceId, live)
  return live
}

async function writeSetting(device, name, value) {
  const answer = await particle.callFunction(device.particleDeviceId, firmwareFunctions[name], String(value))
  if (answer !== value) throw new Error(`${firmwareFunctions[name]} answered ${answer} instead of ${value}`)
}

// Changes every setting or none, so a sensor is never left with half of a calibration
async function saveSettings(device, settings) {
  const before = {}
  const names = Object.keys(firmwareFunctions)
  if (!names.every(name => Number.isInteger(settings[name]) && settings[name] > 0)) throw new SignalDeviceError(400, 'Bad Request')

  try {
    // One at a time: the firmware handles one function call at a time
    /* eslint-disable no-await-in-loop, no-restricted-syntax */
    for (const name of names) {
      const current = await particle.callFunction(device.particleDeviceId, firmwareFunctions[name], 'e')
      if (current !== settings[name]) {
        before[name] = current
        await writeSetting(device, name, settings[name])
      }
    }
  } catch (error) {
    for (const [name, value] of Object.entries(before)) {
      await writeSetting(device, name, value).catch(undoError =>
        helpers.logError(`Device ${device.deviceId} may have mixed settings. Restoring ${name} to ${value} failed: ${undoError.message}`),
      )
    }
    /* eslint-enable no-await-in-loop, no-restricted-syntax */
    throw error
  }

  helpers.log(`Settings changed in Brave Signal for device ${device.deviceId}: ${JSON.stringify(settings)}, previously ${JSON.stringify(before)}`)
  return Object.fromEntries(names.map(name => [name, settings[name]]))
}

function respondWith(handler) {
  return async (req, res) => {
    try {
      const client = await db.getClientWithClientId(req.body.clientId)
      if (!client || !client.signalEnabled) throw new SignalDeviceError(404, 'Client not found')
      res.status(200).send({ status: 'success', data: await handler(client, req.body) })
    } catch (error) {
      if (!error.status) helpers.logError(`Error on ${req.path}: ${error.message}`)
      res.status(error.status || 502).send({ status: 'error', message: error.status ? error.message : 'Could not reach the sensor' })
    }
  }
}

const handleListDevices = respondWith(async client => (await db.getMergedDevicesWithVitals(client.clientId)).map(formatDevice))

const handleTuning = respondWith(async (client, { deviceId, action, after, settings }) => {
  const device = await db.getPortalDevice(client.clientId, deviceId)
  if (!device) throw new SignalDeviceError(404, 'Device not found')

  switch (action) {
    case 'start':
      await startLive(device)
      return null
    case 'read': {
      // Starts again if this server restarted partway through a calibration
      const live = await startLive(device)
      return { readings: live.readings.filter(reading => reading.at > after), door: live.door, stage: live.stage, settings: live.settings }
    }
    case 'stop':
      await stopLive(device)
      return null
    case 'save':
      return saveSettings(device, settings || {})
    default:
      throw new SignalDeviceError(400, 'Bad Request')
  }
})

module.exports = {
  handleListDevices,
  handleTuning,
}
