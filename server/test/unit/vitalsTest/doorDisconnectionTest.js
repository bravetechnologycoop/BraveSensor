// Third-party dependencies
const { expect, use } = require('chai')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')
const sinonChai = require('sinon-chai')
const rewire = require('rewire')

// In-house dependencies
const helpers = require('../../../src/utils/helpers')
const twilioHelpers = require('../../../src/utils/twilioHelpers')
const db = require('../../../src/db/db')
const doorListening = require('../../../src/doorListening')
const { NOTIFICATION_TYPE } = require('../../../src/enums/index')

const vitals = rewire('../../../src/vitals')

use(sinonChai)

const sandbox = sinon.createSandbox()

/* eslint-disable no-underscore-dangle */

const MINUTE = 60 * 1000
const DOOR_NOTICES = [NOTIFICATION_TYPE.DOOR_DISCONNECTED, NOTIFICATION_TYPE.DOOR_DISCONNECTED_REMINDER]

// Runs the real heartbeat handler and the real disconnection check minute by minute, with only storage and
// sending stubbed. The door contact reports every 10 minutes and the sensor also heartbeats every 11 minutes.
function createSimulation() {
  const sim = {
    now: Date.UTC(2026, 0, 1),
    minute: 0,
    vital: null,
    notifications: [],
    contactAlive: true,
    insideWindow: true,
    poweredSince: null,
    heardByContactAt: null,
    reportedDoorSinceBoot: false,
  }

  const device = { deviceId: 'device-1', isSendingVitals: true, displayName: 'Washroom' }
  const client = { clientId: 'client-1', devicesSendingVitals: true, vitalsPhoneNumbers: ['+11234567890'], responderPhoneNumbers: [] }

  const connectionTypes = [
    NOTIFICATION_TYPE.DEVICE_DISCONNECTED,
    NOTIFICATION_TYPE.DEVICE_DISCONNECTED_REMINDER,
    NOTIFICATION_TYPE.DEVICE_RECONNECTED,
    NOTIFICATION_TYPE.DOOR_DISCONNECTED_REMINDER,
    NOTIFICATION_TYPE.DOOR_DISCONNECTED,
    NOTIFICATION_TYPE.DOOR_RECONNECTED,
  ]
  function latestConnectionNotification() {
    return [...sim.notifications].reverse().find(n => connectionTypes.includes(n.notificationType)) || null
  }

  sandbox.stub(db, 'beginTransaction').resolves({})
  sandbox.stub(db, 'commitTransaction').resolves()
  sandbox.stub(db, 'rollbackTransaction').resolves()
  sandbox.stub(db, 'getCurrentTime').callsFake(async () => new Date(sim.now))
  sandbox.stub(db, 'getActiveVitalDevicesWithClients').resolves([{ device, client }])
  sandbox.stub(db, 'getLatestVitalsForDeviceIds').callsFake(async () => (sim.vital ? [sim.vital] : []))
  sandbox.stub(db, 'getLatestVitalWithDeviceId').callsFake(async () => sim.vital)
  sandbox.stub(db, 'getLatestConnectionNotification').callsFake(async () => latestConnectionNotification())
  sandbox.stub(db, 'getLatestConnectionNotificationsForDeviceIds').callsFake(async () => {
    const latest = latestConnectionNotification()
    return latest ? [latest] : []
  })
  sandbox.stub(db, 'getLatestNotificationOfType').resolves(null)
  sandbox.stub(db, 'createNotification').callsFake(async (deviceId, notificationType) => {
    sim.notifications.push({ deviceId, notificationType, notificationSentAt: new Date(sim.now), minute: sim.minute })
  })
  sandbox.stub(db, 'createVital').callsFake(async (deviceId, resetReason, doorLastSeenAt, doorLowBattery, doorTampered) => {
    sim.vital = { deviceId, createdAt: new Date(sim.now), doorLastSeenAt, doorLowBattery, doorTampered }
  })
  sandbox.stub(helpers, 'isWithinTimeWindow').callsFake(() => sim.insideWindow)

  async function heartbeat() {
    const startup = !sim.reportedDoorSinceBoot
    await vitals.__get__('processHeartbeat')(
      {
        resetReason: startup ? 'POWER_DOWN' : 'NONE',
        doorLastMessage: startup ? -1 : sim.now - sim.heardByContactAt,
        doorLowBattery: startup ? -1 : false,
        doorTampered: startup ? -1 : false,
        doorMissedCount: 0,
        consecutiveOpenDoorHeartbeatCount: 0,
      },
      client,
      device,
    )
  }

  // Advances the clock. While the sensor is off it sends nothing.
  sim.run = async (minutes, { on = true } = {}) => {
    for (let i = 0; i < minutes; i += 1) {
      sim.minute += 1
      sim.now += MINUTE
      if (!on) {
        sim.poweredSince = null
        sim.reportedDoorSinceBoot = false
      } else {
        const booted = sim.poweredSince === null
        if (booted) {
          sim.poweredSince = sim.minute
        }
        const contactReports = sim.contactAlive && sim.minute % 10 === 0
        if (contactReports) {
          sim.heardByContactAt = sim.now
          sim.reportedDoorSinceBoot = true
        }
        if (booted || contactReports || (sim.minute - sim.poweredSince) % 11 === 0) {
          await heartbeat()
        }
      }
      await vitals.checkDeviceDisconnectionVitals()
    }
  }

  sim.types = () => sim.notifications.map(n => n.notificationType)
  sim.doorNotices = () => sim.notifications.filter(n => DOOR_NOTICES.includes(n.notificationType))

  return sim
}

describe('vitals.js unit tests: door contact disconnection', () => {
  beforeEach(() => {
    // production values
    vitals.__set__('deviceDisconnectionThreshold', '1800')
    vitals.__set__('doorDisconnectionThreshold', '3600')
    vitals.__set__('disconnectionReminderThreshold', String(42 * 3600))

    sandbox.stub(helpers, 'log')
    sandbox.stub(helpers, 'logError')
    sandbox.stub(twilioHelpers, 'sendMessageToPhoneNumbers').resolves({})
    doorListening.reset()
    this.sim = createSimulation()
  })

  afterEach(() => {
    sandbox.restore()
  })

  it('should say nothing about a working door contact after the sensor was off for hours', async () => {
    await this.sim.run(120)
    await this.sim.run(180, { on: false })
    await this.sim.run(120)

    expect(this.sim.doorNotices()).to.be.empty
    expect(this.sim.types()).to.deep.equal([NOTIFICATION_TYPE.DEVICE_DISCONNECTED, NOTIFICATION_TYPE.DEVICE_RECONNECTED])
  })

  it('should say nothing about a working door contact after a short power cut', async () => {
    await this.sim.run(125)
    await this.sim.run(29, { on: false })
    await this.sim.run(120)

    expect(this.sim.doorNotices()).to.be.empty
  })

  it('should still send the reconnection once the window opens after a night time outage', async () => {
    this.sim.insideWindow = false
    await this.sim.run(120)
    await this.sim.run(180, { on: false })
    await this.sim.run(120)
    this.sim.insideWindow = true
    await this.sim.run(15)

    expect(this.sim.types()).to.deep.equal([NOTIFICATION_TYPE.DEVICE_DISCONNECTED, NOTIFICATION_TYPE.DEVICE_RECONNECTED])
  })

  it('should report a dead door contact one hour after it was last heard when the sensor stays on', async () => {
    await this.sim.run(120)
    this.sim.contactAlive = false
    await this.sim.run(90)

    expect(this.sim.doorNotices()).to.have.lengthOf(1)
    expect(this.sim.doorNotices()[0].minute - 120).to.be.within(60, 62)
  })

  it('should report a contact that died while the sensor was off about half an hour after its return', async () => {
    await this.sim.run(120)
    await this.sim.run(180, { on: false })
    this.sim.contactAlive = false
    await this.sim.run(45)

    expect(this.sim.doorNotices()).to.have.lengthOf(1)
    expect(this.sim.doorNotices()[0].minute - 300).to.be.within(20, 35)
  })

  it('should report a dead contact on a sensor that never stays on for 30 minutes', async () => {
    await this.sim.run(120)
    this.sim.contactAlive = false
    for (let i = 0; i < 6; i += 1) {
      await this.sim.run(10, { on: false })
      await this.sim.run(20)
    }
    for (let i = 0; i < 4; i += 1) {
      await this.sim.run(40, { on: false })
      await this.sim.run(15)
    }

    expect(this.sim.doorNotices()).to.have.length.at.least(1)
  })

  it('should report a dead contact on a sensor that keeps rebooting', async () => {
    await this.sim.run(120)
    this.sim.contactAlive = false
    for (let i = 0; i < 20; i += 1) {
      await this.sim.run(1, { on: false })
      await this.sim.run(8)
    }

    expect(this.sim.doorNotices()).to.have.lengthOf(1)
  })

  it('should report a newly installed sensor whose contact never reports', async () => {
    this.sim.contactAlive = false
    await this.sim.run(90)

    expect(this.sim.doorNotices()).to.have.lengthOf(1)
    expect(this.sim.doorNotices()[0].minute).to.be.within(60, 65)
  })

  it('should report a dead contact on a sensor that only gets every second heartbeat through', async () => {
    await this.sim.run(120)
    this.sim.contactAlive = false
    for (let i = 0; i < 6; i += 1) {
      await this.sim.run(22, { on: false })
      await this.sim.run(1)
    }

    expect(this.sim.doorNotices()).to.have.lengthOf(1)
    expect(this.sim.types()).to.not.include(NOTIFICATION_TYPE.DEVICE_DISCONNECTED)
  })

  it('should hold a door reminder for a contact that is fine after an outage', async () => {
    await this.sim.run(120)
    this.sim.notifications.push({
      notificationType: NOTIFICATION_TYPE.DOOR_DISCONNECTED,
      notificationSentAt: new Date(this.sim.now - 72 * 60 * MINUTE),
    })
    await this.sim.run(180, { on: false })
    await this.sim.run(60)

    expect(this.sim.types()).to.not.include(NOTIFICATION_TYPE.DOOR_DISCONNECTED_REMINDER)
  })

  it('should keep reminding about a dead contact', async () => {
    await this.sim.run(120)
    this.sim.contactAlive = false
    await this.sim.run(90 + 43 * 60)

    expect(this.sim.types()).to.deep.equal([NOTIFICATION_TYPE.DOOR_DISCONNECTED, NOTIFICATION_TYPE.DOOR_DISCONNECTED_REMINDER])
  })

  it('should report a dead contact again about half an hour after a server restart', async () => {
    this.sim.contactAlive = false
    await this.sim.run(55)
    doorListening.reset()
    await this.sim.run(40)

    expect(this.sim.doorNotices()).to.have.lengthOf(1)
    expect(this.sim.doorNotices()[0].minute - 55).to.be.within(30, 35)
  })
})
