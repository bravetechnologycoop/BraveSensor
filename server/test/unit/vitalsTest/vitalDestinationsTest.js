// Third-party dependencies
const { expect, use } = require('chai')
const { afterEach, beforeEach, describe, it } = require('mocha')
const sinon = require('sinon')
const sinonChai = require('sinon-chai')
const rewire = require('rewire')

// In-house dependencies
const helpers = require('../../../src/utils/helpers')
const twilioHelpers = require('../../../src/utils/twilioHelpers')
const teamsHelpers = require('../../../src/utils/teamsHelpers')
const db = require('../../../src/db/db')
const { NOTIFICATION_TYPE } = require('../../../src/enums/index')

const vitals = rewire('../../../src/vitals')

use(sinonChai)

const sandbox = sinon.createSandbox()

/* eslint-disable no-underscore-dangle */

const HOUR = 60 * 60 * 1000
const NOW = new Date(Date.UTC(2026, 0, 1, 18))

const device = { deviceId: 'device-1', displayName: 'Washroom', isSendingVitals: true }
const phones = { vitalsPhoneNumbers: ['+11234567890'], responderPhoneNumbers: [] }
const noPhones = { vitalsPhoneNumbers: [], responderPhoneNumbers: [] }
const teams = { teamsId: 'team-1', teamsVitalChannelId: 'vital-channel' }

function makeClient(...parts) {
  return Object.assign({ clientId: 'client-1', displayName: 'Client', language: 'en', devicesSendingVitals: true }, ...parts)
}

describe('vitals.js unit tests: where vital notices are sent', () => {
  beforeEach(() => {
    sandbox.stub(db, 'createNotification').resolves()
    sandbox.stub(db, 'getLatestConnectionNotification').resolves({ notificationType: NOTIFICATION_TYPE.DEVICE_DISCONNECTED })
    sandbox.stub(db, 'getLatestNotificationOfType').resolves(null)
    sandbox.stub(helpers, 'isWithinTimeWindow').returns(true)
    sandbox.stub(twilioHelpers, 'sendMessageToPhoneNumbers').resolves({ successfulResponses: [], failedNumbers: [] })
    sandbox.stub(teamsHelpers, 'sendNewTeamsCard').resolves({ messageId: 'message-1' })
  })

  afterEach(() => {
    sandbox.restore()
  })

  // A sensor that has not been heard for an hour
  async function disconnection(client) {
    const latestVital = { createdAt: new Date(NOW - HOUR), doorLastSeenAt: new Date(NOW - HOUR) }
    const sends = await vitals.__get__('handleDeviceDisconnectionVitals')(device, client, NOW, latestVital, undefined, {})
    await Promise.all(sends.map(send => send.run()))
  }

  // The same sensor coming back, with a low door battery
  async function reconnection(client) {
    const previousVital = { doorTampered: false }
    const sends = await vitals.__get__('handleVitalNotifications')(NOW, true, false, 0, previousVital, client, device, NOW, {})
    await Promise.all(sends.map(send => send.run()))
  }

  function recordedTypes() {
    return db.createNotification.getCalls().map(call => call.args[1])
  }

  function teamsChannels() {
    return teamsHelpers.sendNewTeamsCard.getCalls().map(call => call.args[1])
  }

  describe('for a client with a Teams vital channel and no phone numbers', () => {
    it('should record a disconnection once and post it to Teams without texting', async () => {
      await disconnection(makeClient(noPhones, teams))

      expect(recordedTypes()).to.deep.equal([NOTIFICATION_TYPE.DEVICE_DISCONNECTED])
      expect(teamsChannels()).to.deep.equal(['vital-channel'])
      expect(twilioHelpers.sendMessageToPhoneNumbers).not.to.be.called
    })

    it('should record the reconnection and low battery once each and post both to Teams without texting', async () => {
      await reconnection(makeClient(noPhones, teams))

      expect(recordedTypes()).to.deep.equal([NOTIFICATION_TYPE.DEVICE_RECONNECTED, NOTIFICATION_TYPE.DOOR_LOW_BATTERY])
      expect(teamsChannels()).to.deep.equal(['vital-channel', 'vital-channel'])
      expect(twilioHelpers.sendMessageToPhoneNumbers).not.to.be.called
    })
  })

  describe('for a client with nowhere to send', () => {
    for (const [name, teamsSettings] of [
      ['no phone numbers and no Teams', {}],
      ['no phone numbers and a team without a vital channel', { teamsId: 'team-1' }],
    ]) {
      it(`should record and send nothing with ${name}`, async () => {
        await disconnection(makeClient(noPhones, teamsSettings))
        await reconnection(makeClient(noPhones, teamsSettings))

        expect(db.createNotification).not.to.be.called
        expect(teamsHelpers.sendNewTeamsCard).not.to.be.called
        expect(twilioHelpers.sendMessageToPhoneNumbers).not.to.be.called
      })
    }
  })

  describe('for a client with phone numbers', () => {
    it('should text and post to Teams, recording the notice once', async () => {
      await disconnection(makeClient(phones, teams))

      expect(recordedTypes()).to.deep.equal([NOTIFICATION_TYPE.DEVICE_DISCONNECTED])
      expect(twilioHelpers.sendMessageToPhoneNumbers).to.be.calledOnce
      expect(teamsChannels()).to.deep.equal(['vital-channel'])
    })

    it('should only text when Teams is not configured', async () => {
      await disconnection(makeClient(phones))

      expect(twilioHelpers.sendMessageToPhoneNumbers).to.be.calledOnce
      expect(teamsHelpers.sendNewTeamsCard).not.to.be.called
    })
  })
})
