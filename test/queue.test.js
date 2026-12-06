'use strict'
const { test } = require('node:test')
const Queue = require('../lib/queue')

test('queue keeps first in, first out order', t => {
  const queue = new Queue()
  for (let i = 0; i < 10; i++) {
    queue.push(i)
  }
  const shifted = [queue.shift(), queue.shift(), queue.shift()]
  t.assert.deepStrictEqual(shifted, [0, 1, 2])
  t.assert.equal(queue.length, 7)
  t.assert.equal(queue.peek(), 3)

  queue.prepend(['a', 'b'])
  t.assert.equal(queue.length, 9)
  t.assert.deepStrictEqual(queue.clear(), ['a', 'b', 3, 4, 5, 6, 7, 8, 9])
  t.assert.equal(queue.length, 0)
  t.assert.equal(queue.shift(), undefined)
})

test('queue drops used slots as a long queue drains', t => {
  const queue = new Queue()
  for (let i = 0; i < 5000; i++) {
    queue.push(i)
  }
  for (let i = 0; i < 3000; i++) {
    t.assert.equal(queue.shift(), i)
  }
  t.assert.equal(queue.length, 2000)
  t.assert.equal(queue.peek(), 3000)
  queue.push(5000)
  t.assert.deepStrictEqual(queue.clear().slice(-2), [4999, 5000])
})
