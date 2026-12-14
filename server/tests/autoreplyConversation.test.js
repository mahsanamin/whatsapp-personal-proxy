import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import rateLimit from '@fastify/rate-limit'

Object.assign(process.env, {
  ADMIN_USER: 'test', ADMIN_PASS: 'test-only-password', JWT_SECRET: 'test-only-secret-'.repeat(3),
  DB_PATH: ':memory:', LLM_GATEWAY_URL: 'http://gateway.invalid/v1', LLM_GATEWAY_API_KEY: 'fixture',
  AUTOREPLY_MIN_GAP_S: '30', AUTOREPLY_MAX_AGE_S: '180', OWNER_NAME: '',
})
const { db } = await import('../src/db/index.js')
const store = await import('../src/db/autoreply.js')
const { default: routes } = await import('../src/api/autoreplyConversation.js')
const { default: channels } = await import('../src/api/channels.js')
const { requireSession } = await import('../src/middleware/session.js')
after(() => db.close())
const PN = '15555550101@s.whatsapp.net'
const LID = '15555550201@lid'
const template = {
  format: 1, name: 'Paper test', version: '1', scope: { all_dms: true },
  options: { cooldown_minutes: 0, conversation: { backoff_base_minutes: 0 } },
  rules: [{ id: 'fold', match: { types: ['text'] }, response: {
    type: 'llm', model: 'fixture', instructions: 'Answer the question briefly.', fallback_text: 'Try again later.',
  } }],
}
let row
beforeEach(() => {
  for (const table of ['channel_meta', 'messages', 'autoreply_decisions', 'autoreply_rulesets', 'lid_map']) db.prepare('DELETE FROM ' + table).run()
  row = store.createRuleSet(JSON.stringify(template), template)
  db.prepare('INSERT INTO channel_meta (jid, display_name, name_rank) VALUES (?, ?, 3)').run(PN, 'Paper Fixture')
  db.prepare('INSERT INTO lid_map (lid, pn) VALUES (?, ?)').run(LID, PN)
  db.prepare('INSERT INTO messages (id, jid, body, timestamp) VALUES (?, ?, ?, ?)').run('archive', PN, 'Archived secret fixture', new Date().toISOString())
  db.prepare('INSERT INTO autoreply_decisions (at, chat_jid, action, reply_text) VALUES (?, ?, ?, ?)').run(Date.now(), PN, 'sent', 'Prior stored answer')
  store.forgetSavedNameTokens()
})

async function fixture(t, answers = []) {
  const app = Fastify()
  app.decorate('requireSession', requireSession)
  app.addHook('onRequest', async req => {
    if (req.headers.session) req.session = { authenticated: true, sessionId: req.headers.session }
  })
  await app.register(rateLimit, { global: false })
  await app.register(routes)
  await app.register(channels)
  t.after(() => app.close())
  const prompts = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://gateway.invalid/v1/chat/completions')
    prompts.push(JSON.parse(options.body).messages)
    const answer = answers.shift()
    if (!answer) return new Response(null, { status: 503 })
    return Response.json({ choices: [{ message: { content: answer } }] })
  })
  const turn = (payload = {}, headers = { session: 'owner' }) => app.inject({
    method: 'POST', url: '/autoreply/conversation', headers,
    payload: { sender: 'unknown', ruleset_id: row.id, text: 'First fold?', ...payload },
  })
  return { app, turn, prompts }
}

test('saved contact lookup resolves aliases; isolated turns carry actual replies and fast-forward the LLM gap', async t => {
  const { app, turn, prompts } = await fixture(t, ['Fold the top edge.', 'Press the crease.', 'A new sheet.'])
  const matches = await app.inject({ url: '/channels?type=dm&search=Paper', headers: { session: 'owner' } })
  assert.equal(matches.json()[0].jid, PN)
  assert.equal(matches.json()[0].display_name, 'Paper Fixture')
  // Fail any attempted operational write, including updates with identical values.
  db.pragma('query_only = ON')
  t.after(() => db.pragma('query_only = OFF'))
  const first = await turn({ sender: LID })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.headers['cache-control'], 'no-store')
  assert.equal(first.json().sender_saved, true)
  assert.deepEqual(first.json().decision, {
    action: 'would_send', rule_id: 'fold', reason: 'llm', generated: true, fallback: false, delay_ms: 0, reply: 'Fold the top edge.',
  })
  assert.match(prompts[0][0].content, /saved this contact as: Paper Fixture/)
  const continuation = first.json().continuation
  const second = await turn({ sender: PN, text: 'What next?', continuation })
  assert.equal(second.json().decision.reply, 'Press the crease.')
  assert.ok(second.json().decision.delay_ms > 0 && second.json().decision.delay_ms <= 30_000)
  assert.deepEqual(JSON.parse(prompts[1][1].content).recent_chat_oldest_first, [
    { speaker: 'Them', text: 'First fold?' }, { speaker: 'Auto-reply', text: 'Fold the top edge.' },
  ])
  assert.equal((await turn({ continuation })).statusCode, 409)
  assert.equal((await turn({ continuation, sender: PN }, { session: 'second' })).statusCode, 409)
  const reset = await turn()
  assert.equal(reset.json().decision.delay_ms, 0)
  assert.equal(reset.json().sender_saved, false)
  assert.doesNotMatch(JSON.stringify(prompts[2]), /Paper Fixture|top edge|What next/)
  assert.doesNotMatch(JSON.stringify(prompts), /Archived secret fixture|Prior stored answer/)
})

test('honors scope, explicit silence, the output guard, gateway failures, and isolated quotas', async t => {
  const { turn, prompts } = await fixture(t, ['[NO_REPLY]', 'Paper Fixture said yes.'])
  const stop = await turn({ text: 'Stop replying.' })
  assert.equal(stop.json().decision.reason, 'llm_stop_requested')
  assert.equal(prompts.length, 0)
  assert.equal((await turn()).json().decision.reason, 'llm_chose_silence')
  const blocked = (await turn()).json().decision
  assert.deepEqual([blocked.fallback, blocked.reply, blocked.reason], [true, 'Try again later.', 'llm_blocked:contact_name'])
  const failed = (await turn()).json().decision
  assert.deepEqual([failed.fallback, failed.reason], [true, 'llm_fallback:http_503'])
  const limited = { ...template, options: { ...template.options, max_replies_per_contact_per_hour: 1 } }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  row = store.createRuleSet(JSON.stringify(limited), limited)
  const first = await turn()
  t.mock.timers.tick(31_000)
  const second = await turn({ continuation: first.json().continuation, text: 'Second fold?' })
  assert.equal(second.json().decision.delay_ms, 3_569_000)
  assert.equal(second.json().decision.action, 'would_send')
  assert.equal(second.json().decision.reason, 'llm_fallback:http_503')
  assert.equal((await turn()).json().decision.action, 'would_send')
  const scoped = { ...template, scope: { allowlist: true } }
  row = store.createRuleSet(JSON.stringify(scoped), scoped)
  assert.equal((await turn()).json().decision.reason, 'out_of_scope')
  assert.equal((await turn({ continuation: first.json().continuation })).statusCode, 409)
})

test('checks the previous simulated answer even when the rule omits prompt history', async t => {
  const rule = template.rules[0]
  const noHistory = { ...template, rules: [{ ...rule, response: { ...rule.response, context_messages: 0 } }] }
  row = store.createRuleSet(JSON.stringify(noHistory), noHistory)
  const { turn, prompts } = await fixture(t, ['Fold the corner.', 'Fold the corner!', 'Press the crease.'])
  const first = await turn()
  const second = await turn({ text: 'Then what?', continuation: first.json().continuation })
  assert.equal(second.json().decision.reply, 'Press the crease.')
  assert.equal(prompts.length, 3)
  assert.deepEqual(JSON.parse(prompts[1][1].content).recent_chat_oldest_first, [])
  assert.match(prompts[2][0].content, /repeated the last bot answer/)
})

test('returns the effective fixed rule when the first match is outside its hours', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12) })
  const scheduled = {
    ...template, options: { timezone: 'UTC' },
    rules: [{ ...template.rules[0], active_hours: { start: '01:00', end: '02:00' } }],
    fallback: { id: 'afternoon', response: { type: 'text', text: 'Use a square sheet.' } },
  }
  row = store.createRuleSet(JSON.stringify(scheduled), scheduled)
  const { turn, prompts } = await fixture(t)
  const { decision } = (await turn()).json()
  assert.equal(decision.rule_id, 'afternoon')
  assert.equal(decision.reply, 'Use a square sheet.')
  assert.equal(decision.generated, false)
  assert.equal(prompts.length, 0)
})

test('rejects tokens, overrides, non-DMs, oversized messages and rate-limits repeated tests', async t => {
  const { turn, prompts } = await fixture(t)
  assert.equal((await turn({}, { authorization: 'Bearer fixture' })).statusCode, 401)
  for (const extra of [{ sender_name: 'fixture' }, { saved: true }, { template }, { history: [] }, { model: 'x' },
    { sender: '123@g.us' }, { sender: 'simulated-unknown@s.whatsapp.net' }, { text: 'x'.repeat(4001) }]) {
    assert.equal((await turn(extra)).statusCode, 400)
  }
  for (let i = 0; i < 11; i++) assert.equal((await turn({ text: 'Stop replying.' })).statusCode, 200)
  assert.equal((await turn()).statusCode, 429)
  assert.equal(prompts.length, 0)
})
