// Third-party dependencies
const chai = require('chai')
const chaiHttp = require('chai-http')
const crypto = require('crypto')
const { EventEmitter } = require('events')
const sinon = require('sinon')
const sinonChai = require('sinon-chai')
const { afterEach, beforeEach, describe, it } = require('mocha')

process.env.SIGNAL_SECRET_TEST = process.env.SIGNAL_SECRET_TEST || 'test-signal-secret'

// In-house dependencies
const helpers = require('../../../src/utils/helpers')
const db = require('../../../src/db/db')
const particle = require('../../../src/particle')
const factories = require('../../factories_new')

const { server } = require('../../../index')

chai.use(chaiHttp)
chai.use(sinonChai)

const expect = chai.expect
const sandbox = sinon.createSandbox()

function ask(path, body) {
  const rawBody = JSON.stringify(body)
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const signature = crypto.createHmac('sha256', helpers.getEnvVar('SIGNAL_SECRET')).update(`${timestamp}.${rawBody}`).digest('hex')
  return chai
    .request(server)
    .post(`/api/signal/${path}`)
    .set('Content-Type', 'application/json')
    .set('X-Signal-Timestamp', timestamp)
    .set('X-Signal-Signature', signature)
    .send(rawBody)
}

// The same text the firmware's publishDebugMessage sends
function debugMessage({ value, state = 2, door = '0x00' }) {
  return {
    data: `{"state":"${state}", "door_status":"${door}", "time_in_curr_state":"100", "INS_val":"${value}", "occupancy_detection_INS":"60", "stillness_INS":"20", "occupancy_detection_timer":"30000", "initial_timer":"3000", "duration_alert_time":"1200000", "stillness_alert_time":"180000" }`,
  }
}

describe('Brave Signal devices', () => {
  beforeEach(async () => {
    await db.clearAllTables()
    this.client = await factories.clientNewDBFactory()
    await db.updateClientSignalEnabled(this.client.clientId, true)
    this.device = await factories.deviceNewDBFactory({ clientId: this.client.clientId, displayName: 'Washroom 2', particleDeviceId: 'e001' })

    // A sensor that remembers its settings, like the firmware does
    this.firmware = { Occupancy_INS_Threshold: 60, Stillness_INS_Threshold: 20, Stillness_Time: 180, Duration_Time: 1200 }
    this.failOn = undefined
    this.callFunction = sandbox.stub(particle, 'callFunction').callsFake(async (particleDeviceId, name, argument) => {
      if (name === this.failOn && argument !== 'e') throw new Error('Timed out')
      if (this.firmware[name] === undefined) return Number(argument)
      if (argument !== 'e') this.firmware[name] = Number(argument)
      return this.firmware[name]
    })
    this.stream = Object.assign(new EventEmitter(), { abort: sandbox.stub() })
    sandbox.stub(particle, 'openReadings').resolves(this.stream)
    sandbox.spy(helpers, 'logError')

    this.tune = body => ask('tuning', { clientId: this.client.clientId, deviceId: this.device.deviceId, ...body })
  })

  afterEach(async () => {
    await this.tune({ action: 'stop' })
    sandbox.restore()
    await db.clearAllTables()
  })

  it('should list devices with their status', async () => {
    const now = new Date()
    await db.createVital(this.device.deviceId, 'NONE', now, true, false, 0, 0)
    const { body } = await ask('devices', { clientId: this.client.clientId })
    expect(body.data).to.have.length(1)
    expect(body.data[0]).to.include({ id: this.device.deviceId, kind: 'sensor', name: 'Washroom 2', online: true, battery: null })
    expect(body.data[0].door).to.include({ online: true, lowBattery: true, tampered: false })
  })

  it('should show a device that has never connected as offline', async () => {
    const { body } = await ask('devices', { clientId: this.client.clientId })
    expect(body.data[0]).to.include({ online: false, lastSeenAt: null, door: null })
  })

  it('should pass on live readings, the door and the current settings', async () => {
    await this.tune({ action: 'start' })
    expect(this.callFunction).to.have.been.calledOnceWithExactly('e001', 'Toggle_Debug_Publish', '1')
    this.stream.emit('event', debugMessage({ value: '24.500000' }))
    this.stream.emit('event', debugMessage({ value: '118.250000', state: 3, door: '0x02' }))
    const { body } = await this.tune({ action: 'read', after: 0 })
    expect(body.data.readings.map(reading => reading.value)).to.deep.equal([24.5, 118.25])
    expect(body.data).to.include({ door: 'open', stage: 3 })
    expect(body.data.settings).to.deep.equal({ occupancy: 60, stillness: 20, stillnessSeconds: 180, durationSeconds: 1200 })

    const later = await this.tune({ action: 'read', after: body.data.readings[1].at })
    expect(later.body.data.readings).to.deep.equal([])

    await this.tune({ action: 'stop' })
    expect(this.stream.abort).to.have.been.calledOnce
    expect(this.callFunction).to.have.been.calledWithExactly('e001', 'Toggle_Debug_Publish', '0')
  })

  it('should save settings to the sensor and leave unchanged ones alone', async () => {
    const settings = { occupancy: 66, stillness: 61, stillnessSeconds: 120, durationSeconds: 1200 }
    const { body } = await this.tune({ action: 'save', settings })
    expect(body.data).to.deep.equal(settings)
    expect(this.firmware).to.deep.equal({ Occupancy_INS_Threshold: 66, Stillness_INS_Threshold: 61, Stillness_Time: 120, Duration_Time: 1200 })
    expect(this.callFunction).to.not.have.been.calledWith('e001', 'Duration_Time', '1200')
  })

  it('should put the old settings back when the sensor drops out partway', async () => {
    this.failOn = 'Stillness_Time'
    const response = await this.tune({ action: 'save', settings: { occupancy: 66, stillness: 61, stillnessSeconds: 120, durationSeconds: 900 } })
    expect(response).to.have.status(502)
    expect(this.firmware).to.deep.equal({ Occupancy_INS_Threshold: 60, Stillness_INS_Threshold: 20, Stillness_Time: 180, Duration_Time: 1200 })
  })

  it('should refuse bad settings, other clients and clients that do not use the app', async () => {
    expect(
      await this.tune({ action: 'save', settings: { occupancy: 0, stillness: 61, stillnessSeconds: 120, durationSeconds: 900 } }),
    ).to.have.status(400)
    const other = await factories.clientNewDBFactory({ displayName: 'Someone else' })
    await db.updateClientSignalEnabled(other.clientId, true)
    expect(await ask('tuning', { clientId: other.clientId, deviceId: this.device.deviceId, action: 'start' })).to.have.status(404)
    await db.updateClientSignalEnabled(this.client.clientId, false)
    expect(await ask('devices', { clientId: this.client.clientId })).to.have.status(404)
    expect(this.callFunction).to.not.have.been.called
  })
})
