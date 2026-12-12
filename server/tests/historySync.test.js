import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHistorySyncTracker } from '../src/util/historySync.js'

const clock = (start = 1_000_000) => {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

test('no sync yet gives no snapshot', () => {
  assert.equal(createHistorySyncTracker().snapshot(), null)
})

test('chunks add up and keep the last reported progress', () => {
  const c = clock()
  const tracker = createHistorySyncTracker({ quietMs: 1000, now: c.now })
  tracker.record({ chats: [1, 2], contacts: [1], messages: [1, 2, 3], progress: 10 })
  c.advance(100)
  tracker.record({ chats: [3], messages: [4], progress: null })
  const s = tracker.snapshot()
  assert.equal(s.active, true)
  assert.equal(s.chats, 3)
  assert.equal(s.contacts, 1)
  assert.equal(s.messages, 4)
  assert.equal(s.chunks, 2)
  assert.equal(s.progress, 10)
})

test('a sync is over at 100 percent', () => {
  const tracker = createHistorySyncTracker({ quietMs: 1000, now: clock().now })
  tracker.record({ messages: [1], progress: 100 })
  assert.equal(tracker.snapshot().active, false)
})

test('a sync is over once chunks stop arriving', () => {
  const c = clock()
  const tracker = createHistorySyncTracker({ quietMs: 1000, now: c.now })
  tracker.record({ messages: [1], progress: 40 })
  c.advance(999)
  assert.equal(tracker.snapshot().active, true)
  c.advance(1)
  assert.equal(tracker.snapshot().active, false)
})

test('a chunk after a quiet gap starts a fresh count', () => {
  const c = clock()
  const tracker = createHistorySyncTracker({ quietMs: 1000, now: c.now })
  tracker.record({ messages: [1, 2, 3], progress: 100 })
  c.advance(10)
  tracker.record({ messages: [1], progress: 5 })
  const s = tracker.snapshot()
  assert.equal(s.messages, 1)
  assert.equal(s.progress, 5)
  assert.equal(s.active, true)
})
