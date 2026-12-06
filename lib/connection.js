'use strict'

const amqp = require('amqplib')
const { EventEmitter } = require('node:events')
const Channel = require('./channel')
const { closeQuietly, emitSafely } = require('./utils')

function noop() {}

/**
 * One AMQP connection that keeps reconnecting until it is closed.
 *
 * Events:
 * - `connect` ({ connection, url }): connected, also after every reconnect
 * - `disconnect` ({ err }): the connection was lost; a reconnect follows
 * - `connectFailed` ({ err, url }): a connect attempt failed; it is retried
 * - `blocked` ({ reason }) and `unblocked`: the broker is low on resources
 * - `close`: close() is done
 */
class Connection extends EventEmitter {
  #url
  #findServers
  #connectionOptions
  #heartbeat
  #reconnectTime
  #urls = null
  #urlIndex = 0
  #current = null
  #connecting = null
  #wait = null
  #closed = false
  #channels = new Set()

  constructor(
    url,
    { connectionOptions, findServers, heartbeat = 10, reconnectTime } = {}
  ) {
    super()
    // Every channel listens for connect/disconnect
    this.setMaxListeners(0)
    this.#url = url
    this.#findServers = findServers
    this.#connectionOptions = connectionOptions
    // In seconds, as amqplib takes it
    this.#heartbeat = heartbeat
    // In ms
    this.#reconnectTime = reconnectTime ?? heartbeat * 1e3
  }

  /** The current amqplib connection, or null while disconnected */
  get connection() {
    return this.#current
  }

  isConnected() {
    return this.#current !== null
  }

  /**
   * Start connecting and wait for the first connection. Even if this times
   * out, reconnect attempts continue in the background. Fails at once if the
   * broker refuses the credentials, since retrying will not help.
   */
  async connect({ timeout } = {}) {
    if (this.#closed) {
      throw new Error('Connection closed')
    }
    this.#startConnecting()
    if (this.#current) {
      return
    }

    const { promise, resolve, reject } = Promise.withResolvers()
    const onConnectFailed = ({ err }) => {
      if (err.message.includes('ACCESS-REFUSED')) {
        reject(err)
      }
    }
    const onClose = () => reject(new Error('Connection closed'))
    const timer =
      timeout && setTimeout(() => reject(new Error('connect timeout')), timeout)
    // First, so that a listener that throws cannot keep this waiting
    this.prependOnceListener('connect', resolve)
    this.prependListener('connectFailed', onConnectFailed)
    this.prependOnceListener('close', onClose)
    try {
      await promise
    } finally {
      clearTimeout(timer)
      this.off('connect', resolve)
      this.off('connectFailed', onConnectFailed)
      this.off('close', onClose)
    }
  }

  createChannel(options) {
    const channel = new Channel(this, options)
    this.#channels.add(channel)
    channel.once('close', () => this.#channels.delete(channel))
    return channel
  }

  /**
   * Find servers again on the next connect, instead of trying the remaining
   * cached ones. Used to stop connecting to decommissioned servers.
   */
  forgetServers() {
    this.#urls = null
  }

  /**
   * Reconnect now: close the current connection and connect again, or skip
   * the wait before the next attempt if disconnected.
   */
  reconnect() {
    if (this.#closed) {
      throw new Error('cannot reconnect after close')
    }

    const current = this.#current
    if (current) {
      this.#current = null
      this.#discard(current)
      emitSafely(this, 'disconnect', { err: new Error('forced reconnect') })
      this.#startConnecting()
    } else {
      this.#wait?.skip()
    }
  }

  async close() {
    if (this.#closed) {
      return
    }
    this.#closed = true
    this.#wait?.skip()

    // Not waiting for a connect attempt in progress, which can take as long as
    // findServers does: it discards its connection when it sees #closed
    await Promise.allSettled([...this.#channels].map(c => c.close()))
    this.#channels.clear()

    const current = this.#current
    this.#current = null
    if (current) {
      await this.#discard(current)
    }
    this.emit('close')
  }

  // Close a connection on purpose: no events from it, so no disconnect and no
  // reconnect
  #discard(connection) {
    connection.removeAllListeners()
    // amqplib emits 'error' without a listener as an uncaught exception
    connection.on('error', noop)
    return closeQuietly(connection)
  }

  #startConnecting() {
    if (!this.#connecting && !this.#current && !this.#closed) {
      this.#connecting = this.#connectLoop().finally(() => {
        this.#connecting = null
      })
    }
  }

  async #connectLoop() {
    while (!this.#closed && !this.#current) {
      let url
      let connection
      try {
        url = await this.#nextUrl()
        if (this.#closed) {
          return
        }
        connection = await amqp.connect(
          this.#withHeartbeat(url),
          this.#connectionOptions
        )
      } catch (err) {
        emitSafely(this, 'connectFailed', { err, url })
        if (this.#closed) {
          // close() was called during the attempt
          return
        }
        // A timed out connect has already waited long enough
        const delay =
          err.message === 'connect ETIMEDOUT' ? 0 : this.#reconnectTime
        await this.#delay(delay)
        continue
      }

      if (this.#closed) {
        await this.#discard(connection)
      } else {
        // The loop goes on if a connect listener calls reconnect()
        this.#onConnected(connection, url)
      }
    }
  }

  async #nextUrl() {
    if (!this.#urls || this.#urlIndex >= this.#urls.length) {
      this.#urlIndex = 0
      const urls = this.#findServers ? await this.#findServers() : this.#url
      this.#urls = Array.isArray(urls) ? urls : urls ? [urls] : null
    }
    if (!this.#urls || this.#urls.length === 0) {
      this.#urls = null
      throw new Error('No servers found')
    }

    // Round robin between brokers
    return this.#urls[this.#urlIndex++]
  }

  #withHeartbeat(url) {
    if (typeof url === 'string') {
      const u = new URL(url)
      if (!u.searchParams.get('heartbeat')) {
        u.searchParams.set('heartbeat', `${this.#heartbeat}`)
      }
      return u.toString()
    }
    return { ...url, heartbeat: url.heartbeat ?? this.#heartbeat }
  }

  #onConnected(connection, url) {
    this.#current = connection
    connection.on('blocked', reason => emitSafely(this, 'blocked', { reason }))
    connection.on('unblocked', () => emitSafely(this, 'unblocked'))
    // 'close' carries the error, except after a protocol error, e.g. an
    // unexpected frame, which only 'error' carries
    let lastErr = null
    connection.on('error', err => {
      lastErr = err
    })
    connection.on('close', err => {
      this.#current = null
      if (this.#closed) {
        // Lost while close() was closing the channels
        return
      }
      // Scheduled before the event, so that a listener calling reconnect()
      // can skip the wait
      this.#reconnectLater()
      // Neither has an error when the broker closes the connection with
      // reply-success
      emitSafely(this, 'disconnect', {
        err: err ?? lastErr ?? new Error('Connection closed')
      })
    })
    emitSafely(this, 'connect', { connection, url })
  }

  async #reconnectLater() {
    await this.#delay(this.#reconnectTime)
    this.#startConnecting()
  }

  // A wait that reconnect() and close() can cut short
  #delay(ms) {
    // There is one wait at most. One already running is the wait after a
    // disconnect, and connect() has started connecting since; ending it lets
    // close() find the new one.
    this.#wait?.skip()
    return new Promise(resolve => {
      const wait = {
        skip: () => {
          clearTimeout(timer)
          if (this.#wait === wait) {
            this.#wait = null
          }
          resolve()
        }
      }
      const timer = setTimeout(wait.skip, ms)
      this.#wait = wait
    })
  }
}

module.exports = Connection
