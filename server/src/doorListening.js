/*
 * doorListening.js
 *
 * A door contact can only be judged while its sensor is able to hear it. After a sensor has been
 * offline or powered off, doorLastSeenAt is still the old time until the contact reports again
 * (startup heartbeats copy the previous value), so elapsed time alone flags healthy contacts.
 *
 * This keeps, per device, how long the sensor has been heartbeating on schedule since its door contact
 * was last heard. Each heartbeat adds at most one heartbeat interval, and a gap long enough to be a
 * disconnection adds nothing. Gaps do not reset the total, so a dead contact on a sensor that keeps
 * dropping out is still reported.
 *
 * State is in memory: after a server restart, each sensor has to be heard for the required time again.
 */

// Door contacts report every 10 minutes
const REQUIRED_LISTENING_SECONDS = 30 * 60
// Firmware heartbeats at least every 11 minutes (SM_HEARTBEAT_INTERVAL), so one heartbeat vouches for no more than that
const MAX_SECONDS_PER_HEARTBEAT = 11 * 60

const devices = new Map()

// Call with the device's latest vital on every disconnection check. Returns true once the sensor has
// listened long enough, since the door contact was last heard, for the contact's silence to mean something.
function hasListenedForDoor(deviceId, latestVital, deviceDisconnectionThresholdSeconds, doorDisconnectionThresholdSeconds) {
  const requiredSeconds = Math.min(REQUIRED_LISTENING_SECONDS, Number(doorDisconnectionThresholdSeconds))
  const heartbeatAt = latestVital.createdAt.getTime()
  const state = devices.get(deviceId) || { lastHeartbeatAt: heartbeatAt, periods: [] }
  devices.set(deviceId, state)

  if (heartbeatAt > state.lastHeartbeatAt) {
    if ((heartbeatAt - state.lastHeartbeatAt) / 1000 <= Number(deviceDisconnectionThresholdSeconds)) {
      state.periods.push({ from: Math.max(state.lastHeartbeatAt, heartbeatAt - MAX_SECONDS_PER_HEARTBEAT * 1000), to: heartbeatAt })
    }
    state.lastHeartbeatAt = heartbeatAt
  }

  // Listening before the contact was last heard says nothing about its silence since
  const doorLastSeenAt = latestVital.doorLastSeenAt.getTime()
  while (state.periods.length > 0 && state.periods[0].to <= doorLastSeenAt) {
    state.periods.shift()
  }

  let listenedSeconds = 0
  let oldestNeeded = state.periods.length
  while (oldestNeeded > 0 && listenedSeconds < requiredSeconds) {
    oldestNeeded -= 1
    const { from, to } = state.periods[oldestNeeded]
    listenedSeconds += Math.max(0, to - Math.max(from, doorLastSeenAt)) / 1000
  }

  // Periods older than the ones counted here can never be needed again
  state.periods.splice(0, oldestNeeded)

  return listenedSeconds >= requiredSeconds
}

function reset() {
  devices.clear()
}

module.exports = {
  hasListenedForDoor,
  reset,
}
