import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// The whole safety model of this project is one sentence: the console may
// message anyone, an API key may not. Every send route has to hold that line,
// and a route added later must not quietly opt out of it.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

// The destination rules moved into util/sendPermission.js so every send route
// — text and media alike — asks the same question. These assert the rules
// there, since that is now the only place they exist.

test('a DM from an API key requires the recipient to be allowed', () => {
  const guard = read('../src/util/sendPermission.js')
  assert.ok(guard.includes('FROM whitelist WHERE jid = ?'), 'the allow-list lookup is gone')
  assert.ok(guard.includes('NOT_WHITELISTED'), 'the guard no longer reports why it refused')
  assert.ok(read('../src/api/others.js').includes('sendText'), 'others/send bypasses the shared guard')
})

test('a group message from an API key requires the group to be allowed', () => {
  const guard = read('../src/util/sendPermission.js')
  assert.ok(
    guard.includes('isGroup(jid)') && guard.includes('isAllowed(jid)'),
    'groups are exempt from the allow list again — a key with groups:send could ' +
    'message every group you are in',
  )
  assert.ok(
    guard.includes('request.session?.authenticated'),
    'the guard must exempt the console session, which may message anyone',
  )
  assert.ok(read('../src/api/groups.js').includes('sendText'), 'groups/send bypasses the shared guard')
})

test('personal sends include the linked account and keep their route contract', () => {
  const guard = read('../src/util/sendPermission.js')
  assert.ok(guard.includes('isOwnJid(jid)'), 'the linked account is not recognized as personal')
  assert.ok(
    guard.includes("scopes.includes('personal:send')"),
    'reaching your own numbers must still require the personal:send scope',
  )
  assert.ok(guard.includes('NOT_PERSONAL_NUMBER'), 'personal/send lost its route-specific refusal')
  assert.ok(
    read('../src/api/auth.js').includes('getPersonalNumbers()'),
    'auth/test does not teach the CLI that the linked account is personal',
  )
  assert.ok(
    read('../src/api/personal.js').includes("sendText(request, reply, jid, 'personal')"),
    'personal/send no longer identifies itself to the shared guard',
  )
})

test('the unrestricted send route is reachable only by the console', () => {
  const index = read('../src/index.js')
  assert.ok(index.includes('await fastify.register(consoleSendRoutes)'))
  const src = read('../src/api/consoleSend.js')
  const route = src.slice(src.indexOf("fastify.post('/send'"), src.indexOf("fastify.post('/send'") + 400)
  assert.ok(
    route.includes('requireSession'),
    '/send bypasses every allow list, so it must never be reachable with a Bearer token',
  )
  assert.ok(
    !route.includes('requireScope'),
    '/send must not be exposed to API keys under any scope',
  )
})

test('the console offers a way to manage the allow list', () => {
  const page = read('../../ui/src/pages/Whitelist.jsx')
  assert.ok(page.includes("api('/whitelist'"), 'the allow-list page no longer reads the list')
  assert.ok(page.includes("method: 'POST'"), 'the allow-list page can no longer add entries')
  assert.ok(page.includes("method: 'DELETE'"), 'the allow-list page can no longer remove entries')

  const app = read('../../ui/src/App.jsx')
  assert.ok(app.includes('path="/whitelist"'), 'the allow-list page is not routed')
})

test('permission is decided before the request body is validated', () => {
  const src = read('../src/api/sendText.js')
  const guardAt = src.indexOf('refuseIfNotAllowed')
  const bodyAt = src.indexOf("code: 'BAD_INPUT'")
  assert.ok(guardAt > -1 && bodyAt > -1, 'sendText lost a check')
  assert.ok(
    guardAt < bodyAt,
    'a caller who may not message this destination should not learn whether ' +
    'their request was otherwise well formed',
  )
})

test('PERSONAL_NUMBERS is optional because the linked account is detected', () => {
  const config = read('../src/config.js')
  assert.ok(
    config.includes("(process.env.PERSONAL_NUMBERS || '')"),
    'an empty PERSONAL_NUMBERS setting would prevent the server from starting',
  )
})

test('an API key can never make the auto-replier send', () => {
  const routes = read('../src/api/autoreply.js')
  const settings = routes.slice(routes.indexOf("fastify.put('/autoreply/settings'"), routes.indexOf("fastify.put('/autoreply/settings'") + 200)
  assert.ok(settings.includes('requireSession'), 'the auto-reply kill switch must be console only')
  assert.ok(routes.includes('stateChangeRefusal('), 'putting a rule set live must go through the console-only check')
  const unmute = routes.slice(routes.indexOf("fastify.delete('/autoreply/contacts/:jid/mute'"), routes.indexOf("fastify.delete('/autoreply/contacts/:jid/mute'") + 120)
  assert.ok(unmute.includes('requireSession'), 'lifting a mute lets replies flow again, so it must be console only')
  for (const method of ['put', 'delete']) {
    const marker = `fastify.${method}('/autoreply/limits'`
    assert.ok(routes.includes(marker), `${marker} is gone`)
    const limits = routes.slice(routes.indexOf(marker), routes.indexOf(marker) + 120)
    assert.ok(limits.includes('requireSession') && !limits.includes('manage'),
      'raising the server limits lets the bot send more, so changing them must be console only')
  }
  assert.ok(!read('../src/wa/autoreply.js').includes('config.autoreply'),
    'the engine must read the limits saved from the console, not only the .env defaults')
  assert.ok(routes.includes('isSession: Boolean(request.session?.authenticated)'), 'the live check must look at the console session')

  const engine = read('../src/wa/autoreply.js')
  const sendAt = engine.indexOf('await sendMessage(')
  const checkAt = engine.indexOf('preSendRefusal(row, chatJid)')
  assert.ok(checkAt > -1 && sendAt > checkAt, 'the scope and kill switch must be re-checked right before every auto-reply')
  assert.ok(!engine.includes('normalized.body, {') && engine.includes('sendMessage(sock, chatJid,'),
    'an auto-reply goes back to the chat it came from, never to an address taken from the message')
})
