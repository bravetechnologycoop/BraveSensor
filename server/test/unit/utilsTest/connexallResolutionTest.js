/* eslint-disable no-underscore-dangle */
const { expect } = require('chai')
const sinon = require('sinon')
const rewire = require('rewire')
const axios = require('axios')
const { describe, it, afterEach } = require('mocha')

const sensorEvents = rewire('../../../src/sensorEvents')
const db = require('../../../src/db/db')
const { EVENT_TYPE } = require('../../../src/enums')

describe('Connexall alert resolution delivery', () => {
  afterEach(() => sinon.restore())

  it('resolves both subtypes once despite duplicate channel events and a later door event', async () => {
    sinon
      .stub(db, 'getEventsForSession')
      .resolves([{ eventType: EVENT_TYPE.DURATION_ALERT }, { eventType: EVENT_TYPE.STILLNESS_ALERT }, { eventType: EVENT_TYPE.DOOR_OPENED }])
    sinon.stub(db, 'getTeamsEventsForSession').resolves([{ eventType: EVENT_TYPE.DURATION_ALERT }, { eventType: EVENT_TYPE.STILLNESS_ALERT }])
    const post = sinon.stub(axios, 'post').resolves({ status: 200 })
    const send = sensorEvents.__get__('sendConnexallResolution')(
      { connexallEnabled: true, connexallUrl: 'http://connexall.test/events' },
      { displayName: 'Test Sensor' },
      { sessionId: 'test-session' },
    )

    await send.run()

    expect(post.callCount).to.equal(2)
    expect(post.getCalls().map(call => call.args[1].subtype)).to.have.members(['Duration Alert', 'Stillness Alert'])
    for (const call of post.getCalls()) {
      expect(call.args[0]).to.equal('http://connexall.test/events')
      expect(call.args[1]).to.include({ status: 'Resolved', sessionId: 'test-session', displayName: 'Test Sensor' })
    }
  })

  it('does not send a resolution when session history contains no alerts', async () => {
    sinon.stub(db, 'getEventsForSession').resolves([{ eventType: EVENT_TYPE.DOOR_OPENED }])
    sinon.stub(db, 'getTeamsEventsForSession').resolves([])
    const post = sinon.stub(axios, 'post').resolves({ status: 200 })
    await sensorEvents
      .__get__('sendConnexallResolution')(
        { connexallEnabled: true, connexallUrl: 'http://connexall.test/events' },
        { displayName: 'Test Sensor' },
        { sessionId: 'test-session' },
      )
      .run()
    expect(post.called).to.equal(false)
  })
  for (const [eventType, subtype] of [
    [EVENT_TYPE.DURATION_ALERT, 'Duration Alert'],
    [EVENT_TYPE.STILLNESS_ALERT, 'Stillness Alert'],
  ]) {
    it(`posts ${subtype} resolution to the configured client URL`, async () => {
      sinon.stub(db, 'getEventsForSession').resolves([{ eventType, eventSentAt: new Date() }])
      sinon.stub(db, 'getTeamsEventsForSession').resolves([])
      const post = sinon.stub(axios, 'post').resolves({ status: 200 })
      const send = sensorEvents.__get__('sendConnexallResolution')(
        // eslint-disable-line no-underscore-dangle
        { connexallEnabled: true, connexallUrl: 'http://connexall.test/events' },
        { displayName: 'Test Sensor' },
        { sessionId: 'test-session' },
      )

      await send.run()

      expect(post.calledOnce).to.equal(true)
      expect(post.firstCall.args[0]).to.equal('http://connexall.test/events')
      expect(post.firstCall.args[1]).to.deep.equal({
        displayName: 'Test Sensor',
        type: 'Alert',
        subtype,
        status: 'Resolved',
        body: 'Alert resolved for Test Sensor.',
        sessionId: 'test-session',
      })
    })
  }
})
