'use strict'
const { test } = require('node:test')
const { EventEmitter, once } = require('node:events')
const { setImmediate, setTimeout } = require('node:timers/promises')
const Channel = require('../lib/channel')

// Behaves like an amqplib (confirm) channel where it matters here
class FakeAmqpChannel extends EventEmitter {
  constructor({ confirm, refuse = new Map() }) {
    super()
    this.confirm = confirm
    // Queue name to the error the broker closes the channel with on consume
    this.refuse = refuse
    // Delays the consume reply when set to a promise
    this.consumeDelay = null
    this.published = []
    this.consumers = []
    this.acked = []
    this.nacked = []
    this.prefetches = []
    this.hasRoom = true
    this.closed = false
    // amqplib reports unconfirmed messages as lost before 'close' listeners
    // added later run
    this.on('close', () => {
      for (const p of this.published.filter(p => p.pending)) {
        p.pending = false
        p.cb(new Error('channel closed'))
      }
    })
  }

  publish(exchange, routingKey, content, options, cb) {
    if (this.closed) {
      throw new Error('Channel closed')
    }
    this.published.push({
      exchange,
      routingKey,
      content,
      options,
      cb,
      pending: this.confirm
    })
    return this.hasRoom
  }

  confirmAll(err = null) {
    for (const p of this.published.filter(p => p.pending)) {
      p.pending = false
      p.cb(err)
    }
  }

  async prefetch(count) {
    this.prefetches.push(count)
  }

  async consume(queue, onMessage, options) {
    await this.consumeDelay
    const refusal = this.refuse.get(queue)
    if (refusal) {
      // As amqplib: the reply is rejected before the close is emitted, and
      // the rejection is seen after it
      await setImmediate()
      const rejected = Promise.reject(refusal)
      this.serverClose(refusal)
      return rejected
    }
    const consumerTag = `tag-${this.consumers.length}`
    this.consumers.push({ queue, onMessage, options, consumerTag })
    return { consumerTag }
  }

  async cancel(consumerTag) {
    this.consumers = this.consumers.filter(c => c.consumerTag !== consumerTag)
  }

  ack(message) {
    this.acked.push(message)
  }

  nack(message, _allUpTo, requeue) {
    this.nacked.push({ message, requeue })
  }

  async close() {
    this.serverClose()
  }

  // Closed by the broker, with err for a channel error
  serverClose(err) {
    if (this.closed) {
      return
    }
    this.closed = true
    if (err) {
      this.emit('error', err)
    }
    this.emit('close')
  }
}

class FakeAmqpConnection {
  constructor() {
    this.channels = []
    this.failNextCreate = null
    // Resolves createChannel when set to a promise
    this.createDelay = null
    this.refuse = new Map()
  }

  async createChannel() {
    await this.createDelay
    return this.#create(false)
  }

  async createConfirmChannel() {
    await this.createDelay
    return this.#create(true)
  }

  #create(confirm) {
    if (this.failNextCreate) {
      const err = this.failNextCreate
      this.failNextCreate = null
      throw err
    }
    const channel = new FakeAmqpChannel({ confirm, refuse: this.refuse })
    this.channels.push(channel)
    return channel
  }
}

// Stands in for lib/connection.js
class FakeConnection extends EventEmitter {
  connection = null

  connect() {
    this.connection = new FakeAmqpConnection()
    this.emit('connect', { connection: this.connection })
    return this.connection
  }

  // In amqplib's order: the channels close before the connection reports
  // its own close
  disconnect() {
    for (const channel of this.connection.channels) {
      channel.serverClose()
    }
    this.connection = null
    this.emit('disconnect', { err: new Error('connection lost') })
  }

  // Like Connection#reconnect(): the disconnect comes before the channels close
  disconnectBeforeChannelsClose() {
    const connection = this.connection
    this.connection = null
    this.emit('disconnect', { err: new Error('forced reconnect') })
    return () => {
      for (const channel of connection.channels) {
        channel.serverClose()
      }
    }
  }
}

function setup({ confirm = false, ...options } = {}) {
  const connection = new FakeConnection()
  const channel = new Channel(connection, { confirm, ...options })
  const errors = []
  channel.on('error', err => errors.push(err))
  return { connection, channel, errors }
}

async function connect(connection, channel) {
  const amqpConnection = connection.connect()
  await once(channel, 'connect')
  return amqpConnection.channels.at(-1)
}

test('publish waits for a channel', async t => {
  const { connection, channel } = setup()

  const published = channel.publish('ex', 'key', Buffer.from('a'))
  t.assert.equal(channel.queueLength, 1)

  const amqpChannel = await connect(connection, channel)
  t.assert.equal(await published, true)
  t.assert.equal(amqpChannel.published[0].exchange, 'ex')
  t.assert.equal(channel.queueLength, 0)
})

test('publish times out without a channel', async t => {
  const { channel } = setup()

  await t.assert.rejects(
    channel.publish('ex', 'key', Buffer.from('a'), { timeout: 10 }),
    { message: 'timeout' }
  )
  t.assert.equal(channel.queueLength, 0)
})

test('publish options are passed on without timeout', async t => {
  const { connection, channel } = setup()
  const amqpChannel = await connect(connection, channel)

  await channel.publish('ex', 'key', Buffer.from('a'), {
    timeout: 1000,
    correlationId: 'id'
  })
  t.assert.deepStrictEqual(amqpChannel.published[0].options, {
    correlationId: 'id'
  })
})

test('confirm: resolves when the broker confirms', async t => {
  const { connection, channel } = setup({ confirm: true })
  const amqpChannel = await connect(connection, channel)

  let resolved = false
  const published = channel
    .publish('ex', 'key', Buffer.from('a'))
    .then(() => (resolved = true))
  await setImmediate()
  t.assert.equal(resolved, false)
  t.assert.equal(channel.unconfirmedCount, 1)

  amqpChannel.confirmAll()
  await published
  t.assert.equal(channel.unconfirmedCount, 0)
})

test('confirm: rejects when the broker nacks', async t => {
  const { connection, channel } = setup({ confirm: true })
  const amqpChannel = await connect(connection, channel)

  const published = channel.publish('ex', 'key', Buffer.from('a'))
  await setImmediate()
  amqpChannel.confirmAll(new Error('message nacked'))
  await t.assert.rejects(published, { message: 'message nacked' })
})

test('confirm: messages lost with the connection are sent again in order', async t => {
  const { connection, channel } = setup({ confirm: true })
  await connect(connection, channel)

  const published = [1, 2, 3].map(n =>
    channel.publish('ex', 'key', Buffer.from(`${n}`))
  )
  await setImmediate()
  connection.disconnect()
  t.assert.equal(channel.unconfirmedCount, 0)
  t.assert.equal(channel.queueLength, 3)

  const amqpChannel = await connect(connection, channel)
  t.assert.deepStrictEqual(
    amqpChannel.published.map(p => p.content.toString()),
    ['1', '2', '3']
  )
  amqpChannel.confirmAll()
  await Promise.all(published)
})

test('confirm: a channel error caused by a request rejects the unconfirmed messages', async t => {
  const { connection, channel, errors } = setup({ confirm: true })
  const first = await connect(connection, channel)

  const published = channel.publish('missing-ex', 'key', Buffer.from('a'))
  await setImmediate()
  const err = Object.assign(new Error('NOT_FOUND - no exchange'), {
    code: 404
  })
  first.serverClose(err)

  await t.assert.rejects(published, err)
  t.assert.deepStrictEqual(errors, [err])

  // Only the channel is reopened; the connection stays
  await once(channel, 'connect')
  t.assert.equal(connection.connection.channels.length, 2)
  t.assert.equal(channel.queueLength, 0)
})

test('consumers start again on every new channel', async t => {
  const { connection, channel } = setup()
  await connect(connection, channel)
  await channel.consume('q1', () => {}, { prefetch: 5, noAck: false })
  await channel.consume('q2', () => {}, { prefetch: 1 })

  connection.disconnect()
  const amqpChannel = await connect(connection, channel)

  t.assert.deepStrictEqual(
    amqpChannel.consumers.map(c => [c.queue, c.options]),
    [
      ['q1', { noAck: false }],
      ['q2', {}]
    ]
  )
  t.assert.deepStrictEqual(amqpChannel.prefetches, [5, 1])
})

test('consumers added before connecting start once', async t => {
  const { connection, channel } = setup({
    setup: () => setTimeout(10)
  })
  const consuming = channel.consume('q', () => {})
  const amqpConnection = connection.connect()
  await Promise.all([once(channel, 'connect'), consuming])

  t.assert.equal(amqpConnection.channels[0].consumers.length, 1)
})

test('a consumer cancelled by the broker starts again', async t => {
  const { connection, channel } = setup()
  const amqpChannel = await connect(connection, channel)
  await channel.consume('q', () => {})

  const [consumer] = amqpChannel.consumers
  amqpChannel.consumers = []
  consumer.onMessage(null)
  await setImmediate()

  t.assert.equal(amqpChannel.consumers.length, 1)
})

test('messages are only settled on the channel that delivered them', async t => {
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  const delivered = []
  await channel.consume('q', msg => delivered.push(msg))

  const old = { fields: { deliveryTag: 1 } }
  first.consumers[0].onMessage(old)

  connection.disconnect()
  const second = await connect(connection, channel)
  const current = { fields: { deliveryTag: 1 } }
  second.consumers[0].onMessage(current)

  channel.ack(old)
  channel.nack(old, false, false)
  t.assert.deepStrictEqual(second.acked, [])
  t.assert.deepStrictEqual(second.nacked, [])
  t.assert.deepStrictEqual(first.acked, [])

  channel.ack(current)
  t.assert.deepStrictEqual(second.acked, [current])
})

test('a failing consumer callback is reported as an error', async t => {
  const { connection, channel, errors } = setup()
  const amqpChannel = await connect(connection, channel)
  await channel.consume('q', async () => {
    throw new Error('handler failed')
  })

  amqpChannel.consumers[0].onMessage({ fields: {} })
  await setImmediate()
  t.assert.deepStrictEqual(
    errors.map(e => e.message),
    ['handler failed']
  )
})

test('a failing setup is reported and retried after reopenDelay', async t => {
  let attempts = 0
  const { connection, channel, errors } = setup({
    reopenDelay: 20,
    setup: async () => {
      attempts++
      if (attempts <= 2) {
        throw new Error('setup failed')
      }
    }
  })

  // events.once would reject on the first error
  const connected = new Promise(resolve => channel.once('connect', resolve))
  connection.connect()
  await connected
  t.assert.equal(attempts, 3)
  t.assert.deepStrictEqual(
    errors.map(e => e.message),
    ['setup failed', 'setup failed']
  )
})

test('publishing waits for drain when the channel is full', async t => {
  const { connection, channel } = setup()
  const amqpChannel = await connect(connection, channel)
  amqpChannel.hasRoom = false

  t.assert.equal(await channel.publish('ex', 'a', Buffer.from('a')), false)
  const second = channel.publish('ex', 'b', Buffer.from('b'))
  await setImmediate()
  t.assert.equal(amqpChannel.published.length, 1)

  amqpChannel.hasRoom = true
  amqpChannel.emit('drain')
  await second
  t.assert.equal(amqpChannel.published.length, 2)
})

test('close rejects queued and unconfirmed messages', async t => {
  const { connection, channel } = setup({ confirm: true })
  const amqpChannel = await connect(connection, channel)

  // The channel is full after the first message, so the second waits
  amqpChannel.hasRoom = false
  const unconfirmed = channel.publish('ex', 'key', Buffer.from('a'))
  const queued = channel.publish('ex', 'key', Buffer.from('b'))
  await setImmediate()
  t.assert.equal(channel.unconfirmedCount, 1)
  t.assert.equal(channel.queueLength, 1)

  await channel.close()
  t.assert.equal(channel.unconfirmedCount, 0)
  t.assert.equal(channel.queueLength, 0)
  await t.assert.rejects(unconfirmed, { message: 'Channel closed' })
  await t.assert.rejects(queued, { message: 'Channel closed' })
  await t.assert.rejects(channel.publish('ex', 'key', Buffer.from('c')), {
    message: 'Channel closed'
  })
})

test('a message that cannot be sent is rejected without holding up the rest', async t => {
  const { connection, channel } = setup()
  const amqpChannel = await connect(connection, channel)
  const publish = amqpChannel.publish.bind(amqpChannel)
  amqpChannel.publish = (exchange, routingKey, content, options, cb) => {
    if (options.headers?.bad) {
      throw new TypeError('Unencodable value')
    }
    return publish(exchange, routingKey, content, options, cb)
  }

  const results = await Promise.allSettled([
    channel.publish('ex', 'a', Buffer.from('a'), { headers: { bad: true } }),
    channel.publish('ex', 'b', Buffer.from('b'))
  ])
  t.assert.equal(results[0].reason.message, 'Unencodable value')
  t.assert.equal(results[1].status, 'fulfilled')
  t.assert.deepStrictEqual(
    amqpChannel.published.map(p => p.routingKey),
    ['b']
  )
})

test('a message that timed out behind another is not sent', async t => {
  const { connection, channel } = setup()

  const first = channel.publish('ex', 'a', Buffer.from('a'))
  const second = channel.publish('ex', 'b', Buffer.from('b'), { timeout: 10 })
  await t.assert.rejects(second, { message: 'timeout' })

  const amqpChannel = await connect(connection, channel)
  await first
  t.assert.deepStrictEqual(
    amqpChannel.published.map(p => p.routingKey),
    ['a']
  )
})

test('a consumer cancelled while it starts is cancelled on the broker', async t => {
  const { connection, channel } = setup()
  const amqpChannel = await connect(connection, channel)

  const consuming = channel.consume('q', () => {})
  await channel.cancelAll()
  await consuming
  t.assert.equal(amqpChannel.consumers.length, 0)
})

test('consumers added while the channel is set up start once', async t => {
  let setupDone
  const { connection, channel } = setup({
    setup: () => new Promise(resolve => (setupDone = resolve))
  })
  const amqpConnection = connection.connect()
  await setImmediate()

  const consuming = channel.consume('q', () => {})
  setupDone()
  const { consumerTag } = await consuming
  t.assert.equal(consumerTag, 'tag-0')
  t.assert.equal(amqpConnection.channels[0].consumers.length, 1)
})

test('confirm: messages unconfirmed when the connection is dropped are sent again', async t => {
  const { connection, channel } = setup({ confirm: true })
  await connect(connection, channel)

  const published = channel.publish('ex', 'key', Buffer.from('a'))
  await setImmediate()
  const closeOldChannels = connection.disconnectBeforeChannelsClose()
  t.assert.equal(channel.unconfirmedCount, 0)
  t.assert.equal(channel.queueLength, 1)

  const amqpChannel = await connect(connection, channel)
  // The old channel reports it lost only now; it is on the new channel already
  closeOldChannels()
  t.assert.equal(amqpChannel.published.length, 1)
  amqpChannel.confirmAll()
  await published
})

test('confirm: messages unconfirmed when the broker closes the channel without a request error are sent again', async t => {
  const { connection, channel } = setup({ confirm: true })
  const first = await connect(connection, channel)

  const published = channel.publish('ex', 'key', Buffer.from('a'))
  await setImmediate()
  first.serverClose(Object.assign(new Error('CHANNEL_ERROR'), { code: 504 }))

  await once(channel, 'connect')
  const second = connection.connection.channels.at(-1)
  t.assert.equal(second.published.length, 1)
  second.confirmAll()
  await published
})

test('confirm: a confirm after the timeout is ignored', async t => {
  const { connection, channel } = setup({ confirm: true })
  const amqpChannel = await connect(connection, channel)

  const published = channel.publish('ex', 'key', Buffer.from('a'), {
    timeout: 10
  })
  await t.assert.rejects(published, { message: 'timeout' })
  t.assert.equal(channel.unconfirmedCount, 0)
  amqpChannel.confirmAll()
})

test('a channel the broker closes during the setup is opened again', async t => {
  let attempts = 0
  const { connection, channel, errors } = setup({
    setup: async () => {
      attempts++
      await setTimeout(20)
    }
  })
  const amqpConnection = connection.connect()
  await setImmediate()
  amqpConnection.channels[0].serverClose(new Error('closed by broker'))

  await once(channel, 'connect')
  t.assert.equal(attempts, 2)
  t.assert.equal(channel.channel, amqpConnection.channels[1])
  t.assert.deepStrictEqual(
    errors.map(e => e.message),
    ['closed by broker']
  )
})

test('a channel that cannot be created is tried again', async t => {
  const { connection, channel, errors } = setup()
  const amqpConnection = new FakeAmqpConnection()
  amqpConnection.failNextCreate = new Error('NOT_ALLOWED - channel_max')
  connection.connection = amqpConnection
  // events.once would reject on the error
  const connected = new Promise(resolve => channel.once('connect', resolve))
  connection.emit('connect', { connection: amqpConnection })

  await connected
  t.assert.equal(amqpConnection.channels.length, 1)
  t.assert.deepStrictEqual(
    errors.map(e => e.message),
    ['NOT_ALLOWED - channel_max']
  )
})

test('close during the setup closes the new channel', async t => {
  const { connection, channel } = setup({ setup: () => setTimeout(10) })
  channel.on('connect', () => t.assert.fail('connected after close'))
  const amqpConnection = connection.connect()
  await setImmediate()

  await channel.close()
  await setTimeout(20)
  t.assert.equal(amqpConnection.channels[0].closed, true)
  t.assert.equal(channel.channel, null)
})

test('cancelled consumers do not start on the next channel', async t => {
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  await channel.consume('q', () => {})
  await channel.cancelAll()
  t.assert.equal(first.consumers.length, 0)

  connection.disconnect()
  const second = await connect(connection, channel)
  t.assert.equal(second.consumers.length, 0)
})

test('a consumer that cannot start is dropped', async t => {
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  const err = Object.assign(new Error('NOT_FOUND - no queue'), { code: 404 })
  first.consume = async () => {
    first.serverClose(err)
    throw err
  }

  await t.assert.rejects(
    channel.consume('missing', () => {}),
    err
  )
  await once(channel, 'connect')
  t.assert.equal(connection.connection.channels.at(-1).consumers.length, 0)
})

test('a channel lost or failing to open emits disconnect', async t => {
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  let disconnects = 0
  channel.on('disconnect', () => disconnects++)

  first.serverClose(new Error('closed by broker'))
  t.assert.equal(disconnects, 1)
  await once(channel, 'connect')
  connection.disconnect()
  t.assert.equal(disconnects, 2)
})

test('consume() waits for the channel being opened, and rejects if the broker refuses it', async t => {
  const { connection, channel } = setup({ setup: () => setTimeout(10) })
  const amqpConnection = connection.connect()
  await setImmediate()
  const err = Object.assign(new Error('NOT_FOUND - no queue'), { code: 404 })
  const amqpChannel = amqpConnection.channels[0]
  const consume = amqpChannel.consume.bind(amqpChannel)
  amqpChannel.consume = async (queue, ...args) => {
    if (queue === 'missing') {
      amqpChannel.serverClose(err)
      throw err
    }
    return consume(queue, ...args)
  }

  // The other consumer fails with the channel, but is not to blame
  const [missing, other] = await Promise.allSettled([
    channel.consume('missing', () => {}),
    channel.consume('q', () => {})
  ])
  t.assert.equal(missing.reason, err)
  t.assert.deepStrictEqual(other.value, { consumerTag: null })

  await once(channel, 'connect')
  t.assert.deepStrictEqual(
    connection.connection.channels.at(-1).consumers.map(c => c.queue),
    ['q']
  )
})

test('a setup still running on a replaced channel leaves the consumers alone', async t => {
  let firstSetupDone
  let setups = 0
  const { connection, channel } = setup({
    setup: () =>
      ++setups === 1 ? new Promise(resolve => (firstSetupDone = resolve)) : null
  })
  channel.consume('q', () => {})
  const first = connection.connect()
  await setImmediate()

  connection.disconnect()
  const second = await connect(connection, channel)
  t.assert.equal(second.consumers.length, 1)

  firstSetupDone()
  await setImmediate()
  t.assert.equal(first.channels[0].consumers.length, 0)
  await channel.cancelAll()
  t.assert.equal(second.consumers.length, 0)
})

test('a channel closed during a setup that never ends is opened again', async t => {
  let setups = 0
  const { connection, channel } = setup({
    setup: () => (++setups === 1 ? new Promise(() => {}) : null)
  })
  const amqpConnection = connection.connect()
  await setImmediate()

  amqpConnection.channels[0].serverClose(new Error('closed by broker'))
  await once(channel, 'connect')
  t.assert.equal(channel.channel, amqpConnection.channels[1])
})

test('a channel created after close or a disconnect is closed at once', async t => {
  const { connection, channel } = setup()
  let created
  const amqpConnection = new FakeAmqpConnection()
  amqpConnection.createDelay = new Promise(resolve => (created = resolve))
  connection.connection = amqpConnection
  connection.emit('connect', { connection: amqpConnection })

  connection.connection = null
  connection.emit('disconnect', { err: new Error('connection lost') })
  created()
  await setImmediate()
  t.assert.equal(amqpConnection.channels[0].closed, true)
  t.assert.equal(channel.channel, null)
})

test('a channel that is closing keeps the message for the next one', async t => {
  const { IllegalOperationError } = require('amqplib')
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  first.publish = () => {
    throw new IllegalOperationError('Channel closing')
  }

  const published = channel.publish('ex', 'key', Buffer.from('a'))
  await setImmediate()
  t.assert.equal(channel.queueLength, 1)

  first.serverClose(new Error('frame error'))
  await once(channel, 'connect')
  await published
  t.assert.equal(connection.connection.channels.at(-1).published.length, 1)
})

test('more messages than a batch are all sent', async t => {
  const { connection, channel } = setup()
  const published = Array.from({ length: 2500 }, (_, i) =>
    channel.publish('ex', `${i}`, Buffer.from('a'))
  )

  const amqpChannel = await connect(connection, channel)
  // Sent in batches of 1000, one per turn of the event loop
  t.assert.equal(amqpChannel.published.length, 1000)
  await Promise.all(published)
  t.assert.equal(amqpChannel.published.length, 2500)
  t.assert.equal(amqpChannel.published.at(-1).routingKey, '2499')
})

test('consume() while a reopen is due rejects if the broker refuses it', async t => {
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  const err = Object.assign(new Error('NOT_FOUND - no queue'), { code: 404 })
  connection.connection.refuse.set('missing', err)

  first.serverClose(new Error('closed by broker'))
  t.assert.equal(channel.channel, null)
  await t.assert.rejects(
    channel.consume('missing', () => {}),
    err
  )

  await once(channel, 'connect')
  t.assert.equal(connection.connection.channels.at(-1).consumers.length, 0)
})

test('after a refused consumer is dropped, the channel reopens without backing off', async t => {
  const { connection, channel } = setup({ reopenDelay: 10e3 })
  await connect(connection, channel)
  const refuse = connection.connection.refuse
  for (const queue of ['missing-1', 'missing-2']) {
    refuse.set(queue, Object.assign(new Error(queue), { code: 404 }))
  }

  await t.assert.rejects(channel.consume('missing-1', () => {}))
  await t.assert.rejects(channel.consume('missing-2', () => {}))
  const start = Date.now()
  await channel.consume('q', () => {})
  t.assert.ok(Date.now() - start < 100)
  t.assert.ok(channel.channel)
})

test('a consumer started late on a replaced channel is cancelled there', async t => {
  const { connection, channel } = setup()
  const first = await connect(connection, channel)
  let replied
  first.consumeDelay = new Promise(resolve => (replied = resolve))
  const consuming = channel.consume('q', () => {})
  await setImmediate()

  // Like Connection#reconnect(): the old channel lives on while it closes
  connection.disconnectBeforeChannelsClose()
  const second = await connect(connection, channel)
  t.assert.equal(second.consumers.length, 1)

  replied()
  const { consumerTag } = await consuming
  t.assert.equal(consumerTag, second.consumers[0].consumerTag)
  t.assert.equal(first.consumers.length, 0)

  await channel.cancelAll()
  t.assert.equal(second.consumers.length, 0)
})
