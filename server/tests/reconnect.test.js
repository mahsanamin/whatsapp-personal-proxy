import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DISCONNECT_ACTIONS, disconnectAction, retryDelay } from '../src/util/reconnectPolicy.js'
import { createConnectionSupervisor, connectionHealth, RECONNECT_AFTER_MS, EXIT_AFTER_MS } from '../src/util/connectionSupervisor.js'
import { createConnectionGate } from '../src/util/connectionGate.js'

const MIN = 60_000

test('only loggedOut clears the session; every other code retries', () => {
  assert.equal(disconnectAction(401).action, 'clear')
  for (const code of Object.keys(DISCONNECT_ACTIONS).map(Number).filter(c => c !== 401)) {
    assert.equal(disconnectAction(code).action, 'retry', `code ${code}`)
  }
})

test('403 forbidden keeps retrying, slowly, up to 30 minutes apart', () => {
  const decision = disconnectAction(403)
  assert.deepEqual(decision, { code: 403, name: 'forbidden', action: 'retry', backoff: 'slow' })
  assert.deepEqual([0, 1, 2, 3, 10].map(n => retryDelay(decision.backoff, n)), [5 * MIN, 10 * MIN, 20 * MIN, 30 * MIN, 30 * MIN])
})

test('503 and an unknown or missing code retry on the normal backoff', () => {
  assert.equal(disconnectAction(503).backoff, 'normal')
  assert.deepEqual(disconnectAction(undefined), { code: null, name: 'unknown', action: 'retry', backoff: 'normal' })
  assert.equal(disconnectAction(999).action, 'retry')
  assert.deepEqual([0, 1, 5, 6, 100].map(n => retryDelay('normal', n)), [1000, 2000, 32_000, 60_000, 60_000])
})

test('connectionReplaced backs off slowly so two clients do not kick each other off', () => {
  assert.equal(disconnectAction(440).backoff, 'slow')
})

// Walk the supervisor minute by minute from t=0.
function run(supervisor, minutes, state) {
  const actions = []
  for (let m = 0; m <= minutes; m++) {
    actions.push(supervisor.tick({ now: m * MIN, ...state(m) }).action)
  }
  return actions
}

const linkedDown = { linked: true, pairing: false, open: false, attemptInProgress: false }

test('a stale-token retry is replaced by the supervisor', () => {
  const gate = createConnectionGate({ setTimer: () => 1, clearTimer: () => {} })
  const old = gate.begin()
  gate.begin()
  // The close handler of a superseded attempt: nothing scheduled, nothing pending.
  assert.equal(gate.retryLater(old, 1000, () => {}), false)
  assert.equal(gate.hasPending(), false)

  const supervisor = createConnectionSupervisor()
  const actions = run(supervisor, 5, () => ({ ...linkedDown, attemptInProgress: gate.hasPending() }))
  assert.deepEqual(actions, ['none', 'none', 'none', 'none', 'none', 'reconnect'])
})

test('the supervisor leaves an attempt in flight alone', () => {
  const supervisor = createConnectionSupervisor()
  const actions = run(supervisor, 10, () => ({ ...linkedDown, attemptInProgress: true }))
  assert.ok(!actions.includes('reconnect'))
})

test('the process exits after the hard limit when linked, even with a retry pending', () => {
  const supervisor = createConnectionSupervisor()
  const actions = run(supervisor, 20, m => ({ ...linkedDown, attemptInProgress: m % 2 === 0 }))
  assert.equal(actions.at(-1), 'exit')
  assert.equal(actions.indexOf('exit'), EXIT_AFTER_MS / MIN)
  assert.ok(actions.indexOf('reconnect') >= RECONNECT_AFTER_MS / MIN)
})

test('never exits while unlinked or pairing', () => {
  for (const state of [{ linked: false, pairing: true }, { linked: false, pairing: false }, { linked: true, pairing: true }]) {
    const supervisor = createConnectionSupervisor()
    const actions = run(supervisor, 120, () => ({ ...linkedDown, ...state }))
    assert.ok(actions.every(a => a === 'none'), JSON.stringify(state))
  }
})

test('a phone linked after hours of QR codes gets the full grace period', () => {
  const supervisor = createConnectionSupervisor()
  // Unlinked for 3 hours, then linked and syncing.
  const actions = run(supervisor, 180 + 19, m => (m < 180 ? { ...linkedDown, linked: false, pairing: true } : linkedDown))
  assert.ok(!actions.includes('exit'))
})

test('opening resets the clock', () => {
  const supervisor = createConnectionSupervisor()
  const actions = run(supervisor, 30, m => ({ ...linkedDown, open: m === 15 }))
  assert.ok(!actions.includes('exit'))
})

test('health counts down time from the last open, not the last status change', () => {
  const now = Date.parse('2026-12-04T10:00:00Z')
  assert.deepEqual(
    connectionHealth({ status: 'connecting', statusSince: now - 5000, downSince: now - 600_000, now }),
    { wa_since: '2026-12-04T09:59:55.000Z', wa_down_seconds: 600 },
  )
  assert.equal(connectionHealth({ status: 'open', statusSince: now, downSince: null, now }).wa_down_seconds, 0)
})

test('the close-code table matches the installed Baileys DisconnectReason', async () => {
  const { DisconnectReason } = await import('@whiskeysockets/baileys')
  // A TypeScript numeric enum maps both ways; keep the name -> code half.
  const reasons = Object.entries(DisconnectReason).filter(([, code]) => typeof code === 'number')
  assert.ok(reasons.length >= 10, 'DisconnectReason is missing or empty')
  for (const [name, code] of reasons) {
    assert.ok(DISCONNECT_ACTIONS[code], `close code ${code} (${name}) has no entry, so it falls back to "unknown"`)
  }
  // Only the code Baileys uses for "the phone unlinked this device" may clear it.
  for (const [code, entry] of Object.entries(DISCONNECT_ACTIONS)) {
    if (entry.action === 'clear') assert.equal(Number(code), DisconnectReason.loggedOut)
  }
  assert.equal(DISCONNECT_ACTIONS[DisconnectReason.loggedOut].action, 'clear')
})
