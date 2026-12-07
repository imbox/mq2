'use strict'
const { test } = require('node:test')
const { setImmediate, setTimeout } = require('node:timers/promises')
const { EventEmitter, once } = require('node:events')
const proxyquire = require('proxyquire')

class FakeAmqpChannel extends EventEmitter {
  async close() {
    this.emit('close')
  }
}

class FakeAmqpConnection extends EventEmitter {
  closed = false

  async createChannel() {
    return new FakeAmqpChannel()
  }

  async close() {
    this.closed = true
    this.emit('close')
  }
}

// failures: errors that the next connect attempts fail with, in turn
// gate: a promise that connect attempts wait for
function setup({ failures = [], gate } = {}) {
  const connections = []
  const urls = []
  const Connection = proxyquire('../lib/connection', {
    amqplib: {
      connect: async url => {
        urls.push(url)
        await gate
        const failure = failures.shift()
        if (failure) {
          throw failure
        }
        const connection = new FakeAmqpConnection()
        connections.push(connection)
        return connection
      }
    }
  })
  return { Connection, connections, urls }
}

test('a connection closed without an error reports one and reconnects', async t => {
  const { Connection, connections } = setup()
  const conn = new Connection('amqp://localhost', { reconnectTime: 0 })
  await conn.connect()

  const disconnected = once(conn, 'disconnect')
  connections[0].emit('close')
  const [{ err }] = await disconnected
  t.assert.ok(err instanceof Error)

  await once(conn, 'connect')
  t.assert.equal(conn.connection, connections[1])
  await conn.close()
})

test('servers from findServers are tried in turn, with the heartbeat', async t => {
  const { Connection, connections, urls } = setup()
  const conn = new Connection(undefined, {
    heartbeat: 5,
    reconnectTime: 0,
    findServers: () => [{ hostname: 'a' }, { hostname: 'b' }]
  })
  await conn.connect()
  connections[0].emit('close', new Error('lost'))
  await once(conn, 'connect')

  t.assert.deepStrictEqual(urls, [
    { hostname: 'a', heartbeat: 5 },
    { hostname: 'b', heartbeat: 5 }
  ])
  await conn.close()
})

test('a protocol error closes the connection with that error', async t => {
  const { Connection, connections } = setup()
  const conn = new Connection('amqp://localhost', { reconnectTime: 0 })
  await conn.connect()

  const disconnected = once(conn, 'disconnect')
  const err = new Error('Unexpected frame on channel 0')
  connections[0].emit('error', err)
  connections[0].emit('close')
  const [event] = await disconnected
  t.assert.equal(event.err, err)
  await conn.close()
})

test('a connection lost after close does not reconnect', async t => {
  const { Connection, connections } = setup()
  const conn = new Connection('amqp://localhost', { reconnectTime: 0 })
  await conn.connect()
  conn.on('disconnect', () => t.assert.fail('disconnect after close'))

  const closing = conn.close()
  connections[0].emit('close', new Error('lost'))
  await closing
  await setTimeout(10)
  t.assert.equal(connections.length, 1)
})

test('reconnect() closes the connection and connects again at once', async t => {
  const { Connection, connections } = setup()
  const conn = new Connection('amqp://localhost', { reconnectTime: 10e3 })
  await conn.connect()

  const disconnected = once(conn, 'disconnect')
  const connected = once(conn, 'connect')
  conn.reconnect()
  const [{ err }] = await disconnected
  t.assert.equal(err.message, 'forced reconnect')
  await connected
  t.assert.equal(connections[0].closed, true)
  t.assert.equal(conn.connection, connections[1])
  await conn.close()
})

test('reconnect() while disconnected skips the wait', async () => {
  const { Connection, connections } = setup()
  const conn = new Connection('amqp://localhost', { reconnectTime: 10e3 })
  await conn.connect()

  conn.on('disconnect', () => conn.reconnect())
  const connected = once(conn, 'connect')
  connections[0].emit('close', new Error('lost'))
  await connected
  await conn.close()
})

test('forgetServers() makes the next connect find servers again', async t => {
  const { Connection, connections } = setup()
  let finds = 0
  const conn = new Connection(undefined, {
    reconnectTime: 0,
    findServers: () => {
      finds++
      return ['amqp://a', 'amqp://b']
    }
  })
  await conn.connect()
  conn.forgetServers()
  connections[0].emit('close', new Error('lost'))
  await once(conn, 'connect')
  t.assert.equal(finds, 2)
  await conn.close()
})

test('a heartbeat is added to a string url that has none', async t => {
  const { Connection, urls } = setup()
  const conn = new Connection(undefined, {
    heartbeat: 5,
    findServers: () => ['amqp://a', 'amqp://b?heartbeat=30']
  })
  await conn.connect()
  t.assert.equal(urls[0], 'amqp://a?heartbeat=5')
  await conn.close()

  const second = new Connection('amqp://b?heartbeat=30', { heartbeat: 5 })
  await second.connect()
  t.assert.equal(urls[1], 'amqp://b?heartbeat=30')
  await second.close()
})

test('connect() rejects at once when the broker refuses the credentials', async t => {
  const refused = new Error(
    'Handshake terminated by server: 403 (ACCESS-REFUSED)'
  )
  const { Connection } = setup({ failures: [refused] })
  const conn = new Connection('amqp://localhost', { reconnectTime: 10e3 })

  await t.assert.rejects(conn.connect(), refused)
  await conn.close()
})

test('connect() rejects after the timeout and keeps trying', async t => {
  const { Connection } = setup({
    failures: [new Error('connect ECONNREFUSED')]
  })
  const conn = new Connection('amqp://localhost', { reconnectTime: 30 })

  await t.assert.rejects(conn.connect({ timeout: 10 }), {
    message: 'connect timeout'
  })
  await once(conn, 'connect')
  await conn.close()
})

test('close() rejects a pending connect() and ends the wait', async t => {
  const { Connection } = setup({
    failures: [new Error('connect ECONNREFUSED')]
  })
  const conn = new Connection('amqp://localhost', { reconnectTime: 10e3 })
  const connecting = conn.connect()
  await once(conn, 'connectFailed')

  const start = Date.now()
  await conn.close()
  await t.assert.rejects(connecting, { message: 'Connection closed' })
  t.assert.ok(Date.now() - start < 100)
  await t.assert.rejects(conn.connect(), { message: 'Connection closed' })
})

test('a timed out connect is retried without waiting', async t => {
  const { Connection, urls } = setup({
    failures: [new Error('connect ETIMEDOUT')]
  })
  const conn = new Connection('amqp://localhost', { reconnectTime: 10e3 })
  await conn.connect({ timeout: 100 })
  t.assert.equal(urls.length, 2)
  await conn.close()
})

test('no servers found is a failed connect', async t => {
  const { Connection } = setup()
  let servers = []
  const conn = new Connection(undefined, {
    reconnectTime: 0,
    findServers: () => servers
  })
  const connecting = conn.connect()
  const [{ err }] = await once(conn, 'connectFailed')
  t.assert.equal(err.message, 'No servers found')

  servers = ['amqp://a']
  await connecting
  await conn.close()
})

test('reconnect() from a connect listener connects again', async t => {
  const { Connection, connections } = setup()
  const conn = new Connection('amqp://localhost', { reconnectTime: 10e3 })
  conn.once('connect', () => conn.reconnect())

  await conn.connect()
  await once(conn, 'connect')
  t.assert.equal(connections.length, 2)
  t.assert.equal(conn.connection, connections[1])
  await conn.close()
})

test('close() during a connect attempt discards its connection', async t => {
  let connected
  const { Connection, connections } = setup({
    gate: new Promise(resolve => (connected = resolve))
  })
  const conn = new Connection('amqp://localhost')
  conn.on('connect', () => t.assert.fail('connect after close'))
  const connecting = conn.connect()
  await setImmediate()

  // Does not wait for the attempt
  await conn.close()
  await t.assert.rejects(connecting, { message: 'Connection closed' })
  connected()
  await setTimeout(10)
  t.assert.equal(connections[0].closed, true)
  t.assert.equal(conn.connection, null)
})

test('a throwing connect listener does not stop the channels', async t => {
  const { Connection } = setup()
  const conn = new Connection('amqp://localhost')
  const channel = conn.createChannel()
  conn.on('connect', () => {
    throw new Error('listener failed')
  })
  // Rethrown on its own; node:test would report it as a failure
  const uncaught = []
  const listeners = process.rawListeners('uncaughtException')
  process.removeAllListeners('uncaughtException')
  process.on('uncaughtException', err => uncaught.push(err))
  t.after(() => {
    process.removeAllListeners('uncaughtException')
    for (const listener of listeners) {
      process.on('uncaughtException', listener)
    }
  })

  await conn.connect()
  await once(channel, 'connect')
  await setImmediate()
  t.assert.deepStrictEqual(
    uncaught.map(e => e.message),
    ['listener failed']
  )
  await conn.close()
})
