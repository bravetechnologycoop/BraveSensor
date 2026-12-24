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
const fleetOutage = require('../../../src/fleetOutage')
const { NOTIFICATION_TYPE } = require('../../../src/enums/index')

const vitals = rewire('../../../src/vitals')

use(sinonChai)

const sandbox = sinon.createSandbox()

/* eslint-disable no-underscore-dangle */

const MINUTE = 60 * 1000

// Ten clients with four sensors each, plus one large site. Each sensor heartbeats every 11 minutes, at its own offset.
// Storage, the clock and sending are stubbed; the real disconnection check runs every minute.
function createFleet() {
  const fleet = { now: Date.UTC(2026, 0, 1), minute: 0, notifications: [], sensors: [] }
  const add = (clientId, count) => {
    for (let i = 0; i < count; i += 1) {
      const deviceId = `${clientId}-${i}`
      fleet.sensors.push({
        device: { deviceId, isSendingVitals: true, displayName: deviceId },
        client: { clientId, devicesSendingVitals: true, vitalsPhoneNumbers: ['+11234567890'], responderPhoneNumbers: [] },
        offset: fleet.sensors.length % 11,
        vital: null,
      })
    }
  }
  for (let client = 0; client < 10; client += 1) add(`client${client}`, 4)
  add('bigsite', 10)

  const latestFor = deviceId => [...fleet.notifications].reverse().find(n => n.deviceId === deviceId)

  sandbox.stub(db, 'beginTransaction').resolves({})
  sandbox.stub(db, 'commitTransaction').resolves()
  sandbox.stub(db, 'rollbackTransaction').resolves()
  sandbox.stub(db, 'getCurrentTime').callsFake(async () => new Date(fleet.now))
  sandbox.stub(db, 'getActiveVitalDevicesWithClients').callsFake(async () => fleet.sensors.map(({ device, client }) => ({ device, client })))
  sandbox.stub(db, 'getLatestVitalsForDeviceIds').callsFake(async () => fleet.sensors.filter(s => s.vital).map(s => s.vital))
  sandbox
    .stub(db, 'getLatestConnectionNotificationsForDeviceIds')
    .callsFake(async () => fleet.sensors.map(s => latestFor(s.device.deviceId)).filter(Boolean))
  sandbox.stub(db, 'createNotification').callsFake(async (deviceId, notificationType) => {
    fleet.notifications.push({ deviceId, notificationType, notificationSentAt: new Date(fleet.now), minute: fleet.minute })
  })

  // Advances the clock. A sensor for which isDown returns true is not heard; isDoorQuiet, its door contact is not heard;
  // checking false stops our server's checks.
  fleet.run = async (minutes, { isDown = () => false, isDoorQuiet = () => false, checking = true } = {}) => {
    for (let i = 0; i < minutes; i += 1) {
      fleet.minute += 1
      fleet.now += MINUTE
      for (const sensor of fleet.sensors) {
        if (!isDown(sensor) && (!sensor.vital || fleet.minute % 11 === sensor.offset)) {
          const createdAt = new Date(fleet.now)
          const doorLastSeenAt = isDoorQuiet(sensor) ? sensor.vital.doorLastSeenAt : createdAt
          sensor.vital = { deviceId: sensor.device.deviceId, createdAt, doorLastSeenAt }
        }
      }
      if (checking) {
        await vitals.checkDeviceDisconnectionVitals()
      }
    }
  }

  fleet.notified = () => [...new Set(fleet.notifications.map(n => n.deviceId))]

  return fleet
}

const everyone = () => true
const only = clientId => sensor => sensor.client.clientId === clientId

describe('vitals.js unit tests: outages on our end', () => {
  beforeEach(() => {
    // production values
    vitals.__set__('deviceDisconnectionThreshold', '1800')
    vitals.__set__('doorDisconnectionThreshold', '3600')
    vitals.__set__('disconnectionReminderThreshold', String(42 * 3600))

    sandbox.stub(helpers, 'log')
    sandbox.stub(helpers, 'logError')
    sandbox.stub(helpers, 'isWithinTimeWindow').returns(true)
    sandbox.stub(twilioHelpers, 'sendMessageToPhoneNumbers').resolves({})
    doorListening.reset()
    fleetOutage.reset()
    this.fleet = createFleet()
  })

  afterEach(() => {
    sandbox.restore()
  })

  for (const minutes of [20, 25, 29]) {
    it(`should send nothing for a ${minutes} minute outage of ours`, async () => {
      await this.fleet.run(60)
      await this.fleet.run(minutes, { isDown: everyone })
      await this.fleet.run(120)

      expect(this.fleet.notifications).to.be.empty
    })
  }

  it('should report every sensor once when our outage goes on', async () => {
    await this.fleet.run(60)
    await this.fleet.run(120, { isDown: everyone })

    expect(this.fleet.notifications).to.have.lengthOf(this.fleet.sensors.length)
    expect(this.fleet.notifications[0].minute - 60).to.be.within(30, 47)
    expect(this.fleet.notifications.every(n => n.notificationType === NOTIFICATION_TYPE.DEVICE_DISCONNECTED)).to.equal(true)
  })

  it('should send nothing when a large part of the fleet drops briefly', async () => {
    const half = sensor => sensor.offset % 2 === 0

    await this.fleet.run(60)
    await this.fleet.run(27, { isDown: half })
    await this.fleet.run(120)

    expect(this.fleet.notifications).to.be.empty
  })

  it("should report one client's site as before, however many sensors it has", async () => {
    await this.fleet.run(60)
    await this.fleet.run(50, { isDown: only('bigsite') })

    expect(this.fleet.notified()).to.have.lengthOf(10)
    expect(this.fleet.notifications[0].minute - 60).to.be.within(20, 32)
  })

  it('should still report a site that stays down after our outage ends', async () => {
    await this.fleet.run(60)
    await this.fleet.run(25, { isDown: everyone })
    await this.fleet.run(60, { isDown: only('client3') })

    expect(this.fleet.notified()).to.have.members(['client3-0', 'client3-1', 'client3-2', 'client3-3'])
    expect(this.fleet.notifications[0].minute - 60).to.be.within(30, 55)
  })

  it('should report a site that fails after we have recovered at the usual time', async () => {
    await this.fleet.run(60)
    await this.fleet.run(25, { isDown: everyone })
    await this.fleet.run(30)
    await this.fleet.run(45, { isDown: only('client5') })

    expect(this.fleet.notified()).to.have.lengthOf(4)
    expect(this.fleet.notifications[0].minute - 115).to.be.within(20, 32)
  })

  it('should send nothing when we fail again just after recovering', async () => {
    await this.fleet.run(60)
    await this.fleet.run(25, { isDown: everyone })
    await this.fleet.run(8)
    await this.fleet.run(25, { isDown: everyone })
    await this.fleet.run(120)

    expect(this.fleet.notifications).to.be.empty
  })

  it('should send nothing when our server was down and has just restarted', async () => {
    await this.fleet.run(60)
    fleetOutage.reset()
    await this.fleet.run(50, { isDown: everyone, checking: false })
    await this.fleet.run(120)

    expect(this.fleet.notifications).to.be.empty
  })

  it('should report a sensor that was already down when our server starts, after the check-in period', async () => {
    await this.fleet.run(60, { checking: false })
    await this.fleet.run(60, { isDown: only('client1'), checking: false })
    await this.fleet.run(30, { isDown: only('client1') })

    expect(this.fleet.notified()).to.have.lengthOf(4)
    expect(this.fleet.notifications[0].minute - 120).to.be.within(15, 17)
  })

  it('should send nothing when our checks were interrupted and have just resumed', async () => {
    await this.fleet.run(60)
    await this.fleet.run(50, { isDown: everyone, checking: false })
    await this.fleet.run(120)

    expect(this.fleet.notifications).to.be.empty
  })

  it('should not judge a door contact while the sensor is silent in an outage of ours', async () => {
    const isDoorQuiet = sensor => sensor.device.deviceId === 'client0-0'

    await this.fleet.run(60)
    await this.fleet.run(40, { isDoorQuiet })
    await this.fleet.run(27, { isDown: everyone, isDoorQuiet })

    expect(this.fleet.notifications).to.be.empty

    // the sensor is back and says it still has not heard the contact
    await this.fleet.run(60, { isDoorQuiet })

    expect(this.fleet.notifications.map(n => [n.deviceId, n.notificationType])).to.deep.equal([['client0-0', NOTIFICATION_TYPE.DOOR_DISCONNECTED]])
  })

  it('should send nothing for a short outage of ours on top of one that is still going on', async () => {
    const partial = sensor => sensor.offset < 3
    const partialNames = this.fleet.sensors.filter(partial).map(s => s.device.deviceId)

    await this.fleet.run(60)
    await this.fleet.run(90, { isDown: partial })
    await this.fleet.run(25, { isDown: everyone })
    await this.fleet.run(90, { isDown: partial })

    expect(this.fleet.notified()).to.have.members(partialNames)
  })

  for (const minutes of [25, 29]) {
    it(`should send nothing for a ${minutes} minute outage of ours that starts while another is still spreading`, async () => {
      const partial = sensor => sensor.offset < 2
      const partialNames = this.fleet.sensors.filter(partial).map(s => s.device.deviceId)

      await this.fleet.run(60)
      await this.fleet.run(20, { isDown: partial })
      await this.fleet.run(minutes, { isDown: everyone })
      await this.fleet.run(120, { isDown: partial })

      expect(this.fleet.notified()).to.have.members(partialNames)
    })
  }

  it('should still report a dead sensor while outages of ours keep coming', async () => {
    const dead = sensor => sensor.device.deviceId === 'client0-0'
    const wave = sensor => dead(sensor) || sensor.offset < 5

    await this.fleet.run(60)
    for (let i = 0; i < 6; i += 1) {
      await this.fleet.run(20, { isDown: wave })
      await this.fleet.run(20, { isDown: dead })
    }

    expect(this.fleet.notified()).to.deep.equal(['client0-0'])
    expect(this.fleet.notifications[0].minute - 60).to.be.within(30, 92)
  })
})
