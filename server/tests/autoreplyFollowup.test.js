import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  ADMIN_USER: 'test', ADMIN_PASS: 'test-only-password', JWT_SECRET: 'test-only-secret-'.repeat(3),
  DB_PATH: ':memory:', LLM_GATEWAY_URL: 'http://gateway.invalid/v1', LLM_GATEWAY_API_KEY: 'fixture',
  AUTOREPLY_MIN_GAP_S: '30', AUTOREPLY_MAX_AGE_S: '180', OWNER_NAME: '',
})
const { db } = await import('../src/db/index.js')
const store = await import('../src/db/autoreply.js')
const { createAutoReplyEngine } = await import('../src/wa/autoreply.js')
const { recordSentMessage } = await import('../src/wa/client.js')
after(() => db.close())

const CHAT = '15555550101@s.whatsapp.net'
const ALIAS = '15555550201@lid'
const OTHER = '15555550102@s.whatsapp.net'
const START = Date.UTC(2026, 0, 1, 12)

beforeEach(() => {
  for (const table of ['messages', 'lid_map', 'whitelist', 'autoreply_settings', 'autoreply_rulesets',
    'autoreply_decisions', 'autoreply_contacts', 'autoreply_processed']) db.prepare('DELETE FROM ' + table).run()
  db.prepare('INSERT INTO lid_map (lid, pn) VALUES (?, ?)').run(ALIAS, CHAT)
  for (const jid of [CHAT, OTHER]) db.prepare('INSERT INTO whitelist (id, jid) VALUES (?, ?)').run(jid, jid)
})

function raw(id, jid, text, fromMe = false) {
  return { key: { id, remoteJid: jid, fromMe }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) }
}

function fixture(t, { history = 3, options = {}, response, mode = 'live', beforeAnswer = () => {} } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START })
  const template = {
    format: 1, version: '1', name: 'Conversation test', scope: { allowlist: true },
    options: { cooldown_minutes: 0, conversation: { backoff_base_minutes: 0 }, ...options },
    rules: [{ id: 'ask', match: { types: ['text'] }, response: response || {
      type: 'llm', model: 'fixture', instructions: 'Answer briefly.', context_messages: history,
    } }],
  }
  const row = store.createRuleSet(JSON.stringify(template), template)
  store.setRuleSetState(row.id, { active: true, mode })
  assert.ok(store.loadActiveRuleSet().ruleSet, JSON.stringify(store.loadActiveRuleSet().errors))
  store.setEnabled(true)
  const calls = []
  const sends = []
  let socket = {
    user: { id: '15555550100@s.whatsapp.net' },
    async sendMessage(jid, { text }, { messageId }) {
      sends.push({ jid, text, at: Date.now() })
      return raw(messageId, jid, text, true)
    },
  }
  const engine = createAutoReplyEngine({ liveSocket: () => socket })
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    calls.push(JSON.parse(request.body).messages)
    await beforeAnswer(calls.length)
    return Response.json({ choices: [{ message: { content: 'Try folding the paper.' } }] })
  })
  function ingest(id, jid, text, fromMe = false) {
    const input = raw(id, jid, text, fromMe)
    return engine.onMessageIngested(input, recordSentMessage(input), 'notify')
  }
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await engine.idle()
  }
  function decisions(id) {
    return store.listDecisions({}).filter(d => d.message_id === id)
  }
  return { calls, sends, ingest, advance, decisions, row, template, disconnect() { socket = null } }
}

test('answers a follow-up on its deadline across DM aliases and leaves other chats free', async t => {
  const f = fixture(t)
  await f.ingest('first', CHAT, 'How do I start?')
  await f.advance(15_000)
  await f.ingest('next', ALIAS, 'Which corner?')
  await f.ingest('next', ALIAS, 'Which corner?')
  await f.ingest('other', OTHER, 'different chat question')
  await f.advance(14_999)
  assert.deepEqual(f.sends.map(s => s.jid), [CHAT, OTHER])
  await f.advance(1)
  assert.deepEqual(f.sends.map(s => [s.jid, s.at - START]), [[CHAT, 0], [OTHER, 15000], [ALIAS, 30000]])
  assert.deepEqual(f.decisions('next').map(d => d.action), ['sent'])
  const prompt = f.calls.at(-1)[1].content
  assert.match(prompt, /Them: How do I start\?\nAuto-reply: Try folding the paper\./)
  assert.match(prompt, /New message to answer:\nThem: Which corner\?$/)
  assert.doesNotMatch(prompt, /different chat/)
  assert.equal(store.loadContact([CHAT, ALIAS]).last_incoming_at, START + 15000)
})

test('coalesces a burst and keeps later incoming messages out of the prompt', async t => {
  const f = fixture(t, { history: 2 })
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(5000)
  await f.ingest('second', ALIAS, 'Second turn')
  await f.advance(5000)
  await f.ingest('third', CHAT, 'Third turn')
  recordSentMessage(raw('later', CHAT, 'Later turn')) // Stored while the queue is busy.
  await f.advance(20000)
  assert.equal(f.calls.length, 2)
  const prompt = f.calls[1][1].content
  assert.match(prompt, /Auto-reply: Try folding the paper\.\nThem: Second turn/)
  assert.match(prompt, /New message to answer:\nThem: Third turn$/)
  assert.doesNotMatch(prompt, /First turn|Later turn/)
  assert.equal(f.decisions('second')[0].reason, 'coalesced')
})

test('zero context excludes previous turns from a generated follow-up', async t => {
  const f = fixture(t, { history: 0 })
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(15000)
  await f.ingest('second', CHAT, 'Second turn')
  await f.advance(15000)
  assert.equal(f.calls[1][1].content, 'No earlier messages in this chat.\n\nNew message to answer:\nThem: Second turn')
})

for (const [label, change, reason] of [
  ['stop and restart', () => { store.setEnabled(false); store.setEnabled(true) }, 'ruleset_changed'],
  ['same template reloaded', f => {
    store.updateRuleSet(f.row.id, JSON.stringify(f.template), f.template)
    store.setRuleSetState(f.row.id, { mode: 'live' })
  }, 'ruleset_changed'],
  ['scope removed', () => db.prepare('DELETE FROM whitelist WHERE jid = ?').run(CHAT), 'scope:out_of_scope'],
  ['disconnect', f => f.disconnect(), 'wa_disconnected'],
  ['tighter hourly limit', () => store.saveLimitOverrides({ maxPerChatPerHour: 1 }), 'contact_hourly_limit'],
  ['tighter daily limit', () => store.saveLimitOverrides({ maxPerChatPerDay: 1 }), 'contact_daily_limit'],
  ['manual takeover on alias', f => f.ingest('manual', ALIAS, 'Taking over', true), 'manual_reply_pause'],
]) {
  test('pending follow-up cancels on ' + label, async t => {
    const f = fixture(t)
    await f.ingest('first', CHAT, 'First turn')
    await f.advance(15000)
    await f.ingest('second', CHAT, 'Second turn')
    await change(f)
    await f.advance(15000)
    assert.equal(f.calls.length, 1)
    assert.equal(f.sends.length, 1)
    assert.equal(f.decisions('second')[0].reason, reason)
  })
}

test('rechecks limits after the follow-up gateway response', async t => {
  const f = fixture(t, { beforeAnswer: n => {
    if (n === 2) store.saveLimitOverrides({ maxPerHour: 1 })
  } })
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(15000)
  await f.ingest('second', CHAT, 'Second turn')
  await f.advance(15000)
  assert.equal(f.calls.length, 2)
  assert.equal(f.sends.length, 1)
  assert.equal(f.decisions('second')[0].reason, 'global_hourly_limit')
})

test('manual takeover during generation is visible even in the same timestamp second', async t => {
  const f = fixture(t, { beforeAnswer: () => { void f.ingest('manual', ALIAS, 'Taking over', true) } })
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(0)
  assert.equal(f.calls.length, 1)
  assert.equal(f.sends.length, 0)
  assert.equal(f.decisions('first')[0].reason, 'manual_reply_pause')
})

test('drops stale queued work and never reclaims an incoming ID', async t => {
  const f = fixture(t)
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(15000)
  await f.ingest('second', CHAT, 'Second turn')
  await f.advance(181000)
  await f.ingest('second', CHAT, 'Second turn')
  assert.equal(f.sends.length, 1)
  assert.deepEqual(f.decisions('second').map(d => d.reason), ['too_old'])
})

test('a fixed-text rule still skips min_gap', async t => {
  const f = fixture(t, { response: { type: 'text', text: 'Fixed' }, mode: 'dry_run' })
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(15000)
  await f.ingest('second', CHAT, 'Second turn')
  await f.advance(15000)
  assert.equal(f.decisions('first')[0].action, 'dry_run')
  assert.deepEqual(f.decisions('second').map(d => d.reason), ['min_gap'])
  assert.equal(f.calls.length, 0)
})

test('includes the previous bot reply when the follow-up arrived during generation', async t => {
  const f = fixture(t, { beforeAnswer: n => {
    if (n === 1) {
      t.mock.timers.tick(1000)
      void f.ingest('second', ALIAS, 'Which side?')
      t.mock.timers.tick(1000)
    }
  } })
  await f.ingest('first', CHAT, 'How do I start?')
  await f.advance(0)
  await f.advance(30000)
  assert.equal(f.calls.length, 2)
  assert.match(f.calls[1][1].content, /Them: How do I start\?\nAuto-reply: Try folding the paper\./)
  assert.match(f.calls[1][1].content, /New message to answer:\nThem: Which side\?$/)
  assert.deepEqual(f.sends.map(s => s.at - START), [2000, 32000])
})

test('a flood mutes the conversation and cancels its pending reply', async t => {
  const f = fixture(t, { options: { flood: { max_messages: 2 } } })
  await f.ingest('first', CHAT, 'First')
  await f.advance(1000)
  await f.ingest('second', CHAT, 'Second')
  await f.advance(1000)
  await f.ingest('third', ALIAS, 'Third')
  await f.advance(28000)
  assert.equal(f.calls.length, 1)
  assert.equal(f.decisions('third')[0].reason, 'flood')
  assert.equal(f.decisions('second')[0].reason, 'muted:flood')
})

test('the loop streak counts incoming turns only once', async t => {
  const f = fixture(t, { options: { loop: { streak: 2 } } })
  await f.ingest('first', CHAT, 'First')
  await f.advance(1000)
  await f.ingest('second', ALIAS, 'Second')
  await f.advance(29000)
  assert.equal(f.calls.length, 2)
  await f.advance(1000)
  await f.ingest('third', CHAT, 'Third')
  await f.advance(29000)
  assert.equal(f.calls.length, 2)
  assert.equal(f.decisions('third')[0].reason, 'loop')
})

for (const [options, second, reason] of [
  [{ once_per_chat: true }, 'Second', 'once_per_chat'],
  [{}, 'First', 'duplicate_text'],
]) {
  test('a follow-up refused by ' + reason + ' stays skipped', async t => {
    const f = fixture(t, { options })
    await f.ingest('first', CHAT, 'First')
    await f.advance(15000)
    await f.ingest('second', ALIAS, second)
    await f.advance(15000)
    assert.equal(f.calls.length, 1)
    assert.equal(f.decisions('second')[0].reason, reason)
  })
}

test('stop and re-enable cancels generation and messages ingested while stopped', async t => {
  const f = fixture(t, { beforeAnswer: n => {
    if (n !== 1) return
    store.setEnabled(false)
    void f.ingest('while-off', OTHER, 'Other question')
    store.setEnabled(true)
  } })
  await f.ingest('first', CHAT, 'First')
  await f.advance(0)
  assert.equal(f.calls.length, 1)
  assert.equal(f.sends.length, 0)
  assert.equal(f.decisions('first')[0].reason, 'ruleset_changed')
  assert.equal(f.decisions('while-off')[0].reason, 'ruleset_changed')
})
