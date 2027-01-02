'use strict'
const { test } = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')
const { EventEmitter, once } = require('node:events')
const { Mq } = require('../')

const connection = {
  host: 'localhost',
  port: 5672,
  user: 'guest',
  pass: 'guest',
  heartbeat: 10
}

async function rabbitRequest({ path, headers, method = 'GET' }) {
  const response = await fetch(`http://localhost:15672/api${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${connection.user}:${connection.pass}`).toString('base64')}`,
      ...headers
    }
  })
  if (response.status === 204) {
    return null
  } else {
    return response.json()
  }
}

test('publish/consume json', { timeout: 2000 }, async t => {
  const exchanges = [{ name: 'ex', type: 'topic' }]
  const publisher = new Mq({
    topology: {
      connection,
      exchanges
    }
  })
  const consumer = new Mq({
    topology: {
      connection,
      exchanges,
      queues: [{ name: 'q', exclusive: true }],
      bindings: [
        {
          exchange: 'ex',
          target: 'q',
          keys: ['#']
        }
      ]
    }
  })

  t.after(async () => {
    await Promise.all([publisher.close(), consumer.close()])
  })

  await Promise.all([publisher.configure(), consumer.configure()])

  const ee = new EventEmitter()
  await consumer.handle({
    queue: 'q',
    prefetch: 1,
    noAck: false,
    types: ['*.*.#'], // Without this, message.fields.parts will be empty
    handler(message) {
      message.ack()
      ee.emit('message', message)
    }
  })

  const [messages] = await Promise.all([
    once(ee, 'message'),
    publisher.publish('ex', {
      routingKey: 'a.b.the.rest',
      body: { test: 'test' }
    })
  ])

  const message = messages[0]
  t.assert.equal(message.fields.exchange, 'ex')
  t.assert.equal(message.fields.routingKey, 'a.b.the.rest')
  t.assert.deepStrictEqual(message.fields.parts, [
    'a.b.the.rest',
    'a',
    'b',
    'the.rest'
  ])
  t.assert.equal(message.fields.redelivered, false)
  t.assert.equal(message.properties.contentType, 'application/json')
  t.assert.equal(message.properties.contentEncoding, 'utf8')
  t.assert.deepStrictEqual(
    message.content,
    Buffer.from(JSON.stringify({ test: 'test' }))
  )
})

test('request/response', { timeout: 2000 }, async t => {
  const exchanges = [{ name: 'request-ex', type: 'topic' }]
  const mq1 = new Mq({
    topology: {
      connection,
      exchanges,
      replyQueue: {
        name: 'reply-queue'
      }
    }
  })
  const mq2 = new Mq({
    topology: {
      connection,
      exchanges,
      queues: [{ name: 'my-request-queue', exclusive: true }],
      bindings: [
        {
          exchange: 'request-ex',
          target: 'my-request-queue',
          keys: ['#']
        }
      ]
    }
  })

  t.after(async () => {
    await Promise.allSettled([mq1.close(), mq2.close()])
  })

  await Promise.all([mq1.configure(), mq2.configure()])

  const ee = new EventEmitter()
  await mq2.handle({
    queue: 'my-request-queue',
    noAck: true,
    async handler(message) {
      await message.reply({
        b: 'b'
      })
      ee.emit('message', message)
    }
  })

  const [request, response] = await Promise.all([
    once(ee, 'message').then(messages => messages[0]),
    mq1.request(
      'request-ex',
      {
        routingKey: 'rkey',
        timeout: 1000,
        body: Buffer.from('a')
      },
      { contentType: 'text/plain', correlationId: 'job-42' }
    )
  ])

  t.assert.equal(request.fields.exchange, 'request-ex')
  t.assert.equal(request.fields.redelivered, false)
  t.assert.equal(request.fields.routingKey, 'rkey')
  t.assert.equal(request.properties.contentType, 'text/plain')
  t.assert.equal(request.properties.replyTo, 'reply-queue')
  t.assert.equal(request.properties.correlationId, 'job-42')
  t.assert.equal(request.properties.expiration, '1000')
  t.assert.equal(request.body, 'a')
  t.assert.deepStrictEqual(request.content, Buffer.from('a'))
  t.assert.equal(response.fields.exchange, '')
  t.assert.equal(response.fields.redelivered, false)
  t.assert.equal(response.fields.routingKey, 'reply-queue')
  t.assert.equal(response.properties.contentType, 'application/json')
  t.assert.equal(response.properties.contentEncoding, 'utf8')
  t.assert.equal(response.properties.correlationId, 'job-42')
  t.assert.deepStrictEqual(response.body, { b: 'b' })
  t.assert.equal(response.content, null)
})

test('request/response - timeout', { timeout: 2000 }, async t => {
  const exchanges = [{ name: 'request-ex', type: 'topic' }]
  const mq1 = new Mq({
    topology: {
      connection,
      exchanges,
      replyQueue: {
        name: 'reply-queue'
      }
    }
  })

  const mq2 = new Mq({
    topology: {
      connection,
      exchanges,
      queues: [{ name: 'my-request-queue', exclusive: true }],
      bindings: [
        {
          exchange: 'request-ex',
          target: 'my-request-queue',
          keys: ['#']
        }
      ]
    }
  })

  t.after(async () => {
    await Promise.allSettled([mq1.close(), mq2.close()])
  })

  await Promise.all([mq1.configure(), mq2.configure()])

  await mq2.handle({
    queue: 'my-request-queue',
    noAck: true,
    async handler(_message) {
      // Never replies, so the request times out
    }
  })

  let error
  try {
    await mq1.request(
      'request-ex',
      {
        routingKey: 'rkey',
        timeout: 100,
        body: Buffer.from('a')
      },
      { contentType: 'text/plain' }
    )
  } catch (err) {
    error = err
  }
  t.assert.equal(error.name, 'RequestTimeoutError')
  t.assert.equal(error.code, 'MQ_ERR_REQUEST_TIMEOUT')
})

test('handle connection error code 320', { timeout: 6000 }, async t => {
  // On error code 320, reconnection should happen immediately and findServers
  // should always be called, even though there might be urls that haven't
  // been tried yet
  let findServersCalled = 0
  const mq = new Mq({
    reconnectTime: 10e3,
    topology: {
      connection,
      exchanges: [],
      queues: [],
      bindings: []
    },
    findServers() {
      findServersCalled++
      return [connection, connection]
    }
  })

  t.after(async () => {
    await mq.close()
  })

  await mq.configure()

  // Wait at least 5 seconds to guarantee that connections can be retrieved
  // from the http api
  await sleep(5000)

  const connections = await rabbitRequest({ path: '/connections' })
  t.assert.equal(connections.length, 2)

  // The reconnect can be done before the responses arrive, so listen first
  const disconnected = Promise.all([
    once(mq.publishConnection, 'disconnect'),
    once(mq.consumeConnection, 'disconnect')
  ])
  await Promise.all(
    connections.map(conn =>
      rabbitRequest({
        method: 'DELETE',
        path: `/connections/${encodeURIComponent(conn.name)}`,
        headers: { 'X-Reason': 'Migration to new cluster' }
      })
    )
  )

  await disconnected

  // Wait for connections to reconnect, but not as long as reconnectTime
  await sleep(500)

  t.assert.ok(mq.publishConnection.isConnected())
  t.assert.ok(mq.consumeConnection.isConnected())
  t.assert.equal(findServersCalled, 4)
})

test(
  'ack after reconnect does not close the new channel',
  { timeout: 5000 },
  async t => {
    const queue = 'stale-ack-queue'
    const exchanges = [{ name: 'stale-ack-ex', type: 'topic' }]
    const publisher = new Mq({ topology: { connection, exchanges } })
    // Not exclusive: the message must survive the consumer connection closing so
    // that it is redelivered on the new channel
    const consumer = new Mq({
      topology: {
        connection,
        exchanges,
        queues: [{ name: queue }],
        bindings: [{ exchange: 'stale-ack-ex', target: queue, keys: ['#'] }]
      },
      logger: { warn() {}, error() {} }
    })

    t.after(async () => {
      await Promise.allSettled([publisher.close(), consumer.close()])
      await rabbitRequest({
        method: 'DELETE',
        path: `/queues/%2F/${queue}`
      })
    })

    await Promise.all([publisher.configure(), consumer.configure()])

    const ee = new EventEmitter()
    const reconnected = Promise.withResolvers()
    await consumer.handle({
      queue,
      async handler(message) {
        ee.emit('message', message)
        if (message.body.n === 1 && !message.fields.redelivered) {
          // Still working when the connection is replaced
          await reconnected.promise
        }
        message.ack()
      }
    })

    await Promise.all([
      once(ee, 'message'),
      publisher.publish('stale-ack-ex', { routingKey: 'a', body: { n: 1 } })
    ])

    const channelBefore = consumer.consumeChannel.channel
    consumer.consumeConnection.reconnect()
    // The unacked message is redelivered on the new channel
    const [redelivered] = await once(ee, 'message')
    t.assert.equal(redelivered.fields.redelivered, true)
    const channelAfter = consumer.consumeChannel.channel
    t.assert.notEqual(channelAfter, channelBefore)

    // The first handler now acks with a delivery tag from the old channel
    reconnected.resolve()
    await sleep(100)

    const [next] = await Promise.all([
      once(ee, 'message').then(([message]) => message),
      publisher.publish('stale-ack-ex', { routingKey: 'a', body: { n: 2 } })
    ])
    t.assert.equal(next.body.n, 2)
    t.assert.equal(consumer.consumeChannel.channel, channelAfter)
  }
)

test(
  'a channel error does not close the connection',
  { timeout: 3000 },
  async t => {
    const mq = new Mq({
      topology: {
        connection,
        exchanges: [{ name: 'channel-error-ex', type: 'topic' }]
      },
      confirm: true,
      logger: { warn() {}, error() {} }
    })
    t.after(() => mq.close())
    await mq.configure()

    const disconnects = []
    mq.on('disconnect', err => disconnects.push(err))
    const amqpConnection = mq.publishConnection.connection

    await t.assert.rejects(
      mq.publish('no-such-exchange', { routingKey: 'a', body: {} }),
      { code: 404 }
    )
    // The channel is reopened at once, on the same connection
    await mq.publish('channel-error-ex', { routingKey: 'a', body: {} })
    t.assert.equal(mq.publishConnection.connection, amqpConnection)
    t.assert.deepStrictEqual(disconnects, [])
  }
)

test(
  'messages published during a reconnect are sent',
  { timeout: 3000 },
  async t => {
    const queue = 'reconnect-publish-queue'
    const exchanges = [{ name: 'reconnect-publish-ex', type: 'topic' }]
    const publisher = new Mq({
      topology: { connection, exchanges },
      confirm: true,
      reconnectTime: 100,
      logger: { warn() {}, error() {} }
    })
    const consumer = new Mq({
      topology: {
        connection,
        exchanges,
        queues: [{ name: queue, exclusive: true }],
        bindings: [
          { exchange: 'reconnect-publish-ex', target: queue, keys: ['#'] }
        ]
      }
    })
    t.after(() => Promise.allSettled([publisher.close(), consumer.close()]))
    await Promise.all([publisher.configure(), consumer.configure()])

    const received = []
    await consumer.handle({
      queue,
      noAck: true,
      handler(message) {
        received.push(message.body.n)
      }
    })

    publisher.publishConnection.reconnect()
    t.assert.equal(publisher.publishConnection.isConnected(), false)
    await Promise.all(
      [1, 2, 3].map(n =>
        publisher.publish('reconnect-publish-ex', {
          routingKey: 'a',
          body: { n }
        })
      )
    )
    await sleep(100)
    t.assert.deepStrictEqual(received, [1, 2, 3])
  }
)

test('configure fails at once on bad credentials', async t => {
  const mq = new Mq({
    topology: { connection: { ...connection, pass: 'wrong' } },
    logger: { warn() {}, error() {} }
  })

  const start = Date.now()
  await t.assert.rejects(mq.configure(), /ACCESS.REFUSED/)
  // Neither connection may keep retrying after close()
  await mq.close()
  t.assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`)
})

test(
  'handle() on a missing queue rejects, and other handlers keep working',
  { timeout: 3000 },
  async t => {
    const queue = 'present-queue'
    const errors = []
    const mq = new Mq({
      topology: { connection, queues: [{ name: queue, exclusive: true }] },
      logger: { warn() {}, error: err => errors.push(err) }
    })
    t.after(() => mq.close())
    await mq.configure()

    await t.assert.rejects(
      mq.handle({ queue: 'missing-queue', handler() {} }),
      { code: 404 }
    )
    // While the channel is being reopened after the first
    await t.assert.rejects(
      mq.handle({ queue: 'missing-queue-2', handler() {} }),
      { code: 404 }
    )

    const received = once(mq, 'received')
    await mq.handle({
      queue,
      noAck: true,
      handler: message => mq.emit('received', message.body)
    })
    await mq.publish('', { routingKey: queue, body: { ok: true } })
    t.assert.deepStrictEqual(await received, [{ ok: true }])
    // The channel closed once for each missing queue, and not again
    await sleep(100)
    t.assert.equal(errors.length, 2)
  }
)

test(
  'messages unconfirmed when reconnect() is called are sent',
  { timeout: 3000 },
  async t => {
    const queue = 'reconnect-unconfirmed-queue'
    const mq = new Mq({
      topology: { connection, queues: [{ name: queue, exclusive: true }] },
      confirm: true,
      reconnectTime: 100,
      logger: { warn() {}, error() {} }
    })
    t.after(() => mq.close())
    await mq.configure()

    const received = []
    await mq.handle({
      queue,
      noAck: true,
      handler: message => received.push(message.body.n)
    })

    const published = [1, 2, 3].map(n =>
      mq.publish('', { routingKey: queue, body: { n } })
    )
    await sleep(0)
    mq.publishConnection.reconnect()
    await Promise.all(published)
    await sleep(100)
    // Sent again after the reconnect; any the broker had are duplicates
    t.assert.deepStrictEqual([...new Set(received)].sort(), [1, 2, 3])
  }
)

test(
  'large messages are published with backpressure',
  { timeout: 30000 },
  async t => {
    const queue = 'large-messages-queue'
    const mq = new Mq({
      topology: { connection, queues: [{ name: queue, exclusive: true }] },
      confirm: true,
      logger: { warn() {}, error() {} }
    })
    t.after(() => mq.close())
    await mq.configure()

    let received = 0
    await mq.handle({
      queue,
      noAck: true,
      handler() {
        received++
      }
    })

    const body = Buffer.alloc(256 * 1024)
    const results = await Promise.all(
      Array.from({ length: 800 }, () =>
        mq.publish(
          '',
          { routingKey: queue, body },
          { contentType: 'application/octet-stream', timeout: 30000 }
        )
      )
    )
    // The channel was full at some point, and drained
    t.assert.ok(results.includes(false))
    while (received < 800) {
      await sleep(50)
    }
  }
)
