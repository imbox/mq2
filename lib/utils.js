'use strict'

const { kConsumeChannel, kDeliveryChannel } = require('./symbols')

module.exports = {
  createContentFromBody(body, contentType) {
    if (Buffer.isBuffer(body)) {
      return body
    }

    switch (contentType) {
      case 'application/json':
        if (typeof body === 'string') {
          return Buffer.from(body)
        } else {
          return Buffer.from(JSON.stringify(body))
        }
      case 'text/plain':
        return Buffer.from(body)
      default:
        throw new Error('unable to create content from body')
    }
  },

  parseContent(content, contentType) {
    switch (contentType) {
      case 'application/json':
        return JSON.parse(content)
      case 'text/plain':
        return content.toString()
      default:
        return content
    }
  },

  // A delivery tag is only valid on the channel that delivered the message. After
  // a reconnect the old tag is unknown on the new channel, and the broker closes
  // the channel with 406, or it matches another message and settles that one
  // instead. The broker requeued the message when the old channel closed, so
  // there is nothing left to settle.
  isDeliveryChannelGone(message) {
    const deliveryChannel = message[kDeliveryChannel]
    return (
      deliveryChannel !== undefined &&
      message[kConsumeChannel]._channel !== deliveryChannel
    )
  }
}
