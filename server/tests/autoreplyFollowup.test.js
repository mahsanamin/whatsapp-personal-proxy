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
  for (const table of ['autoreply_pending', 'messages', 'lid_map', 'whitelist', 'autoreply_settings', 'autoreply_rulesets',
    'autoreply_decisions', 'autoreply_contacts', 'autoreply_processed']) db.prepare('DELETE FROM ' + table).run()
  db.prepare('INSERT INTO lid_map (lid, pn) VALUES (?, ?)').run(ALIAS, CHAT)
  for (const jid of [CHAT, OTHER]) db.prepare('INSERT INTO whitelist (id, jid) VALUES (?, ?)').run(jid, jid)
})

function raw(id, jid, text, fromMe = false) {
  return { key: { id, remoteJid: jid, fromMe }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) }
}

function fixture(t, { history = 3, options = {}, response, mode = 'live', beforeAnswer = () => {}, answer = n => n === 1 ? 'Try folding the paper.' : `Fold corner ${n} next.` } = {}) {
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
  let engine = createAutoReplyEngine({ liveSocket: () => socket })
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    calls.push(JSON.parse(request.body).messages)
    await beforeAnswer(calls.length)
    return Response.json({ choices: [{ message: { content: answer(calls.length) } }] })
  })
  function ingest(id, jid, text, fromMe = false, type = 'notify', age = 0) {
    const input = raw(id, jid, text, fromMe)
    input.messageTimestamp -= age
    return engine.onMessageIngested(input, recordSentMessage(input), type)
  }
  async function advance(ms) {
    t.mock.timers.tick(ms)
    await engine.idle()
  }
  function decisions(id) {
    return store.listDecisions({}).filter(d => d.message_id === id)
  }
  return {
    calls, sends, ingest, advance, decisions, row, template, socket,
    async restart() {
      engine = createAutoReplyEngine({ liveSocket: () => socket })
      await engine.restoreBudgets()
    },
    disconnect() { socket = null },
  }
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
  const prompt = JSON.parse(f.calls.at(-1)[1].content)
  assert.deepEqual(prompt.recent_chat_oldest_first, [
    { speaker: 'Them', text: 'How do I start?' }, { speaker: 'Auto-reply', text: 'Try folding the paper.' },
  ])
  assert.deepEqual(prompt.new_message_to_answer, { speaker: 'Them', text: 'Which corner?' })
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
  const prompt = JSON.parse(f.calls[1][1].content)
  assert.deepEqual(prompt.recent_chat_oldest_first, [
    { speaker: 'Auto-reply', text: 'Try folding the paper.' }, { speaker: 'Them', text: 'Second turn' },
  ])
  assert.equal(prompt.new_message_to_answer.text, 'Third turn')
  assert.equal(f.decisions('second')[0].reason, 'coalesced')
})

test('zero context excludes previous turns from a generated follow-up', async t => {
  const f = fixture(t, { history: 0 })
  await f.ingest('first', CHAT, 'First turn')
  await f.advance(15000)
  await f.ingest('second', CHAT, 'Second turn')
  await f.advance(15000)
  assert.deepEqual(JSON.parse(f.calls[1][1].content), {
    recent_chat_oldest_first: [], new_message_to_answer: { speaker: 'Them', text: 'Second turn' },
  })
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
  const prompt = JSON.parse(f.calls[1][1].content)
  assert.deepEqual(prompt.recent_chat_oldest_first.map(turn => turn.text), ['How do I start?', 'Try folding the paper.'])
  assert.equal(prompt.new_message_to_answer.text, 'Which side?')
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

const qualityResponse = {
  type: 'llm', model: 'fixture', instructions: 'Use your own voice.', context_messages: 3,
  fallback_text: 'The owner will reply soon.',
}

for (const mode of ['live', 'dry_run']) {
  test(mode + ' skips direct dismissals before the gateway and cancels a pending turn across aliases', async t => {
    const f = fixture(t, { mode, response: qualityResponse })
    await f.ingest('first', CHAT, 'Fold the paper into a sail.')
    await f.advance(15000)
    await f.ingest('waiting', CHAT, 'Which edge comes next?')
    await f.ingest('stop', ALIAS, 'Chup kro.. Is machine ki battery kabhi khatam nahi hoti.')
    await f.advance(15000)
    assert.deepEqual(f.decisions('waiting').map(d => d.reason), ['llm_stop_requested'])
    for (const [id, text] of [['english', 'Get lost.'], ['suffix', 'Chup karo, bas.']]) {
      await f.ingest(id, CHAT, text)
      assert.equal(f.decisions(id)[0].reason, 'llm_stop_requested')
    }
    assert.equal(f.decisions('stop')[0].reason, 'llm_stop_requested')
    assert.equal(f.calls.length, 1)
    await f.ingest('other-chat', OTHER, 'What shape is the sail?')
    assert.equal(f.calls.length, 2)
    assert.equal(f.sends.length, mode === 'live' ? 2 : 0)
  })

  test(mode + ' suppresses a repeated answer across aliases and leaves a different chat free', async t => {
    const f = fixture(t, { mode, response: qualityResponse, answer: n => n === 1 ? 'Try a loop.' : 'TRY   A loop!' })
    await f.ingest('first', CHAT, 'How should I tie this ribbon?')
    await f.advance(30000)
    await f.ingest('followup', ALIAS, 'That repeats your previous line.')
    assert.deepEqual(f.decisions('followup').map(d => [d.action, d.reason, d.reply_text]), [['skipped', 'llm_repeat', null]])
    assert.equal(f.calls.length, 3)
    assert.match(f.calls[2][0].content, /Correction: .*repeated/)
    assert.equal(f.calls[2][1].content, f.calls[1][1].content)
    await f.ingest('other', OTHER, 'How should I tie a bow?')
    assert.equal(f.calls.length, 4)
    assert.equal(f.decisions('other')[0].action, mode === 'live' ? 'sent' : 'dry_run')
    assert.equal(f.sends.length, mode === 'live' ? 2 : 0)
  })
}

test('can receive a fresh answer after a dismissal and treats reported speech as conversation', async t => {
  const f = fixture(t)
  await f.ingest('stop', CHAT, 'Please stop replying.')
  await f.ingest('new', CHAT, 'The sign said “stop”. What is its shape?')
  assert.equal(f.calls.length, 1)
  assert.equal(f.sends.length, 1)
})

test('a stop during generation cancels the earlier reply', async t => {
  const f = fixture(t, { beforeAnswer: () => { void f.ingest('stop', ALIAS, 'Please be quiet.') } })
  await f.ingest('first', CHAT, 'Which line comes next?')
  await f.advance(0)
  assert.equal(f.calls.length, 1)
  assert.equal(f.sends.length, 0)
  assert.equal(f.decisions('first')[0].reason, 'llm_stop_requested')
})

test('a fixed-text rule still answers a dismissal through its normal decision path', async t => {
  const f = fixture(t, { mode: 'dry_run', response: { type: 'text', text: 'Fixed rule answer' } })
  await f.ingest('fixed', CHAT, 'Get lost.')
  assert.equal(f.decisions('fixed')[0].reply_text, 'Fixed rule answer')
  assert.equal(f.calls.length, 0)
})

test('retries unsupported status with the original turn and sends only the corrected answer', async t => {
  const f = fixture(t, { response: qualityResponse, answer: n => n === 1 ? 'The owner is busy.' : 'You asked about the ribbon.' })
  await f.ingest('quality', CHAT, 'What did I ask about earlier?')
  assert.equal(f.calls.length, 2)
  assert.match(f.calls[1][0].content, /Correction: .*without a supplied status/)
  assert.deepEqual(f.calls[1][1], f.calls[0][1])
  assert.deepEqual(f.sends.map(s => s.text), ['You asked about the ribbon.'])
})

test('suppresses unsupported Roman Urdu after an unsuccessful correction, including the configured fallback', async t => {
  const f = fixture(t, { response: qualityResponse, answer: () => 'Abhi thore masroof hain.' })
  await f.ingest('quality', CHAT, 'The last line did not answer my question.')
  assert.equal(f.calls.length, 2)
  assert.equal(f.sends.length, 0)
  assert.equal(f.decisions('quality')[0].reason, 'llm_unsupported_status')
})

test('a failed correction never sends the fixed availability fallback', async t => {
  const f = fixture(t, { response: qualityResponse, answer: () => 'Busy right now.', beforeAnswer: n => {
    if (n === 2) throw new Error('offline test failure')
  } })
  await f.ingest('quality', CHAT, 'Why say that again?')
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.decisions('quality').map(d => d.reply_text), [null])
  assert.equal(f.sends.length, 0)
})

test('a multilingual dismissal can choose silence in the ordinary generation call', async t => {
  const f = fixture(t, { response: qualityResponse, answer: () => '[NO_REPLY]' })
  await f.ingest('silence', CHAT, 'Dejemos la conversación aquí.')
  assert.equal(f.calls.length, 1)
  assert.equal(f.decisions('silence')[0].reason, 'llm_chose_silence')
  assert.equal(f.sends.length, 0)
})

test('the marker never leaks as part of a model reply', async t => {
  const f = fixture(t, { response: qualityResponse, answer: () => 'OK [NO_REPLY]' })
  await f.ingest('marker', CHAT, 'How many sides does the shape have?')
  assert.equal(f.decisions('marker')[0].reason, 'llm_invalid_marker')
  assert.equal(f.sends.length, 0)
})

for (const [label, revised, expected] of [
  ['corrects', 'Woh office mein hain.', 'sent'],
  ['suppresses', "I'm at the office.", 'skipped'],
]) {
  test(label + ' a first-person location even with a supplied third-person status', async t => {
    const f = fixture(t, {
      response: qualityResponse,
      options: { timezone: 'UTC', active_hours: { start: '09:00', end: '17:00', status: 'He is at the office.' } },
      answer: n => n === 1 ? 'Office mein hoon.' : revised,
    })
    await f.ingest('location', CHAT, 'Where is the owner?')
    assert.equal(f.calls.length, 2)
    assert.match(f.calls[1][0].content, /Current owner-configured status: He is at the office/)
    assert.match(f.calls[1][0].content, /Correction: .*third person/)
    assert.equal(f.decisions('location')[0].action, expected)
    assert.deepEqual(f.sends.map(s => s.text), expected === 'sent' ? [revised] : [])
    if (expected === 'skipped') assert.equal(f.decisions('location')[0].reason, 'llm_owner_voice')
  })
}

test('an older bot answer may be used again after a different answer or after the conversation gap', async t => {
  const answers = ['Long side.', 'Short side.', 'Long side.', 'Long side.']
  const f = fixture(t, { answer: n => answers[n - 1], options: { conversation: { gap_minutes: 1, backoff_base_minutes: 0 } } })
  store.saveLimitOverrides({ maxPerChatPerHour: 6 })
  await f.ingest('one', CHAT, 'Which side first?')
  await f.advance(30000)
  await f.ingest('two', ALIAS, 'Which side second?')
  await f.advance(30000)
  await f.ingest('three', CHAT, 'Which side third?')
  await f.advance(61000)
  await f.ingest('four', CHAT, 'Which side on the new sheet?')
  assert.deepEqual(f.sends.map(s => s.text), answers)
  assert.equal(f.calls.length, 4)
})

const HOUR = 3_600_000

test('one catch-up at each contact’s exact reset, with only eligible claimed turns in order', async t => {
  const f = fixture(t, { options: { max_replies_per_contact_per_hour: 1 } })
  await f.ingest('one', CHAT, 'First question')
  await f.advance(5000)
  await f.ingest('two', ALIAS, 'Second question')
  await f.ingest('two', CHAT, 'Second question')
  await f.ingest('other', OTHER, 'Other chat')
  await f.advance(40000)
  recordSentMessage(raw('private', CHAT, 'Unrelated history'))
  await f.ingest('three', CHAT, 'Third question')
  await f.ingest('four', OTHER, 'Other follow-up')
  assert.equal(store.pendingBudgets().length, 2)
  assert.doesNotMatch(JSON.stringify(store.pendingBudgets()), /question/)
  await f.advance(HOUR - 45001)
  assert.equal(f.calls.length, 2)
  await f.advance(1)
  assert.deepEqual(f.sends.map(s => s.jid), [CHAT, OTHER, CHAT])
  const prompt = JSON.parse(f.calls[2][1].content)
  assert.deepEqual(prompt.recent_chat_oldest_first, [{ speaker: 'Them', text: 'Second question' }])
  assert.equal(prompt.new_message_to_answer.text, 'Third question')
  await f.advance(5000)
  assert.equal(f.sends.at(-1).jid, OTHER)
  await f.ingest('three', CHAT, 'Third question')
  await f.advance(HOUR)
  assert.equal(f.sends.length, 4)
  assert.equal(store.pendingBudgets().length, 0)
})

test('waits for both quotas, restores from IDs, and never retries an ambiguous send', async t => {
  const f = fixture(t, { options: { max_replies_per_contact_per_day: 1, max_replies_per_contact_per_hour: 1 } })
  await f.ingest('start', CHAT, 'Initial')
  await f.advance(40000)
  await f.ingest('later', ALIAS, 'Next step')
  await f.advance(HOUR)
  assert.equal(f.calls.length, 1)
  const send = t.mock.method(f.socket, 'sendMessage', async () => { throw new Error('uncertain') })
  t.mock.timers.reset()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START + 24 * HOUR + 1000 })
  await f.restart()
  await f.advance(0)
  assert.equal(send.mock.callCount(), 1)
  assert.equal(f.decisions('later')[0].action, 'failed')
  await f.restart()
  await f.advance(24 * HOUR)
  assert.equal(send.mock.callCount(), 1)
})

for (const [label, cancel] of [
  ['owner on alias', f => f.ingest('owner', ALIAS, 'I can help', true)],
  ['stop', f => f.ingest('stop', ALIAS, 'Stop replying.')],
  ['expired mute', () => store.saveContact(ALIAS, { muted_until: Date.now() + 1000 }, Date.now())],
  ['disable and re-enable', () => { store.setEnabled(false); store.setEnabled(true) }],
  ['removed scope', () => db.prepare('DELETE FROM whitelist WHERE jid = ?').run(CHAT)],
  ['superseding answer', () => store.saveContact(CHAT, { last_sent_at: Date.now() }, Date.now())],
  ['lost source', () => db.prepare('DELETE FROM messages WHERE id = ?').run('later')],
  ['global limit', () => {
    store.saveLimitOverrides({ maxPerHour: 1 })
    store.logDecision({ at: Date.now(), chat_jid: OTHER, action: 'sent' })
  }],
]) {
  test('cancels budget catch-up on ' + label, async t => {
    const f = fixture(t, { options: { max_replies_per_contact_per_hour: 1 } })
    await f.ingest('start', CHAT, 'First step')
    await f.advance(40000)
    await f.ingest('later', CHAT, 'Next step')
    assert.equal(store.pendingBudgets().length, 1)
    await cancel(f)
    await f.advance(HOUR - 40000)
    assert.equal(f.calls.length, 1)
    assert.equal(f.sends.length, 1)
    assert.equal(store.pendingBudgets().length, 0)
  })
}

test('an owner takeover during catch-up generation prevents delivery', async t => {
  const f = fixture(t, { options: { max_replies_per_contact_per_hour: 1 }, beforeAnswer: n => {
    if (n === 2) void f.ingest('owner', ALIAS, 'Taking over', true)
  } })
  await f.ingest('start', CHAT, 'First')
  await f.ingest('later', CHAT, 'Next')
  await f.advance(HOUR)
  assert.equal(f.calls.length, 2)
  assert.equal(f.sends.length, 1)
})

test('an expired flood mute still cancels queued work and duplicate intake cannot restore it', async t => {
  const f = fixture(t, { options: { max_replies_per_contact_per_hour: 1, flood: { max_messages: 2, mute_minutes: 1 } } })
  await f.ingest('start', CHAT, 'First')
  await f.ingest('later', CHAT, 'Next')
  await f.ingest('flood', ALIAS, 'One more')
  assert.equal(f.decisions('flood')[0].reason, 'flood')
  await f.advance(HOUR)
  await f.ingest('later', CHAT, 'Next')
  assert.equal(f.sends.length, 1)
  assert.equal(f.calls.length, 1)
})

test('uses the Nth newest counted send when the cap drops and honors zero history', async t => {
  const f = fixture(t, { history: 0 })
  await f.ingest('first', CHAT, 'First')
  await f.advance(60000)
  await f.ingest('second', ALIAS, 'Second')
  await f.advance(60000)
  await f.ingest('third', CHAT, 'Third')
  store.saveLimitOverrides({ maxPerChatPerHour: 2 })
  await f.ingest('fourth', ALIAS, 'Fourth')
  await f.ingest('last', CHAT, 'Fifth')
  await f.advance(HOUR - 60001)
  assert.equal(f.calls.length, 3)
  await f.advance(1)
  assert.equal(f.sends.length, 4)
  assert.deepEqual(JSON.parse(f.calls.at(-1)[1].content), {
    recent_chat_oldest_first: [], new_message_to_answer: { speaker: 'Them', text: 'Fifth' },
  })
})

test('drops an overdue batch outside the five-minute recovery window', async t => {
  const f = fixture(t, { options: { max_replies_per_contact_per_hour: 1 } })
  await f.ingest('start', CHAT, 'First')
  await f.ingest('later', CHAT, 'Next')
  await f.advance(HOUR + 300001)
  assert.equal(f.calls.length, 1)
  assert.equal(store.pendingBudgets().length, 0)
})

test('a changed active template cannot revive the previous budget on restart', async t => {
  const f = fixture(t, { options: { max_replies_per_contact_per_hour: 1 } })
  await f.ingest('start', CHAT, 'First')
  await f.ingest('later', CHAT, 'Next')
  store.updateRuleSet(f.row.id, JSON.stringify(f.template), f.template)
  store.setRuleSetState(f.row.id, { mode: 'live' })
  await f.restart()
  await f.advance(HOUR)
  assert.equal(f.calls.length, 1)
  assert.equal(store.pendingBudgets().length, 0)
})

test('history and stale redeliveries cannot seed a batch, and the output guard still runs at reset', async t => {
  const f = fixture(t, {
    options: { max_replies_per_contact_per_hour: 1 },
    answer: n => n === 1 ? 'Fold the paper.' : 'Visit https://example.invalid',
  })
  await f.ingest('start', CHAT, 'First')
  await f.advance(120000)
  await f.ingest('archived', CHAT, 'History', false, 'append')
  await f.ingest('stale', CHAT, 'Old question', false, 'notify', 90)
  assert.equal(store.pendingBudgets().length, 0)
  await f.ingest('live', CHAT, 'New question')
  await f.advance(HOUR - 120000)
  assert.equal(f.calls.length, 2)
  assert.doesNotMatch(JSON.stringify(f.calls[1]), /Old question|History/)
  assert.equal(f.sends.length, 1)
  assert.match(f.decisions('live')[0].reason, /llm_blocked/)
})
