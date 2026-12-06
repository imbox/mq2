'use strict'

const { IllegalOperationError } = require('amqplib')
const { EventEmitter } = require('node:events')
const Queue = require('./queue')
const { closeQuietly, emitSafely } = require('./utils')

const MAX_MESSAGES_PER_BATCH = 1000

// Channel close codes caused by a request, e.g. publishing to an exchange that
// does not exist. The messages unconfirmed when the channel closed with one of
// these are rejected rather than sent again, since the one that caused it
// would only close the next channel too.
const IRRECOVERABLE_CODES = new Set([403, 404, 406])

function noop() {}

/**
 * An AMQP channel on a Connection that survives reconnects: the setup
 * function and all consumers are run again on every new channel, and messages
 * published while there is no channel are queued until there is one.
 *
 * A channel the broker closes, e.g. after a publish to an exchange that does
 * not exist, is opened again on the same connection. The connection is fine,
 * and the other channel on it keeps working.
 *
 * Events:
 * - `connect`: a channel is open and set up, also after every reopen
 * - `disconnect`: the channel was lost, or opening one failed; it is reopened
 * - `error` (err): why a channel was lost or could not open, or the error of
 *   a consumer callback
 * - `close`: close() was called
 */
class Channel extends EventEmitter {
  #connection
  #confirm
  #setup
  #reopenDelay
  #channel = null
  #settingUp = null
  // The open in progress, if any
  #opening = null
  #closed = false
  // Set after an immediate reopen, so that a channel that keeps failing waits
  // reopenDelay between tries
  #retrying = false
  #reopenTimer = null
  #queue = new Queue()
  // Messages sent on the current channel that the broker has not confirmed,
  // in publish order
  #unconfirmed = new Set()
  #hasRoom = true
  #working = false
  #consumers = []
  // The channel each message was delivered on, since a delivery tag means
  // nothing on any other channel
  #deliveredOn = new WeakMap()

  constructor(connection, { confirm = false, setup, reopenDelay = 1e3 } = {}) {
    super()
    this.#connection = connection
    this.#confirm = confirm
    this.#setup = setup
    this.#reopenDelay = reopenDelay

    // First, so that a listener that throws cannot keep the channel closed
    connection.prependListener('connect', this.#onConnect)
    connection.prependListener('disconnect', this.#onDisconnect)
    if (connection.connection) {
      this.#open(connection.connection)
    }
  }

  /** Messages published but not yet confirmed by the broker */
  get unconfirmedCount() {
    return this.#unconfirmed.size
  }

  /** Messages waiting for a channel */
  get queueLength() {
    return this.#queue.length
  }

  /** The current amqplib channel, or null while there is none */
  get channel() {
    return this.#channel
  }

  /**
   * Publish when there is a channel. Resolves when sent, or with confirm when
   * the broker has confirmed it. Rejects after options.timeout ms, when the
   * broker nacks it, or when the channel is closed.
   */
  publish(exchange, routingKey, content, options = {}) {
    return this.#enqueue({ exchange, routingKey, content }, options)
  }

  sendToQueue(queue, content, options = {}) {
    return this.#enqueue({ exchange: '', routingKey: queue, content }, options)
  }

  /**
   * Consume from a queue, on this channel and every channel after it. If the
   * broker cancels the consumer, e.g. when the queue is deleted, it is started
   * again.
   *
   * If the broker refuses the consumer on the open channel, or the one being
   * opened, e.g. because the queue does not exist, this rejects and the
   * consumer is dropped: on the next channel it would only fail the same way
   * and close that channel too. Without a connection this resolves at once,
   * and the consumer starts when there is a channel.
   */
  async consume(queue, onMessage, { prefetch, ...options } = {}) {
    const consumer = {
      queue,
      onMessage,
      prefetch,
      options,
      channel: null,
      consumerTag: null
    }
    this.#consumers.push(consumer)

    try {
      if (this.#opening) {
        // An open in progress starts every consumer, this one too
        await this.#opening
      } else if (
        !this.#channel &&
        this.#connection.connection &&
        !this.#closed
      ) {
        // A reopen is due, and starts it
        await this.#nextOpen()
      }
      if (consumer.refusedWith) {
        throw consumer.refusedWith
      }
      if (this.#channel) {
        await this.#startConsumer(consumer, this.#channel)
      }
    } catch (err) {
      if (err.code === undefined) {
        // Not refused by the broker: the channel closed for another reason,
        // e.g. another consumer's missing queue. It starts on the next one.
        return { consumerTag: null }
      }
      this.#consumers = this.#consumers.filter(c => c !== consumer)
      if (this.#reopenTimer) {
        // The channel failed because of this consumer, which is gone now, so
        // the next try need not back off
        clearTimeout(this.#reopenTimer)
        this.#reopenTimer = null
        this.#retrying = false
        this.#reopenLater()
      }
      throw err
    }
    return { consumerTag: consumer.consumerTag }
  }

  /** Cancel all consumers; they are not started again on reconnect */
  async cancelAll() {
    const consumers = this.#consumers
    this.#consumers = []
    const channel = this.#channel
    if (!channel) {
      return
    }
    await Promise.all(
      consumers
        .filter(c => c.channel === channel && c.consumerTag)
        .map(c => channel.cancel(c.consumerTag))
    )
  }

  ack(message, allUpTo) {
    this.#onDeliveryChannel(message)?.ack(message, allUpTo)
  }

  nack(message, allUpTo, requeue) {
    this.#onDeliveryChannel(message)?.nack(message, allUpTo, requeue)
  }

  async deleteQueue(queue, options) {
    if (!this.#channel) {
      throw new Error('Not connected')
    }
    return this.#channel.deleteQueue(queue, options)
  }

  /** Close the channel and reject every message not yet sent or confirmed */
  async close() {
    if (this.#closed) {
      return
    }
    this.#closed = true
    clearTimeout(this.#reopenTimer)
    this.#reopenTimer = null
    this.#connection.off('connect', this.#onConnect)
    this.#connection.off('disconnect', this.#onDisconnect)

    const err = new Error('Channel closed')
    for (const message of [...this.#queue.clear(), ...this.#unconfirmed]) {
      this.#settle(message, err)
    }
    this.#unconfirmed.clear()

    const channel = this.#channel
    this.#channel = null
    this.#settingUp = null
    if (channel) {
      await closeQuietly(channel)
    }
    this.emit('close')
  }

  // Resolves when the next open is done, whether it worked or not
  async #nextOpen() {
    await new Promise(resolve => {
      const events = ['connect', 'disconnect', 'close']
      const done = () => {
        for (const event of events) {
          this.off(event, done)
        }
        resolve()
      }
      for (const event of events) {
        this.on(event, done)
      }
    })
    // After a channel lost during its setup, so that the setup has seen the
    // reason and blamed a consumer if one caused it
    await this.#opening
  }

  #onConnect = ({ connection }) => {
    this.#open(connection)
  }

  #onDisconnect = () => {
    // Usually the channel has closed already. Not after Connection#reconnect(),
    // which closes the connection without waiting for it
    if (this.#channel) {
      this.#detach()
    }
    // The connect that follows opens a new channel
    clearTimeout(this.#reopenTimer)
    this.#reopenTimer = null
    this.#retrying = false
  }

  /**
   * Stop using the current channel. Its unconfirmed messages are sent again
   * on the next one, since the broker may not have them, unless err says that
   * a request closed the channel. A message the broker did have may thus be
   * delivered twice: confirm gives at least once, not exactly once.
   */
  #detach(err) {
    this.#channel = null
    this.#settingUp = null

    const unconfirmed = [...this.#unconfirmed]
    this.#unconfirmed.clear()
    if (err && IRRECOVERABLE_CODES.has(err.code)) {
      for (const message of unconfirmed) {
        this.#settle(message, err)
      }
    } else {
      this.#queue.prepend(unconfirmed)
    }
    emitSafely(this, 'disconnect')
  }

  #onDeliveryChannel(message) {
    const deliveryChannel = this.#deliveredOn.get(message)
    if (deliveryChannel && deliveryChannel !== this.#channel) {
      // The delivery tag is unknown on the current channel: the broker would
      // close it with 406, or the tag would settle another message. The
      // broker requeued this message when its channel closed.
      return null
    }
    return this.#channel
  }

  async #open(connection) {
    if (this.#closed) {
      return
    }
    // Does not reject: #openOn reports its failures as events
    const opening = this.#openOn(connection)
    this.#opening = opening
    await opening
    if (this.#opening === opening) {
      this.#opening = null
    }

    // Covers every way the open can fail, including the broker closing the
    // channel during a setup that did not notice. A connection that is gone
    // is left to its successor, which opens a channel when it connects.
    if (
      !this.#channel &&
      !this.#closed &&
      this.#connection.connection === connection
    ) {
      this.#reopenLater()
    }
  }

  async #openOn(connection) {
    let channel
    try {
      channel = this.#confirm
        ? await connection.createConfirmChannel()
        : await connection.createChannel()
    } catch (err) {
      if (this.#connection.connection === connection) {
        emitSafely(this, 'error', err)
        emitSafely(this, 'disconnect')
      }
      return
    }
    if (this.#closed || this.#connection.connection !== connection) {
      closeQuietly(channel)
      return
    }

    this.#channel = channel
    this.#hasRoom = true
    // Without a listener, amqplib takes the whole connection down on a
    // channel error
    let closeErr = null
    channel.on('error', err => {
      closeErr = err
      // A channel already replaced, e.g. after Connection#reconnect(), may
      // still close with an error; it no longer matters
      if (this.#channel === channel) {
        emitSafely(this, 'error', err)
      }
    })
    // Before amqplib's own listener, which reports the unconfirmed messages
    // as lost: #detach decides what happens to them
    channel.prependListener('close', () => {
      if (this.#channel === channel) {
        this.#detach(closeErr)
        // Also when the setup is still running, as it may never notice
        this.#reopenLater()
      }
    })
    channel.on('drain', () => {
      if (this.#channel === channel) {
        this.#hasRoom = true
        this.#startWorker()
      }
    })

    const settingUp = (async () => {
      if (this.#setup) {
        await this.#setup(channel)
      }
      await Promise.all(
        this.#consumers.map(c =>
          this.#startConsumer(c, channel).catch(err => {
            if (err.code !== undefined) {
              // For consume() if it waits for this open
              c.refusedWith = err
            }
            throw err
          })
        )
      )
    })()
    this.#settingUp = settingUp

    try {
      await settingUp
    } catch (err) {
      // Unless the broker closed the channel, which detached it already
      if (this.#channel === channel) {
        this.#detach()
        closeQuietly(channel)
        emitSafely(this, 'error', err)
      }
      return
    } finally {
      if (this.#settingUp === settingUp) {
        this.#settingUp = null
      }
    }

    if (this.#channel !== channel) {
      // Closed while setting up
      return
    }
    this.#retrying = false
    this.#startWorker()
    emitSafely(this, 'connect')
  }

  #reopenLater() {
    if (this.#reopenTimer) {
      // Already scheduled, e.g. by the close of a channel whose setup then
      // failed
      return
    }
    const delay = this.#retrying ? this.#reopenDelay : 0
    this.#retrying = true
    this.#reopenTimer = setTimeout(() => {
      this.#reopenTimer = null
      const connection = this.#connection.connection
      if (connection && !this.#channel && !this.#closed) {
        this.#open(connection)
      }
    }, delay)
  }

  async #startConsumer(consumer, channel) {
    if (
      channel !== this.#channel ||
      consumer.channel === channel ||
      !this.#consumers.includes(consumer)
    ) {
      // A setup still running on a replaced channel must not take the
      // consumer from the current one
      return
    }
    consumer.channel = channel
    consumer.consumerTag = null

    // Not awaited: amqplib sends methods in order, so the prefetch applies to
    // this consumer even if another consumer starts meanwhile
    if (typeof consumer.prefetch === 'number') {
      channel.prefetch(consumer.prefetch).catch(noop)
    }
    const { consumerTag } = await channel.consume(
      consumer.queue,
      msg => this.#onDelivery(consumer, channel, msg),
      consumer.options
    )
    if (consumer.channel !== channel || !this.#consumers.includes(consumer)) {
      // Started on a channel that was replaced meanwhile, e.g. after
      // Connection#reconnect(), whose connection closes without waiting for
      // it; or cancelAll() was called. The tag must not replace the one on
      // the current channel. If the channel is gone, so is the consumer.
      await channel.cancel(consumerTag).catch(noop)
      return
    }
    consumer.consumerTag = consumerTag
  }

  #onDelivery(consumer, channel, msg) {
    if (msg === null) {
      // Cancelled by the broker, e.g. the queue was deleted. Start again; if
      // the queue is gone the channel closes and is reopened with the setup.
      consumer.channel = null
      // A failure closes the channel, whose error is reported
      this.#startConsumer(consumer, channel).catch(noop)
      return
    }

    this.#deliveredOn.set(msg, channel)
    try {
      const result = consumer.onMessage(msg)
      if (typeof result?.catch === 'function') {
        result.catch(err => emitSafely(this, 'error', err))
      }
    } catch (err) {
      emitSafely(this, 'error', err)
    }
  }

  #enqueue(target, { timeout, ...options }) {
    if (this.#closed) {
      return Promise.reject(new Error('Channel closed'))
    }

    return new Promise((resolve, reject) => {
      const message = {
        ...target,
        options,
        resolve,
        reject,
        timer: null,
        done: false
      }
      if (timeout) {
        message.timer = setTimeout(() => {
          this.#unconfirmed.delete(message)
          this.#settle(message, new Error('timeout'))
          // Messages time out in about the order they were queued, so dropping
          // settled ones from the front keeps the queue short without
          // searching it. Any others are skipped when sending.
          while (this.#queue.peek()?.done) {
            this.#queue.shift()
          }
        }, timeout)
      }
      this.#queue.push(message)
      this.#startWorker()
    })
  }

  #settle(message, err, result) {
    if (message.done) {
      return
    }
    message.done = true
    clearTimeout(message.timer)
    if (err) {
      message.reject(err)
    } else {
      message.resolve(result)
    }
  }

  #startWorker() {
    if (!this.#working) {
      this.#working = true
      this.#publishQueued()
    }
  }

  #canSend(channel) {
    return (
      channel !== null &&
      this.#channel === channel &&
      !this.#settingUp &&
      this.#hasRoom &&
      this.#queue.length > 0
    )
  }

  // Sends queued messages in batches so as not to starve the event loop
  #publishQueued() {
    const channel = this.#channel
    let sendsLeft = MAX_MESSAGES_PER_BATCH
    while (this.#canSend(channel) && sendsLeft-- > 0) {
      const message = this.#queue.shift()
      if (message.done) {
        // Timed out while queued
        continue
      }
      try {
        this.#send(channel, message)
      } catch (err) {
        this.#unconfirmed.delete(message)
        if (err instanceof IllegalOperationError) {
          // The channel is closing, e.g. after a protocol error. The message
          // waits for the next channel, which its close opens.
          this.#queue.prepend([message])
          break
        }
        // E.g. a header amqplib cannot encode. Rejected, since it would fail
        // again on every try and hold up the messages behind it
        this.#settle(message, err)
      }
    }

    if (this.#canSend(channel)) {
      setImmediate(() => this.#publishQueued())
    } else {
      this.#working = false
    }
  }

  #send(channel, message) {
    const { exchange, routingKey, content, options } = message
    if (!this.#confirm) {
      this.#hasRoom = channel.publish(exchange, routingKey, content, options)
      this.#settle(message, null, this.#hasRoom)
      return
    }

    this.#unconfirmed.add(message)
    const hasRoom = channel.publish(
      exchange,
      routingKey,
      content,
      options,
      err => {
        // Ignored if it timed out, or if this channel was detached: the
        // message was then rejected, or queued again and maybe sent on another
        // channel, whose confirm is the one that counts
        if (this.#channel === channel && this.#unconfirmed.delete(message)) {
          this.#settle(message, err, hasRoom)
        }
      }
    )
    this.#hasRoom = hasRoom
  }
}

module.exports = Channel
