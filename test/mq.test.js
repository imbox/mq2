/* eslint-disable n/no-unsupported-features/node-builtins */
'use strict'
const { mock, test } = require('node:test')
const { setTimeout, setImmediate } = require('node:timers/promises')
const proxyquire = require('proxyquire').noCallThru()
const { FakeChannel, FakeConnection } = require('./fixtures')
const { Mq } = require('../')

test('Mq', t => {
  t.assert.doesNotThrow(() => new Mq({ topology: { connection: {} } }))
})

test('configure', async t => {
  const Mq = proxyquire('../lib/mq', {
    './connection': FakeConnection
  })
  const mq = new Mq({ topology: { connection: {} } })
  await mq.configure()
  t.assert.ok(mq.publishConnection)
  t.assert.ok(mq.consumeConnection)
})

test('publish', async t => {
  const Mq = proxyquire('../lib/mq', {
    './connection': FakeConnection
  })
  const mq = new Mq({ topology: { connection: {} } })
  await mq.configure()

  const body = { test: 'test' }
  await mq.publish('exchange', {
    routingKey: 'routingKey',
    body
  })

  const published = mq.publishConnection.channel.published
  t.assert.equal(published.length, 1)

  t.assert.equal(published[0].options.correlationId.length, 36)
  delete published[0].options.correlationId

  t.assert.deepStrictEqual(published, [
    {
      exchange: 'exchange',
      routingKey: 'routingKey',
      content: Buffer.from(JSON.stringify(body)),
      options: {
        headers: undefined,
        contentEncoding: 'utf8',
        contentType: 'application/json',
        timeout: 5000
      }
    }
  ])
})

test('consume defaults', async t => {
  const Mq = proxyquire('../lib/mq', {
    './connection': FakeConnection
  })
  const mq = new Mq({ topology: { connection: {} } })
  await mq.configure()

  await mq.handle({
    queue: 'queueName',
    handler: async message => {
      message.ack()
    }
  })

  t.assert.deepStrictEqual(mq.consumeConnection.channel.consumers[0].options, {
    arguments: undefined,
    exclusive: false,
    noAck: false,
    prefetch: 10
  })
  t.assert.equal(
    mq.consumeConnection.channel.consumers[0].queueName,
    'queueName'
  )
})

test('handle message', async t => {
  const Mq = proxyquire('../lib/mq', {
    './connection': FakeConnection
  })
  const mq = new Mq({ topology: { connection: {} } })
  await mq.configure()

  let message
  const { promise, resolve } = Promise.withResolvers()
  await mq.handle({
    queue: 'queueName',
    handler: async _message => {
      message = _message
      message.ack()
      await setImmediate()
      resolve()
    }
  })

  await mq.consumeConnection.channel.consumers[0].onMessage({
    fields: {},
    properties: { contentType: 'application/json' },
    content: Buffer.from(JSON.stringify({ type: 'message' }))
  })

  await promise
  t.assert.deepStrictEqual(message.body, { type: 'message' })
  t.assert.equal(message.acked, true)
})

test('unhandledTimeout', async t => {
  const Mq = proxyquire('../lib/mq', {
    './connection': FakeConnection
  })
  const mq = new Mq({ topology: { connection: {} } })
  await mq.configure()

  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    mock.timers.reset()
  })

  const { promise, resolve } = Promise.withResolvers()
  await mq.handle({
    queue: 'queueName',
    unhandledTimeout: 10_000,
    onUncaughtException: (err, message) => {
      message.reject()
      resolve(err)
    },
    handler: async _message => {
      mock.timers.tick(10_100)
      await setTimeout(20_000, {}, { ref: false })
    }
  })

  await mq.consumeConnection.channel.consumers[0].onMessage({
    fields: {},
    properties: { contentType: 'application/json' },
    content: Buffer.from(JSON.stringify({ type: 'message' }))
  })

  const err = await promise
  t.assert.equal(err.message, 'Timeout')
  t.assert.equal(err.code, 'MQ_ERR_MESSAGE_HANDLER')
})

async function createMq(options = {}) {
  const Mq = proxyquire('../lib/mq', {
    './connection': FakeConnection
  })
  const mq = new Mq({
    topology: { connection: {} },
    logger: { warn() {}, error() {} },
    ...options
  })
  await mq.configure()
  return mq
}

test('consume with exclusive', async t => {
  const mq = await createMq()
  await mq.handle({
    queue: 'queueName',
    exclusive: true,
    handler: async message => message.ack()
  })

  t.assert.equal(
    mq.consumeConnection.channel.consumers[0].options.exclusive,
    true
  )
})

test('invalid JSON is rejected and passed to onUncaughtException', async t => {
  const logger = { warn() {}, error: t.mock.fn() }
  const mq = await createMq({ logger })
  const channel = mq.consumeConnection.channel
  const nack = t.mock.method(channel, 'nack')
  const handler = t.mock.fn()

  const { promise, resolve } = Promise.withResolvers()
  await mq.handle({
    queue: 'queueName',
    handler,
    onUncaughtException: (err, message) => resolve({ err, message })
  })

  const msg = {
    fields: { exchange: 'ex', routingKey: 'a.b' },
    properties: { contentType: 'application/json' },
    content: Buffer.from('{not json')
  }
  await channel.consumers[0].onMessage(msg)

  const { err, message } = await promise
  t.assert.equal(err.name, 'SyntaxError')
  t.assert.equal(message.acked, true)
  t.assert.deepStrictEqual(message.content, msg.content)
  t.assert.equal(handler.mock.callCount(), 0)
  t.assert.deepStrictEqual(nack.mock.calls[0].arguments, [msg, false, false])
  t.assert.equal(logger.error.mock.callCount(), 1)
  t.assert.match(
    logger.error.mock.calls[0].arguments[0],
    /^Rejected message on queue queueName \(exchange ex, routing key a\.b\) with a body that is not valid application\/json: /
  )
})

test('request matches replies to the published correlation ID', async t => {
  const mq = await createMq({
    topology: { connection: {}, replyQueue: { name: 'reply-queue' } }
  })

  for (const id of ['job-42', undefined]) {
    const request = mq.request(
      'exchange',
      { routingKey: 'rkey', body: {} },
      { correlationId: id }
    )
    await setImmediate()
    const { correlationId } =
      mq.publishConnection.channel.published.at(-1).options
    if (id === undefined) {
      t.assert.equal(correlationId.length, 36)
    } else {
      t.assert.equal(correlationId, id)
    }
    t.assert.equal(mq.requests[0].correlationId, correlationId)

    await mq.consumeConnection.channel.consumers[0].onMessage({
      fields: {},
      properties: { contentType: 'application/json', correlationId },
      content: Buffer.from('{"ok":true}')
    })

    t.assert.deepStrictEqual((await request).body, { ok: true })
    t.assert.equal(mq.requests.length, 0)
  }
  await mq.close()
})

test('invalid JSON reply rejects the request', async t => {
  const mq = await createMq({
    topology: { connection: {}, replyQueue: { name: 'reply-queue' } }
  })

  const request = mq.request('exchange', { routingKey: 'rkey', body: {} })
  await setImmediate()
  const { correlationId } = mq.publishConnection.channel.published[0].options

  // The reply consumer is the only consumer on the consume channel
  await mq.consumeConnection.channel.consumers[0].onMessage({
    fields: {},
    properties: { contentType: 'application/json', correlationId },
    content: Buffer.from('{not json')
  })

  await t.assert.rejects(request, { name: 'SyntaxError' })
  t.assert.equal(mq.requests.length, 0)
})

test('Request.nack does nothing when noAck', async t => {
  const mq = await createMq()
  const channel = mq.consumeConnection.channel
  const nack = t.mock.method(channel, 'nack')

  const { promise, resolve } = Promise.withResolvers()
  await mq.handle({
    queue: 'queueName',
    noAck: true,
    handler: async message => {
      message.nack()
      resolve()
    },
    onUncaughtException: () => {}
  })

  await channel.consumers[0].onMessage({
    fields: {},
    properties: { contentType: 'application/json', replyTo: 'reply-queue' },
    content: Buffer.from('{}')
  })

  await promise
  t.assert.equal(nack.mock.callCount(), 0)
})

test('close clears the reconnect timer', async t => {
  const mq = await createMq({ reconnectTimeout: 20 })
  const errors = []
  mq.on('error', err => errors.push(err))

  mq.consumeConnection.emit('disconnect', { err: { code: 501 } })
  await mq.close()
  await setTimeout(50)

  t.assert.deepStrictEqual(errors, [])
})

test('a channel that stays closed is a ReconnectTimeoutError', async t => {
  const mq = await createMq({ reconnectTimeout: 20 })
  const errors = []
  mq.on('error', err => errors.push(err))

  mq.consumeChannel.emit('error', new Error('NOT_FOUND - no queue'))
  mq.consumeChannel.emit('disconnect')
  await setTimeout(50)
  t.assert.deepStrictEqual(
    errors.map(e => e.name),
    ['ReconnectTimeoutError']
  )
  await mq.close()
})

test('a channel that opens again is no error', async t => {
  const mq = await createMq({ reconnectTimeout: 20 })
  const errors = []
  mq.on('error', err => errors.push(err))

  mq.publishChannel.emit('error', new Error('NOT_FOUND - no exchange'))
  mq.publishChannel.emit('disconnect')
  mq.publishChannel.emit('connect')
  await setTimeout(50)
  t.assert.deepStrictEqual(errors, [])
  await mq.close()
})

test('a channel that stays closed without a connection is left to the connection timer', async t => {
  const mq = await createMq({ reconnectTimeout: 20 })
  const errors = []
  mq.on('error', err => errors.push(err))

  mq.consumeConnection.isConnected = () => false
  mq.consumeChannel.emit('disconnect')
  await setTimeout(50)
  t.assert.deepStrictEqual(errors, [])
  await mq.close()
})

test('unsubscribeAll cancels the consumers and rejects pending requests', async t => {
  const mq = await createMq({
    topology: { connection: {}, replyQueue: { name: 'reply' } }
  })
  await mq.handle({ queue: 'q', handler() {} })
  const request = mq.request('ex', { routingKey: 'a', body: {} })
  await setImmediate()

  await mq.unsubscribeAll()
  t.assert.deepStrictEqual(mq.consumeChannel.consumers, [])
  await t.assert.rejects(request, { message: 'Unsubscribed' })
  await mq.close()
})

test('unsubscribeAll rejects pending requests when cancelling fails', async t => {
  const mq = await createMq({
    topology: { connection: {}, replyQueue: { name: 'reply' } }
  })
  const request = mq.request('ex', { routingKey: 'a', body: {} })
  await setImmediate()
  mq.consumeChannel.cancelAll = async () => {
    throw new Error('Channel ended, no reply will be forthcoming')
  }

  await t.assert.rejects(mq.unsubscribeAll(), {
    message: 'Channel ended, no reply will be forthcoming'
  })
  await t.assert.rejects(request, { message: 'Unsubscribed' })
  await mq.close()
})

test('close during configure rejects it', async t => {
  const Mq = proxyquire('../lib/mq', {
    './connection': class extends FakeConnection {
      createChannel(...args) {
        // Never connects
        this.channel = new FakeChannel(...args)
        return this.channel
      }
    }
  })
  const mq = new Mq({ topology: { connection: {} } })
  const configuring = mq.configure()
  await setImmediate()
  mq.publishConnection.channel.emit('close')
  mq.consumeConnection.channel.emit('close')
  await t.assert.rejects(configuring, { message: 'Closed' })
})

test('a blocked connection that stays blocked is an UnblockTimeoutError', async t => {
  const mq = await createMq({ unblockTimeout: 20 })
  const events = []
  mq.on('blocked', () => events.push('blocked'))
  mq.on('unblocked', () => events.push('unblocked'))
  mq.on('error', err => events.push(err.name))

  mq.publishConnection.emit('blocked', { reason: 'low on memory' })
  await setTimeout(50)
  mq.publishConnection.emit('unblocked')
  mq.publishConnection.emit('blocked', { reason: 'low on memory' })
  mq.publishConnection.emit('unblocked')
  await setTimeout(50)
  t.assert.deepStrictEqual(events, [
    'blocked',
    'UnblockTimeoutError',
    'unblocked',
    'blocked',
    'unblocked'
  ])
  await mq.close()
})

test('servers are found again after being connected for ten minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const mq = await createMq({ findServers: () => [] })
  let forgotten = 0
  mq.publishConnection.forgetServers = () => forgotten++

  mq.publishConnection.emit('connect')
  t.mock.timers.tick(10 * 60e3)
  t.assert.equal(forgotten, 1)
  await mq.close()
})

test('a connect listener that throws still clears the reconnect timer', async t => {
  const mq = await createMq({ reconnectTimeout: 20 })
  const errors = []
  mq.on('error', err => errors.push(err))
  mq.on('connect', () => {
    throw new Error('listener failed')
  })

  mq.publishConnection.emit('disconnect', { err: { code: 501 } })
  t.assert.throws(() => mq.publishConnection.emit('connect'), {
    message: 'listener failed'
  })
  await setTimeout(50)
  t.assert.deepStrictEqual(errors, [])
  await mq.close()
})
