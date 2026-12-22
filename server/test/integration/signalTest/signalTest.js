// Third-party dependencies
const chai = require('chai')
const chaiHttp = require('chai-http')
const crypto = require('crypto')
const http = require('http')
const sinon = require('sinon')
const sinonChai = require('sinon-chai')
const { after, afterEach, before, beforeEach, describe, it } = require('mocha')

process.env.PARTICLE_WEBHOOK_API_KEY_TEST = process.env.PARTICLE_WEBHOOK_API_KEY_TEST || 'test-particle-webhook-key'
process.env.SIGNAL_SECRET_TEST = process.env.SIGNAL_SECRET_TEST || 'test-signal-secret'

// In-house dependencies
const helpers = require('../../../src/utils/helpers')
const db = require('../../../src/db/db')
const twilioHelpers = require('../../../src/utils/twilioHelpers')
const eventHandlers = require('../../../src/eventHandlers')
const signalOutbox = require('../../../src/signalOutbox')
const factories = require('../../factories_new')
const { SESSION_STATUS, SERVICES } = require('../../../src/enums')

const { server } = require('../../../index')

chai.use(chaiHttp)
chai.use(sinonChai)

const expect = chai.expect
const sandbox = sinon.createSandbox()
const particleDeviceId = 'e00111111111111111111111'

function sign(rawBody, secret = helpers.getEnvVar('SIGNAL_SECRET')) {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  return {
    'X-Signal-Timestamp': timestamp,
    'X-Signal-Signature': crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'),
  }
}

function respond(body, secret) {
  const rawBody = JSON.stringify({ responder: { id: 'maya', name: 'Maya' }, ...body })
  return chai.request(server).post('/api/signal/responses').set('Content-Type', 'application/json').set(sign(rawBody, secret)).send(rawBody)
}

function sensorSends(event, occupancyDuration = 5) {
  return chai
    .request(server)
    .post('/api/sensorEvent')
    .send({
      event,
      coreid: particleDeviceId,
      api_key: helpers.getEnvVar('PARTICLE_WEBHOOK_API_KEY'),
      data: JSON.stringify({ alertSentFromState: 3, numDurationAlertsSent: 0, numStillnessAlertsSent: 1, occupancyDuration }),
    })
}

describe('Brave Signal integration', () => {
  before(done => {
    this.received = []
    this.signalStatus = 200
    this.signal = http.createServer((req, res) => {
      let body = ''
      req.on('data', chunk => {
        body += chunk
      })
      req.on('end', () => {
        const expected = crypto
          .createHmac('sha256', helpers.getEnvVar('SIGNAL_SECRET'))
          .update(`${req.headers['x-signal-timestamp']}.${body}`)
          .digest('hex')
        if (this.signalStatus === 200) this.received.push({ ...JSON.parse(body), signed: expected === req.headers['x-signal-signature'] })
        res.writeHead(this.signalStatus).end()
      })
    })
    this.originalUrl = process.env.SIGNAL_URL_TEST
    this.signal.listen(0, '127.0.0.1', () => {
      process.env.SIGNAL_URL_TEST = `http://127.0.0.1:${this.signal.address().port}`
      done()
    })
  })

  after(() => {
    this.signal.close()
    process.env.SIGNAL_URL_TEST = this.originalUrl
  })

  beforeEach(async () => {
    await db.clearAllTables()
    this.received.length = 0
    this.signalStatus = 200
    // eslint-disable-next-line global-require
    const particle = require('../../../src/particle')
    this.resetMonitoring = sandbox.stub(particle, 'resetMonitoring').resolves()
    this.resetStateToZero = sandbox.stub(particle, 'resetStateToZero').resolves()
    this.sendSms = sandbox.stub(twilioHelpers, 'sendMessageToPhoneNumbers').resolves()
    sandbox.spy(helpers, 'logError')

    this.createClient = async (overrides = {}) => {
      this.client = await factories.clientNewDBFactory({
        responderPhoneNumbers: [],
        fallbackPhoneNumbers: [],
        teamsId: null,
        teamsAlertChannelId: null,
        teamsVitalChannelId: null,
        ...overrides,
      })
      await db.updateClientSignalEnabled(this.client.clientId, true)
      this.client = await db.getClientWithClientId(this.client.clientId)
      this.device = await factories.deviceNewDBFactory({ clientId: this.client.clientId, displayName: 'Washroom 2', particleDeviceId })
    }
    this.session = () => db.getLatestSessionWithDeviceId(this.device.deviceId)
  })

  afterEach(async () => {
    sandbox.restore()
    await db.clearAllTables()
  })

  describe('for a client that only uses the app', () => {
    beforeEach(async () => {
      await this.createClient()
      await sensorSends('Stillness Alert')
      this.sessionId = (await this.session()).sessionId
    })

    it('should send a signed alert and no texts', () => {
      expect(this.received).to.have.length(1)
      expect(this.received[0]).to.include({
        type: 'alert',
        kind: 'stillness',
        room: 'Washroom 2',
        occupiedMinutes: 5,
        sessionId: this.sessionId,
        clientId: this.client.clientId,
        signed: true,
      })
      expect(this.received[0].outcomes).to.deep.equal(this.client.surveyCategories)
      expect(this.sendSms).to.not.have.been.called
    })

    it('should record and pass on the door opening before anyone has responded', async () => {
      await sensorSends('Door Opened')
      expect((await this.session()).doorOpened).to.equal(true)
      expect(this.received.map(event => event.type)).to.deep.equal(['alert', 'door_opened'])
      expect(helpers.logError).to.not.have.been.called
    })

    it('should keep an alert that could not be delivered, and send it before later events', async () => {
      this.received.length = 0
      this.signalStatus = 503
      await sensorSends('Duration Alert')
      await sensorSends('Door Opened')
      expect(this.received).to.have.length(0)

      this.signalStatus = 200
      await helpers.sleep(5100)
      await signalOutbox.flush()
      expect(this.received.map(event => event.type)).to.deep.equal(['alert', 'door_opened'])
    })

    it('should mark the session as responded in the app, and accept a repeat of the same response', async () => {
      expect(await respond({ type: 'accept', sessionId: this.sessionId })).to.have.status(200)
      expect(await respond({ type: 'accept', sessionId: this.sessionId })).to.have.status(200)
      const session = await this.session()
      expect(session.sessionRespondedVia).to.equal(SERVICES.APP)
      expect(session.responseTime).to.not.equal(null)
    })

    it('should keep monitoring when the occupant is okay and still inside', async () => {
      await respond({ type: 'accept', sessionId: this.sessionId })
      expect(await respond({ type: 'outcome', sessionId: this.sessionId, outcome: 'Occupant Okay' })).to.have.status(200)
      expect(this.resetMonitoring).to.have.been.calledOnceWithExactly(particleDeviceId)
      const session = await this.session()
      expect(session.sessionStatus).to.equal(SESSION_STATUS.ACTIVE)
      expect(session.sessionRespondedVia).to.equal(null)

      await sensorSends('Stillness Alert', 9)
      expect(this.received).to.have.length(2)
      expect(this.received[1].sessionId).to.equal(this.sessionId)
    })

    it('should end the session for other outcomes', async () => {
      await respond({ type: 'accept', sessionId: this.sessionId })
      await respond({ type: 'outcome', sessionId: this.sessionId, outcome: 'Overdose Event' })
      expect(this.resetStateToZero).to.have.been.calledOnceWithExactly(particleDeviceId)
      const session = await this.session()
      expect(session.sessionStatus).to.equal(SESSION_STATUS.COMPLETED)
      expect(session.selectedSurveyCategory).to.equal('Overdose Event')
    })

    it('should ask Brave Signal to retry when the sensor cannot be reached', async () => {
      this.resetMonitoring.rejects(new Error('Sensor offline'))
      await respond({ type: 'accept', sessionId: this.sessionId })
      expect(await respond({ type: 'outcome', sessionId: this.sessionId, outcome: 'Occupant Okay' })).to.have.status(500)
      expect((await this.session()).sessionRespondedVia).to.equal(SERVICES.APP)
    })

    it('should reject unsigned responses, unknown sessions and outcomes before anyone accepts', async () => {
      expect(await respond({ type: 'accept', sessionId: this.sessionId }, 'wrong')).to.have.status(401)
      expect(await respond({ type: 'accept', sessionId: crypto.randomUUID() })).to.have.status(404)
      expect(await respond({ type: 'outcome', sessionId: this.sessionId, outcome: 'Occupant Okay' })).to.have.status(409)
    })
  })

  describe('for a client that uses the app and SMS', () => {
    beforeEach(async () => {
      await this.createClient({ responderPhoneNumbers: ['+16045550101', '+16045550102'] })
      await sensorSends('Stillness Alert')
      this.sessionId = (await this.session()).sessionId

      this.text = async message => {
        const pgClient = await db.beginTransaction()
        const session = await db.getSessionWithSessionId(this.sessionId, pgClient)
        const event = await db.getLatestRespondableTwilioEvent(this.sessionId, null, pgClient)
        const data = { service: SERVICES.TWILIO, responderPhoneNumber: '+16045550101' }
        await eventHandlers.handleEvent(this.client, this.device, session, event, message, data, pgClient)
        await db.commitTransaction(pgClient)
        await signalOutbox.flush()
      }
    })

    it('should alert both', () => {
      expect(this.received).to.have.length(1)
      expect(this.sendSms).to.have.been.calledOnce
    })

    it('should text the other responders when someone accepts in the app', async () => {
      await respond({ type: 'accept', sessionId: this.sessionId })
      expect(this.sendSms).to.have.been.calledTwice
      expect(this.sendSms.secondCall.args[2]).to.contain('Brave Signal app')
    })

    it('should close the alert in the app when the responder finishes by text', async () => {
      await this.text('ok')
      await helpers.sleep(500) // the survey is sent after the response is committed
      await sensorSends('Door Opened')
      await this.text('0')
      expect(this.received.map(event => event.type)).to.deep.equal(['alert', 'responded', 'door_opened', 'closed'])
      expect(this.received[3].outcome).to.equal('Overdose Event')
    })

    it('should tell the app when someone answers by text, and refuse a later app response', async () => {
      await this.text('ok')
      expect(this.received[1]).to.include({ type: 'responded', via: 'sms' })
      expect(await respond({ type: 'accept', sessionId: this.sessionId })).to.have.status(409)
    })
  })

  it('should send nothing to the app for a client that does not use it', async () => {
    await this.createClient({ responderPhoneNumbers: ['+16045550101'] })
    await db.updateClientSignalEnabled(this.client.clientId, false)
    await sensorSends('Stillness Alert')
    expect(this.received).to.have.length(0)
    expect(this.sendSms).to.have.been.calledOnce
  })
})
