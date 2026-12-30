/* eslint-disable no-underscore-dangle */
const { expect } = require('chai')
const sinon = require('sinon')
const rewire = require('rewire')
const axios = require('axios')
const { describe, it, beforeEach, afterEach } = require('mocha')

const Vital = require('../../../src/models/Vital')
const db = require('../../../src/db/db')
const helpers = require('../../../src/utils/helpers')

describe('Connexall door inactivity recovery', () => {
  let vitals
  let post
  let sms
  let teams

  beforeEach(() => {
    vitals = rewire('../../../src/vitals')
    vitals.__set__('consecutiveOpenDoorHeartbeatThreshold', 3)
    vitals.__set__('consecutiveOpenDoorFollowUp', 10)
    sms = sinon.stub().resolves()
    teams = sinon.stub().resolves()
    vitals.__set__('sendTwilioVital', sms)
    vitals.__set__('sendTeamsVital', teams)
    sinon.stub(db, 'getLatestConnectionNotification').resolves(null)
    sinon.stub(db, 'createNotification').resolves()
    sinon.stub(helpers, 'isWithinTimeWindow').returns(true)
    post = sinon.stub(axios, 'post').resolves({ status: 200 })
  })

  afterEach(() => sinon.restore())

  const recoveryCases = [
    ['Door Inactivity', false, 3, null],
    ['Door Low Battery', true, 0, null],
    ['Device Disconnected', false, 0, 'DEVICE_DISCONNECTED'],
    ['Door Sensor Disconnected', false, 0, 'DOOR_DISCONNECTED'],
  ]
  recoveryCases.forEach(([subtype, battery, count, connection]) => {
    it(`sends only Connexall ${subtype} recovery outside the window`, async () => {
      helpers.isWithinTimeWindow.returns(false)
      vitals.__set__('doorDisconnectionThreshold', 600)
      db.getLatestConnectionNotification.resolves(connection ? { notificationType: connection } : null)
      const now = new Date()
      const previous = new Vital('vital', 'device', now, 0, now, battery, false, 0, count)
      const sends = await vitals.__get__('handleVitalNotifications')(
        now,
        false,
        false,
        0,
        previous,
        {
          connexallEnabled: true,
          connexallUrl: 'http://connexall.test/events',
          vitalsPhoneNumbers: ['+15555550100'],
          teamsId: 'test',
          teamsVitalChannelId: 'test',
        },
        { deviceId: 'device', displayName: 'Test Sensor' },
        now,
        {},
      )
      expect(post.called).to.equal(false)
      for (const send of sends) await send.run()
      expect(post.callCount).to.equal(1)
      expect(post.firstCall.args[0]).to.equal('http://connexall.test/events')
      expect(post.firstCall.args[1]).to.deep.equal({
        displayName: 'Test Sensor',
        type: 'Vitals',
        subtype,
        status: 'Resolved',
        body: `${subtype} resolved for Test Sensor.`,
      })
      expect(sms.called).to.equal(false)
      expect(teams.called).to.equal(false)
      expect(db.createNotification.called).to.equal(false)
    })
  })

  it('still suppresses inactivity Start outside the window', async () => {
    helpers.isWithinTimeWindow.returns(false)
    const now = new Date()
    const sends = await vitals.__get__('handleVitalNotifications')(
      now,
      false,
      false,
      3,
      new Vital('v', 'device', now, 0, now, false, false, 0, 2),
      { connexallEnabled: true, connexallUrl: 'http://connexall.test/events' },
      { deviceId: 'device', displayName: 'Test Sensor' },
      now,
      {},
    )
    expect(sends).to.deep.equal([])
    expect(post.called).to.equal(false)
    expect(db.createNotification.called).to.equal(false)
  })
  const cases = [
    ['threshold to zero', 3, 0, 1],
    ['above threshold to below threshold', 5, 1, 1],
    ['already recovered', 0, 0, 0],
    ['still inactive', 4, 4, 0],
    ['no prior vital', null, 0, 0],
  ]
  cases.forEach(([label, previousCount, currentCount, expected]) => {
    it(label, async () => {
      const now = new Date()
      const previous = previousCount === null ? null : new Vital('vital', 'device', now, 0, now, false, false, 0, previousCount)
      const sends = await vitals.__get__('handleVitalNotifications')(
        now,
        false,
        false,
        currentCount,
        previous,
        { connexallEnabled: true, connexallUrl: 'http://connexall.test/events', teamsId: 'test', teamsVitalChannelId: 'test' },
        { deviceId: 'device', displayName: 'Test Sensor' },
        now,
        {},
      )
      expect(sends.length).to.equal(expected)
      expect(post.called).to.equal(false)
      for (const send of sends) await send.run()
      expect(post.callCount).to.equal(expected)
      expect(sms.called).to.equal(false)
      expect(teams.called).to.equal(false)
      expect(db.createNotification.called).to.equal(false)
      if (expected) {
        expect(post.firstCall.args[0]).to.equal('http://connexall.test/events')
        expect(post.firstCall.args[1]).to.deep.equal({
          displayName: 'Test Sensor',
          type: 'Vitals',
          subtype: 'Door Inactivity',
          status: 'Resolved',
          body: 'Door Inactivity resolved for Test Sensor.',
        })
      }
    })
  })
})
