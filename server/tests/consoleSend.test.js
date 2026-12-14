import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requireSession } from '../src/middleware/session.js'
import Fastify from 'fastify'

Object.assign(process.env, {
  ADMIN_USER: 'test', ADMIN_PASS: 'test-only-password', JWT_SECRET: 'test-only-secret-'.repeat(3), DB_PATH: ':memory:',
})
const { default: consoleSendRoutes } = await import('../src/api/consoleSend.js')

const jid = '15555550100@s.whatsapp.net'
const payload = { jid, message: 'synthetic message' }
const result = { key: { id: 'SYNTHETIC-ID', remoteJid: jid, fromMe: true } }

async function fixture(t, { authenticated = true, sendMessage } = {}) {
  const app = Fastify()
  app.decorate('requireSession', requireSession)
  app.addHook('preHandler', async request => { request.session = { authenticated } })
  const sent = []
  const stored = []
  await app.register(consoleSendRoutes, {
    getSocket: () => sendMessage ? {
      async sendMessage(...args) {
        sent.push(args)
        return sendMessage(...args)
      },
    } : null,
    recordSent: message => stored.push(message),
  })
  t.after(() => app.close())
  const send = (body = payload) => app.inject({ method: 'POST', url: '/send', payload: body })
  return { send, sent, stored }
}

test('the console gets an ID and an immediate local copy after a successful send', async t => {
  const { send, sent, stored } = await fixture(t, { sendMessage: async () => result })
  const response = await send()
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.json(), { ok: true, messageId: result.key.id })
  assert.deepEqual(sent, [[jid, { text: payload.message }, undefined]])
  assert.deepEqual(stored, [result])
})

test('a rejected send does not store or retry the message', async t => {
  const { send, sent, stored } = await fixture(t, { sendMessage: async () => { throw new Error('upstream refused') } })
  const response = await send()
  assert.equal(response.statusCode, 502)
  assert.deepEqual(response.json(), { error: 'WhatsApp did not confirm the send', code: 'WA_SEND_FAILED' })
  assert.equal(sent.length, 1)
  assert.deepEqual(stored, [])
})

test('a missing session cannot send, even when WhatsApp is connected', async t => {
  const { send, sent } = await fixture(t, { authenticated: false, sendMessage: async () => result })
  assert.equal((await send()).statusCode, 401)
  assert.deepEqual(sent, [])
})

test('a down connection reports unavailable and does not record a send', async t => {
  const { send, stored } = await fixture(t)
  const response = await send()
  assert.equal(response.statusCode, 503)
  assert.equal(response.json().code, 'WA_DISCONNECTED')
  assert.deepEqual(stored, [])
})

test('invalid inputs and incomplete acknowledgements never record success', async t => {
  const { send, sent, stored } = await fixture(t, { sendMessage: async () => ({ key: {} }) })
  assert.equal((await send({ jid, message: 42 })).statusCode, 400)
  assert.equal((await send()).statusCode, 502)
  assert.equal(sent.length, 1)
  assert.deepEqual(stored, [])
})
