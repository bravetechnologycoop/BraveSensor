/*
 * fleetOutage.js
 *
 * Decides whether a sensor's silence is ours (or our providers') rather than the client's. A single site
 * going quiet is the client's; a large part of the fleet, across many clients, going quiet at once is not.
 *
 * A sensor whose silence overlaps such a fleet-wide silence is not reported until it has itself been silent
 * for 45 minutes. An outage of ours that ends within 30 minutes therefore sends nothing: sensors heartbeat at
 * least every 11 minutes, so each is heard again before then. A sensor not heard between two such outages
 * gets the 45 minutes again from the second one, and while the fleet is coming back, sensors still checking in
 * are given longer. No sensor is ever held past 90 minutes of silence.
 *
 * State is in memory. After a server restart, or an interruption of the checks themselves, silent sensors are
 * not judged until they have had a check-in period.
 */
const helpers = require('./utils/helpers')

// A sensor heartbeats at least every 11 minutes, so this long without one means it missed one
const SILENT_AFTER_SECONDS = 13 * 60
// Time for every working sensor to be heard from again after we recover
const CHECK_IN_SECONDS = 15 * 60
// 30 minutes of outage plus a check-in period
const REPORT_AFTER_SECONDS = 45 * 60
const LONGEST_HOLD_SECONDS = 2 * REPORT_AFTER_SECONDS
// Sensors not heard for longer than this were not working before the outage and are left out of the share
const WORKING_WITHIN_SECONDS = 24 * 60 * 60
const OUTAGE_STARTS_AT_SHARE = 0.1
const OUTAGE_ENDS_AT_SHARE = 0.05
// Several clients must be affected, so that one client's building can never count as our outage
const MINIMUM_CLIENTS = 5
// The fleet is coming back once the number of silent sensors falls this far below its recent peak
const COMING_BACK_AT_SHARE_OF_PEAK = 0.8

// Start of the current uninterrupted run of checks, and the latest check in it
let checkingSince = null
let lastCheckAt = null
let isFleetSilent = false
// The latest check at which the fleet was silent
let fleetSilentAt = null
// Roughly when the latest large group of sensors went silent
let waveStartedAt = null
// The fewest sensors silent since then, from which the next large group is measured
let fewestSilent = Infinity
// How many sensors were silent at the fleet-silent checks of the last check-in period
let recentSilentCounts = []
let isComingBack = false

// Call once per disconnection check with every active sensor: [{ clientId, lastHeartbeatAt }]
function update(sensors, currentTime) {
  const now = currentTime.getTime()
  if (lastCheckAt === null || now - lastCheckAt > SILENT_AFTER_SECONDS * 1000) checkingSince = now
  lastCheckAt = now

  const age = sensor => (now - sensor.lastHeartbeatAt.getTime()) / 1000
  const working = sensors.filter(sensor => age(sensor) <= WORKING_WITHIN_SECONDS)
  const silent = working.filter(sensor => age(sensor) > SILENT_AFTER_SECONDS)
  const share = working.length > 0 ? silent.length / working.length : 0
  const isStarting = share >= OUTAGE_STARTS_AT_SHARE && new Set(silent.map(sensor => sensor.clientId)).size >= MINIMUM_CLIENTS
  const wasFleetSilent = isFleetSilent
  isFleetSilent = isStarting || (isFleetSilent && share >= OUTAGE_ENDS_AT_SHARE)
  if (isFleetSilent !== wasFleetSilent) {
    helpers.log(`Fleet-wide silence ${isFleetSilent ? 'started' : 'ended'}: ${silent.length} of ${working.length} sensors silent.`)
  }

  fewestSilent = Math.min(fewestSilent, silent.length)
  recentSilentCounts = recentSilentCounts.filter(entry => now - entry.at <= CHECK_IN_SECONDS * 1000)
  if (isFleetSilent) {
    fleetSilentAt = now
    recentSilentCounts.push({ at: now, count: silent.length })

    if (silent.length - fewestSilent >= OUTAGE_STARTS_AT_SHARE * working.length) {
      waveStartedAt = now - SILENT_AFTER_SECONDS * 1000
      fewestSilent = silent.length
    }
  }
  const recentPeak = Math.max(0, ...recentSilentCounts.map(entry => entry.count))
  isComingBack = silent.length <= recentPeak * COMING_BACK_AT_SHARE_OF_PEAK
}

// Whether to hold the disconnection notices, device or door, of a sensor last heard at lastHeartbeatAt
function shouldHoldNotice(lastHeartbeatAt, currentTime) {
  const now = currentTime.getTime()
  const heardAt = lastHeartbeatAt.getTime()
  const silentSeconds = (now - heardAt) / 1000

  // a sensor we are hearing from is judged as usual
  if (silentSeconds <= SILENT_AFTER_SECONDS) return false

  // our server has only just started checking: sensors have not had a chance to check in
  if (checkingSince === null || now - checkingSince < CHECK_IN_SECONDS * 1000) return true

  // this silence did not overlap one of the fleet's
  if (fleetSilentAt === null || heardAt >= fleetSilentAt) return false

  if (silentSeconds > LONGEST_HOLD_SECONDS) return false

  // timed from the sensor's own last heartbeat, or from a later large group going silent
  const heldSince = waveStartedAt === null ? heardAt : Math.max(heardAt, waveStartedAt)

  return isComingBack || now - heldSince <= REPORT_AFTER_SECONDS * 1000
}

function reset() {
  checkingSince = null
  lastCheckAt = null
  isFleetSilent = false
  fleetSilentAt = null
  waveStartedAt = null
  fewestSilent = Infinity
  recentSilentCounts = []
  isComingBack = false
}

module.exports = {
  update,
  shouldHoldNotice,
  reset,
}
