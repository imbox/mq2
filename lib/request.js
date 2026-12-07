'use strict'

const { MessageHandlerError } = require('./errors')
const {
  kConsumeChannel,
  kDeliveryChannel,
  kParseError,
  kPublishChannel
} = require('./symbols')
const {
  createContentFromBody,
  isDeliveryChannelGone,
  parseContent
} = require('./utils')

class Request {
  constructor(
    message,
    { consumeChannel, deliveryChannel, publishChannel, noAck }
  ) {
    this.startTime = Date.now()
    this.originalMessage = message
    this.properties = message.properties
    this.fields = message.fields
    this.content = message.content

    this[kConsumeChannel] = consumeChannel
    this[kPublishChannel] = publishChannel
    this[kDeliveryChannel] = deliveryChannel
    this.noAck = noAck
    this.acked = false
    this.replied = false

    // The error is kept rather than thrown so that the consumer can reject the
    // message and pass it to onUncaughtException
    try {
      this.body = parseContent(this.content, this.properties.contentType)
    } catch (err) {
      this[kParseError] = err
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

  async reply(body, options) {
    if (this.replied) {
      throw new MessageHandlerError('Multiple replies')
    }
    if (typeof this.properties.replyTo !== 'string') {
      throw new MessageHandlerError('Missing replyTo')
    }
    if (typeof this.properties.correlationId !== 'string') {
      throw new MessageHandlerError('Missing correlationId')
    }
    if (body == null) {
      throw new MessageHandlerError('Missing body')
    }

    // Message can be expired while sending reply...
    this.ack()
    this.replied = true

    const correlationId = this.properties.correlationId
    const replyTo = this.properties.replyTo

    const opts = {
      contentType: 'application/json',
      contentEncoding: 'utf8',
      correlationId,
      ...options
    }

    const content = createContentFromBody(body, opts.contentType)
    return this[kPublishChannel].sendToQueue(replyTo, content, opts)
  }

  toJSON() {
    return {
      fields: this.fields,
      properties: this.properties,
      body: this.body
    }
  }
}

module.exports = Request
