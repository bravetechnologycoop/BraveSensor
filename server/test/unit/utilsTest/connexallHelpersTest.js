const axios = require('axios')
const chai = require('chai')
const { expect } = require('chai')
const sinon = require('sinon')
const sinonChai = require('sinon-chai')
const { describe, it, afterEach } = require('mocha')

const connexallHelpers = require('../../../src/utils/connexallHelpers')

chai.use(sinonChai)

describe('connexallHelpers.js unit tests', () => {
  afterEach(() => {
    sinon.restore()
  })

  it('builds alert payloads with a session ID and omits session IDs for vitals', () => {
    expect(
      connexallHelpers.buildPayload({
        displayName: 'Sensor 1',
        type: 'Alert',
        subtype: 'Duration Alert',
        sessionId: 'session-1',
        status: 'Start',
        body: 'Alert activated.',
      }),
    ).to.deep.equal({
      displayName: 'Sensor 1',
      type: 'Alert',
      subtype: 'Duration Alert',
      sessionId: 'session-1',
      status: 'Start',
      body: 'Alert activated.',
    })

    expect(
      connexallHelpers.buildPayload({
        displayName: 'Sensor 1',
        type: 'Vitals',
        subtype: 'Door Low Battery',
        status: 'Resolved',
        body: 'Door Low Battery resolved.',
      }),
    ).not.to.have.property('sessionId')
  })

  it('maps only approved alert and vital types', () => {
    expect(connexallHelpers.alertSubtype('DURATION_ALERT')).to.equal('Duration Alert')
    expect(connexallHelpers.alertSubtype('STILLNESS_ALERT')).to.equal('Stillness Alert')
    expect(connexallHelpers.alertSubtype('ALERT_REMINDER')).to.equal(null)
    expect(connexallHelpers.vitalSubtype('DEVICE_DISCONNECTED')).to.equal('Device Disconnected')
    expect(connexallHelpers.vitalSubtype('DOOR_RECONNECTED')).to.equal('Door Sensor Disconnected')
    expect(connexallHelpers.vitalSubtype('DOOR_INACTIVITY')).to.equal('Door Inactivity')
    expect(connexallHelpers.vitalSubtype('DOOR_TAMPERED')).to.equal(null)
  })

  it('sends an unauthenticated heartbeat payload', async () => {
    const post = sinon.stub(axios, 'post').resolves({ status: 200 })

    const result = await connexallHelpers.sendHeartbeat({ connexallUrl: 'http://connexall.test/events' })

    expect(result).to.include({ status: 200, attempts: 1 })
    expect(post).to.have.been.calledOnce
    expect(post.firstCall.args[0]).to.equal('http://connexall.test/events')
    expect(post.firstCall.args[1]).to.deep.equal({
      displayName: 'BraveSensor',
      type: 'Information',
      subtype: 'Heartbeat',
      status: 'Information',
      body: 'BraveSensor heartbeat',
    })
    expect(post.firstCall.args[2].headers).to.deep.equal({ 'Content-Type': 'application/json' })
  })

  it('retries retryable failures up to the configured limit', async () => {
    const post = sinon.stub(axios, 'post')
    post.onFirstCall().rejects({ response: { status: 503 }, message: 'unavailable' })
    post.onSecondCall().resolves({ status: 200 })

    const result = await connexallHelpers.sendPayload(
      { displayName: 'BraveSensor', type: 'Information', subtype: 'Heartbeat', status: 'Information', body: 'test' },
      { url: 'http://connexall.test/events', retryDelaysMs: [0] },
    )

    expect(result).to.include({ status: 200, attempts: 2 })
    expect(post).to.have.been.calledTwice
  })
})
