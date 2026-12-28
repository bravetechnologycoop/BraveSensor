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
