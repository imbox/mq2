'use strict'

/**
 * A first in, first out queue whose shift() is O(1) on average, so draining a
 * long queue, e.g. one that grew while disconnected, takes linear time.
 */
class Queue {
  #items = []
  #head = 0

  get length() {
    return this.#items.length - this.#head
  }

  peek() {
    return this.#items[this.#head]
  }

  push(item) {
    this.#items.push(item)
  }

  shift() {
    const item = this.#items[this.#head]
    this.#items[this.#head++] = undefined
    if (this.#head === this.#items.length) {
      // Empty, which is the usual case when publishing while connected
      this.#items.length = 0
      this.#head = 0
    } else if (this.#head >= 1024 && this.#head * 2 >= this.#items.length) {
      // Drop the used slots once they are half the array, so each shift costs
      // O(1) on average and memory is freed as a long queue drains
      this.#items = this.#items.slice(this.#head)
      this.#head = 0
    }
    return item
  }

  /** Put items first, in their order */
  prepend(items) {
    if (items.length > 0) {
      this.#items = [...items, ...this.#items.slice(this.#head)]
      this.#head = 0
    }
  }

  /** Remove and return every item */
  clear() {
    const items = this.#items.slice(this.#head)
    this.#items = []
    this.#head = 0
    return items
  }
}

module.exports = Queue
