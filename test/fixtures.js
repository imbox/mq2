'use strict'

const { EventEmitter } = require('events')

class FakeChannel extends EventEmitter {
  constructor() {
    super()
    this.published = []
    this.consumers = []
    this.unconfirmedCount = 0
  }

  async publish(exchange, routingKey, content, options) {
    this.published.push({ exchange, routingKey, content, options })
    return false
  }

  async consume(queueName, onMessage, options) {
    this.consumers.push({ queueName, onMessage, options })
  }

  async cancelAll() {
    this.consumers = []
  }

  ack() {}
  nack() {}
}

class FakeConnection extends EventEmitter {
  constructor() {
    super()
    this.channel = null
  }

  connect() {
    return Promise.resolve()
  }

  close() {
    return Promise.resolve()
  }

  forgetServers() {}

  reconnect() {}

  isConnected() {
    return true
  }

  createChannel(...args) {
    this.channel = new FakeChannel(...args)
    setImmediate(() => {
      this.channel.emit('connect')
    })
    return this.channel
  }
}

module.exports = {
  FakeConnection,
  FakeChannel
}
