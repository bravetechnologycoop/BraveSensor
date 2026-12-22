/*
 * particle.js
 *
 * Manages Particle device API requests and firmware updates
 */

// Third-party dependencies
const ParticleApi = require('particle-api-js')

// In-house depenencies
const helpers = require('./utils/helpers')

// Particle Webhook API Key and Particle Access Token
const particleAccessToken = helpers.getEnvVar('PARTICLE_ACCESS_TOKEN')
const productId = helpers.getEnvVar('PARTICLE_PRODUCT_GROUP')

const particleApi = new ParticleApi()

async function resetMonitoring(particleDeviceId) {
  // helpers.log(`Calling resetMonitoring for particle deviceId: ${particleDeviceId}`)
  // return

  try {
    const response = await particleApi.callFunction({
      deviceId: particleDeviceId,
      name: 'Reset_Monitoring',
      argument: '1',
      product: productId,
      auth: particleAccessToken,
    })

    if (!response || !response.body || response.body.return_value !== 1) {
      throw new Error(`Error calling function for device with particleDeviceId: ${particleDeviceId}`)
    }
  } catch (error) {
    throw new Error(`resetMonitoring: ${error.message}`)
  }
}

async function resetStateToZero(particleDeviceId) {
  // helpers.log(`Calling resetStateToZero for particle deviceId: ${particleDeviceId}`)
  // return

  try {
    const response = await particleApi.callFunction({
      deviceId: particleDeviceId,
      name: 'Reset_State_To_Zero',
      argument: '1',
      product: productId,
      auth: particleAccessToken,
    })

    if (!response || !response.body || response.body.return_value !== 1) {
      throw new Error(`Error calling function for device with particleDeviceId: ${particleDeviceId}`)
    }
  } catch (error) {
    throw new Error(`resetStateToZero: ${error.message}`)
  }
}

async function stageDoorId(particleDeviceId, doorSensorId) {
  try {
    const response = await particleApi.callFunction({
      deviceId: particleDeviceId,
      name: 'Stage_Door_ID',
      argument: doorSensorId,
      product: productId,
      auth: particleAccessToken,
    })

    if (!response || !response.body || response.body.return_value < 0) {
      throw new Error(`Error staging door ID for device with particleDeviceId: ${particleDeviceId}`)
    }

    return response.body.return_value
  } catch (error) {
    throw new Error(`stageDoorId: ${error.message}`)
  }
}

// Calls a function in the sensor's firmware and returns what the firmware answered
async function callFunction(particleDeviceId, name, argument) {
  const response = await particleApi.callFunction({
    deviceId: particleDeviceId,
    name,
    argument,
    product: productId,
    auth: particleAccessToken,
  })
  return response.body.return_value
}

// Streams the readings a sensor publishes while Toggle_Debug_Publish is on
async function openReadings(particleDeviceId) {
  return particleApi.getEventStream({
    deviceId: particleDeviceId,
    name: 'Debug Message',
    product: productId,
    auth: particleAccessToken,
  })
}

module.exports = {
  callFunction,
  openReadings,
  resetMonitoring,
  resetStateToZero,
  stageDoorId,
}
