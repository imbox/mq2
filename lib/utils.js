'use strict'

const { once } = require('node:events')

module.exports = {
  /**
   * Close an amqplib connection or channel, ignoring errors. amqplib resolves
   * close() on the broker's reply, which never comes if the connection dies
   * first, while its 'close' event comes either way.
   */
  async closeQuietly(target) {
    try {
      await Promise.race([target.close(), once(target, 'close')])
    } catch {
      // Closed already, or the connection failed while closing
    }
  },

  /**
   * Emit from code that must carry on after the listeners, such as a reconnect
   * loop or an amqplib callback. A listener that throws, or an 'error' without
   * a listener, is rethrown on its own as an uncaught exception, as a throw
   * from any other callback is, instead of breaking that code.
   */
  emitSafely(emitter, event, ...args) {
    try {
      emitter.emit(event, ...args)
    } catch (err) {
      process.nextTick(() => {
        throw err
      })
    }
  },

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
  }
}
