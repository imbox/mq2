'use strict'

const RoutingKeyParser = require('rabbit-routingkey-parser')
const { kConsumeChannel, kDeliveryChannel, kParseError } = require('./symbols')
const { isDeliveryChannelGone, parseContent } = require('./utils')

class Message {
  constructor(message, { consumeChannel, deliveryChannel, noAck, types }) {
    this.startTime = Date.now()
    this.originalMessage = message
    this.properties = message.properties
    this.fields = message.fields
    this.content = message.content

    this[kConsumeChannel] = consumeChannel
    this[kDeliveryChannel] = deliveryChannel
    this.noAck = noAck
    this.acked = false

    // TODO: make this parsing optional
    // The error is kept rather than thrown so that the consumer can reject the
    // message and pass it to onUncaughtException
    try {
      this.body = parseContent(this.content, this.properties.contentType)
    } catch (err) {
      this[kParseError] = err
    }

    // Split routing key according to the types, e.g.
    // types: ['topic.*.*.hello']
    // routingKey: 'topic.some.thing.hello'
    // -> ['topic.some.thing.hello', 'some', 'thing']
    if (Array.isArray(types) && types.length > 0) {
      this.fields.parts = parseRoutingKeys(types, this.fields.routingKey)
    }
  }

  ack() {
    if (this.noAck || this.acked) {
      return
    }
    this.acked = true
    if (isDeliveryChannelGone(this)) {
      return
    }
    this[kConsumeChannel].ack(this.originalMessage)
  }

  nack() {
    if (this.noAck || this.acked) {
      return
    }
    this.acked = true
    if (isDeliveryChannelGone(this)) {
      return
    }
    this[kConsumeChannel].nack(this.originalMessage, false, true)
  }

  reject() {
    if (this.noAck || this.acked) {
      return
    }
    this.acked = true
    if (isDeliveryChannelGone(this)) {
      return
    }
    this[kConsumeChannel].nack(this.originalMessage, false, false)
  }

  toJSON() {
    return {
      fields: this.fields,
      properties: this.properties,
      body: this.body
    }
  }
}

const parser = new RoutingKeyParser()
function parseRoutingKeys(types, routingKey) {
  let foundParts
  for (let i = 0; i < types.length; i++) {
    let parts
    try {
      parts = parser.parse(types[i], routingKey)
    } catch (_err) {
      continue
    }

    if (parts.length > 1) {
      foundParts = parts
      break
    }
  }
  return foundParts || [routingKey]
}

module.exports = Message
