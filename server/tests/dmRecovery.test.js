import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { setImmediate as nextTurn } from 'node:timers/promises'
import Fastify from 'fastify'
import pino from 'pino'
import { requireSession } from '../src/middleware/session.js'

Object.assign(process.env, {
  ADMIN_USER: 'test', ADMIN_PASS: 'test-only-password', JWT_SECRET: 'test-only-secret-'.repeat(3), DB_PATH: ':memory:',
})

// Run the installed Baileys send and receive implementations. Replace only
// the socket beneath them, before it can create a WebSocket or open a store.
const stubs = {
  './groups.js': 'export const makeGroupsSocket = config => config.offlineSocket',
  './newsletter.js': 'export const makeNewsletterSocket = sock => sock',
}
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/Socket/messages-send.js') && Object.hasOwn(stubs, specifier)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
const { makeMessagesRecvSocket } = await import('@whiskeysockets/baileys/lib/Socket/messages-recv.js')
hook.deregister()
const { encodeBinaryNode, decodeBinaryNode, extractDeviceJids, USyncQuery, assertNodeErrorFree } = await import('@whiskeysockets/baileys')
const { default: consoleSendRoutes } = await import('../src/api/consoleSend.js')
const { db } = await import('../src/db/index.js')
after(() => db.close())

const ownPn = '15555550101@s.whatsapp.net'
const ownLid = '15555550201@lid'
const pn = '15555550102@s.whatsapp.net'
const lid = '15555550202@lid'
const deviceJid = (jid, device) => jid.replace('@', ':' + device + '@')
const ownDevice = deviceJid(ownPn, 3)

function device(id, extra = {}) {
  return { tag: 'device', attrs: { id: String(id), ...extra } }
}

function userNode(jid, devices, lidValue) {
  const content = []
  if (devices) content.push({ tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: devices }] })
  if (lidValue) content.push({ tag: 'lid', attrs: { val: lidValue } })
  return { tag: 'user', attrs: { jid }, content }
}

async function parseResponse(query, users) {
  const response = { tag: 'iq', attrs: { type: 'result' }, content: [{
    tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }],
  }] }
  return query.parseUSyncQueryResult(await decodeBinaryNode(encodeBinaryNode(response)))
}

function keyRefusal(code = 400, reason = 'bad-request') {
  // Use the packaged socket.query response-error decoder.
  assertNodeErrorFree({ tag: 'iq', attrs: { type: 'error' }, content: [
    { tag: 'error', attrs: { code: String(code), text: reason } },
  ] })
}

function fixture({ users = [userNode(ownPn, []), userNode(pn, [])], selfLid = ownLid,
  refuse = false, failAfterWrite = false, identityUsers = users, beforeKeyReply, changeBundles,
  sessionRead, beforeEncryption, afterWrite } = {}) {
  const queries = [], discovery = [], sent = [], errors = [], encrypted = [], upserts = []
  const identityQueries = [], queryIds = []
  const sessions = new Set()
  const ws = Object.assign(new EventEmitter(), { isOpen: true })
  const ev = Object.assign(new EventEmitter(), { buffer() {}, flush() {} })
  const me = { id: ownDevice, lid: selfLid }
  const sock = makeMessagesRecvSocket({
    logger: pino({ level: 'silent' }), shouldIgnoreJid: () => false,
    emitOwnEvents: true, maxMsgRetryCount: 3, patchMessageBeforeSending: msg => msg,
    offlineSocket: {
      authState: { creds: { me }, keys: {
        get: sessionRead || (async (type, ids) => Object.fromEntries(ids.filter(id => sessions.has(id)).map(id => [id, true]))),
        transaction: work => work(),
      } },
      ev, ws, user: me, processingMutex: { mutex: work => work() },
      signalRepository: {
        jidToSignalProtocolAddress: jid => jid,
        async injectE2ESession({ jid }) { sessions.add(jid) },
        async encryptMessage({ jid }) {
          beforeEncryption?.()
          if (!sessions.has(jid)) throw new Error('No fixture session')
          encrypted.push(jid)
          return { type: 'msg', ciphertext: Buffer.from('fixture') }
        },
      },
      async executeUSyncQuery(query) {
        assert.equal(query.context, 'message')
        const requested = query.users.map(user => user.id)
        const protocols = query.protocols.map(protocol => protocol.name)
        if (protocols.includes('lid')) {
          assert.deepEqual(protocols, ['devices', 'lid'])
          identityQueries.push(requested)
          return parseResponse(query, identityUsers)
        }
        assert.deepEqual(protocols, ['devices'])
        discovery.push(requested)
        return parseResponse(query, users.filter(user => requested.includes(user.attrs.jid)))
      },
      async query(node) {
        assert.equal(node.attrs.xmlns, 'encrypt')
        node.attrs.id ||= 'fixture-iq-' + (queryIds.length + 1)
        queryIds.push(node.attrs.id)
        const wire = await decodeBinaryNode(encodeBinaryNode(node))
        const jids = wire.content[0].content.map(child => child.attrs.jid)
        queries.push(jids)
        beforeKeyReply?.(queries.length)
        if (refuse || jids.some(jid => jid.indexOf('@') !== jid.lastIndexOf('@'))) {
          throw new Error('400 bad-request: ' + jids.join(', '))
        }
        // Exercise Baileys' key-response parser with inert bytes. The Signal
        // stand-in accepts a device only after its bundle has been injected.
        const content = jids.map(jid => ({
          tag: 'user', attrs: { jid }, content: [
            { tag: 'registration', attrs: {}, content: Buffer.alloc(4) },
            { tag: 'identity', attrs: {}, content: Buffer.alloc(32) },
          ],
        }))
        const bundles = changeBundles ? changeBundles(content) : content
        return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'list', attrs: {}, content: bundles }] }
      },
      async sendNode(node) {
        sent.push(node)
        afterWrite?.()
        if (failAfterWrite) throw new Error('Fixture connection lost after write')
      },
      async upsertMessage(msg) { upserts.push(msg) },
      onUnexpectedError(err, operation) { errors.push([err.message, operation]) },
    },
  })
  return { sock, discovery, identityQueries, queries, queryIds, sent, errors, encrypted, sessions, upserts, ws }
}

async function consoleApp(t, getSocket) {
  const app = Fastify()
  app.decorate('requireSession', requireSession)
  app.addHook('onRequest', async req => { req.session = { authenticated: req.headers['x-test-owner'] === 'yes' } })
  await app.register(consoleSendRoutes, { getSocket })
  t.after(() => app.close())
  return (jid, authenticated = true) => app.inject({
    method: 'POST', url: '/send', headers: authenticated ? { 'x-test-owner': 'yes' } : {},
    payload: { jid, message: 'fixture text' },
  })
}

test('the packaged USync parser preserves LID values, hosted flags and zero-device shapes', async () => {
  const digits = lid.split('@')[0]
  const users = [
    userNode(pn, [device(0), device(42, { is_hosted: 'true', 'key-index': '5' }), device(99, { 'key-index': '7' })], digits),
    userNode(ownPn, [], ownLid),
    userNode(lid),
  ]
  const { list } = await parseResponse(new USyncQuery().withDeviceProtocol().withLIDProtocol(), users)
  assert.deepEqual(list, [
    { id: pn, lid: digits, devices: { keyIndex: undefined, deviceList: [
      { id: 0, keyIndex: NaN, isHosted: false },
      { id: 42, keyIndex: 5, isHosted: true },
      { id: 99, keyIndex: 7, isHosted: false },
    ] } },
    { id: ownPn, lid: ownLid, devices: { keyIndex: undefined, deviceList: [] } },
    { id: lid },
  ])
  const companions = [{ user: pn.split('@')[0], device: 42 }, { user: pn.split('@')[0], device: 99 }]
  assert.deepEqual(extractDeviceJids(list, ownDevice, true), companions)
  assert.deepEqual(extractDeviceJids(list, ownDevice, false), [{ user: pn.split('@')[0], device: 0 }, ...companions])
})

test('phone-number DM preserves native device discovery, key addresses and warm cache', async t => {
  const users = [
    userNode(ownPn, [device(3, { 'key-index': '1' }), device(7, { 'key-index': '2' })]),
    userNode(pn, [device(0), device(99, { is_hosted: 'true', 'key-index': '2' }), device(4)], lid.split('@')[0]),
  ]
  const f = fixture({ users })
  const send = await consoleApp(t, () => f.sock)
  const devices = [pn, ownPn, deviceJid(ownPn, 7), deviceJid(pn, 99)]
  for (let i = 0; i < 2; i++) {
    const res = await send(pn)
    assert.equal(res.statusCode, 200, res.body)
    assert.ok(res.json().messageId)
    assert.equal(f.sent[i].attrs.id, res.json().messageId)
    assert.equal(f.sent[i].attrs.to, pn)
  }
  assert.deepEqual(f.discovery, [[ownPn, pn]])
  assert.deepEqual(f.identityQueries, [])
  assert.deepEqual(f.queries, [devices])
  assert.deepEqual(f.encrypted.sort(), [...devices, ...devices].sort())
})

for (const [shape, selfLid] of [
  ['numeric', ownLid.split('@')[0]],
  ['device-qualified', deviceJid(ownLid, 3)],
  ['unsuffixed JID', ownLid],
]) {
  test('LID chat constructs valid primary and companion addresses for own LID format ' + shape, async t => {
    const f = fixture({ selfLid, users: [
      userNode(ownPn, [device(7, { 'key-index': '1' })]), userNode(lid, []),
    ] })
    const send = await consoleApp(t, () => f.sock)
    const res = await send(lid)
    const devices = [lid, ownLid, deviceJid(ownLid, 7)]
    assert.deepEqual(f.queries, [devices])
    assert.equal(res.statusCode, 200, res.body)
    assert.deepEqual(f.encrypted.sort(), devices.sort())
    assert.deepEqual(f.sent.map(node => node.attrs.to), [lid])
  })
}

test('zero companions and an omitted device row still send to both primaries', async () => {
  const f = fixture({ users: [userNode(pn, [device(0)])] })
  await f.sock.relayMessage(pn, { conversation: 'fixture' }, {})
  assert.deepEqual(f.queries, [[pn, ownPn]])
  assert.deepEqual(f.sent.map(node => node.attrs.to), [pn])
})

test('an error after writing a message stanza never triggers a second send', async t => {
  const f = fixture({ failAfterWrite: true })
  const send = await consoleApp(t, () => f.sock)
  const res = await send(pn)
  await nextTurn()
  assert.equal(res.statusCode, 502)
  assert.equal(res.json().code, 'WA_SEND_FAILED')
  assert.deepEqual(f.discovery, [[ownPn, pn]])
  assert.deepEqual(f.queries, [[pn, ownPn]])
  assert.deepEqual(f.sent.map(node => node.attrs.to), [pn])
  assert.deepEqual(f.upserts, [])
})

test('a failed key lookup fails the HTTP send once, before encryption or relay', async t => {
  const f = fixture({ refuse: true })
  const send = await consoleApp(t, () => f.sock)
  assert.equal((await send(pn, false)).statusCode, 401)
  assert.deepEqual(f.queries, [])
  const res = await send(pn)
  assert.equal(res.statusCode, 502)
  assert.deepEqual(res.json(), { error: 'WhatsApp did not confirm the send', code: 'WA_SEND_FAILED' })
  assert.equal(f.queries.length, 1)
  assert.deepEqual(f.encrypted, [])
  assert.deepEqual(f.sent, [])
  assert.deepEqual(f.upserts, [])
})

test('an incomplete send result cannot mark the console message sent', async t => {
  const send = await consoleApp(t, () => ({ sendMessage: async () => ({ key: {} }) }))
  assert.equal((await send(pn)).json().code, 'WA_SEND_FAILED')
})

test('a first retry whose peer key lookup rejects leaves receive processing usable', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture({ refuse: true })
  const incoming = { tag: 'message', attrs: { from: pn, id: 'missing', t: '1' }, content: [] }
  f.ws.emit('CB:message', incoming)
  await nextTurn()
  t.mock.timers.tick(5000)
  await nextTurn()
  assert.deepEqual(f.queries, [[ownPn]])
  assert.deepEqual(f.errors, [['400 bad-request: ' + ownPn, 'sending message retry request']])
  assert.deepEqual(f.sent, [])
  // msmsg goes through the same receive socket and is acknowledged.
  f.ws.emit('CB:message', { ...incoming, attrs: { ...incoming.attrs, id: 'next' },
    content: [{ tag: 'enc', attrs: { type: 'msmsg' } }] })
  await nextTurn()
  assert.deepEqual(f.sent.map(n => [n.tag, n.attrs.id]), [['ack', 'next']])
})

const refuseFirstKeyQuery = count => { if (count === 1) keyRefusal() }

test('a definite PN key refusal recovers the missing sessions before one console relay', async t => {
  const users = [
    userNode(ownPn, [device(7, { 'key-index': '2' })], ownLid),
    userNode(pn, [device(0), device(2, { 'key-index': '1' })], lid.split('@')[0]),
  ]
  // Both directory rows and returned bundles can arrive in a different order.
  const f = fixture({ users, identityUsers: [...users].reverse(), beforeKeyReply: refuseFirstKeyQuery,
    changeBundles: bundles => bundles.reverse() })
  const send = await consoleApp(t, () => f.sock)
  const res = await send(pn)
  assert.equal(res.statusCode, 200, res.body)
  const original = [pn, ownPn, deviceJid(ownPn, 7), deviceJid(pn, 2)]
  assert.deepEqual(f.queries, [original, [lid, ownLid, deviceJid(ownLid, 7), deviceJid(lid, 2)]])
  assert.equal(new Set(f.queryIds).size, 2)
  assert.deepEqual(f.discovery, [[ownPn, pn]])
  assert.deepEqual(f.identityQueries, [[pn, ownPn]])
  assert.deepEqual(f.sessions, new Set(original))
  assert.deepEqual(f.encrypted.sort(), [...original].sort())
  assert.deepEqual(f.sent.map(n => [n.attrs.to, n.attrs.id]), [[pn, res.json().messageId]])
  await nextTurn()
  assert.deepEqual(f.upserts.map(msg => [msg.key.remoteJid, msg.key.id]), [[pn, res.json().messageId]])

  // Recovery installed the sessions where native sends look them up.
  assert.equal((await send(pn)).statusCode, 200)
  assert.equal(f.queries.length, 2)
  assert.equal(f.identityQueries.length, 1)
})

test('only missing devices participate in the alternate lookup', async t => {
  const f = fixture({ beforeKeyReply: refuseFirstKeyQuery,
    identityUsers: [userNode(pn, [], lid)] })
  f.sessions.add(ownPn)
  const send = await consoleApp(t, () => f.sock)
  assert.equal((await send(pn)).statusCode, 200)
  assert.deepEqual(f.queries, [[pn], [lid]])
  assert.deepEqual(f.identityQueries, [[pn]])
})

test('a second definite key refusal ends the send before encryption', async t => {
  const f = fixture({ beforeKeyReply: () => keyRefusal(),
    identityUsers: [userNode(pn, [], lid), userNode(ownPn, [], ownLid)] })
  const send = await consoleApp(t, () => f.sock)
  assert.equal((await send(pn)).statusCode, 502)
  assert.deepEqual(f.queries, [[pn, ownPn], [lid, ownLid]])
  assert.equal(f.identityQueries.length, 1)
  assert.deepEqual(f.encrypted, [])
  assert.deepEqual(f.sent, [])
})

test('an uncertain write after PN key recovery cannot replay the message', async t => {
  const f = fixture({ beforeKeyReply: refuseFirstKeyQuery, afterWrite: () => keyRefusal(),
    identityUsers: [userNode(pn, [], lid), userNode(ownPn, [], ownLid)] })
  const send = await consoleApp(t, () => f.sock)
  const res = await send(pn)
  assert.equal(res.statusCode, 502)
  assert.equal(res.json().code, 'WA_SEND_FAILED')
  assert.deepEqual(f.queries, [[pn, ownPn], [lid, ownLid]])
  assert.deepEqual(f.identityQueries, [[pn, ownPn]])
  assert.deepEqual(f.sent.map(node => node.attrs.to), [pn])
  assert.deepEqual(f.upserts, [])
})

test('fallback rejects unverified mappings and companions before an alternate key IQ', async t => {
  const owner = userNode(ownPn, [], ownLid)
  const target = userNode(pn, [device(2, { 'key-index': '1' })], lid)
  const hosted = userNode(pn, [device(2, { 'key-index': '1', is_hosted: 'true' })], lid)
  for (const identityUsers of [
    [], [owner, owner], [owner, userNode(pn, [], undefined)], [owner, userNode(pn, [], ownLid)],
    [owner, userNode(pn, [device(2, { 'key-index': '1.5' })], lid)],
    [owner, userNode(pn, [], 'bad@host')], [owner, userNode(pn, [], lid)], [owner, hosted],
    [userNode(ownPn, [], '15555550555@lid'), target],
    [owner, userNode('15555550555@s.whatsapp.net', [], lid)],
  ]) {
    const f = fixture({ users: [owner, target], beforeKeyReply: refuseFirstKeyQuery, identityUsers })
    const send = await consoleApp(t, () => f.sock)
    assert.equal((await send(pn)).statusCode, 502)
    assert.equal(f.queries.length, 1)
    assert.equal(f.identityQueries.length, 1)
    assert.equal(f.sessions.size, 0)
    assert.deepEqual(f.sent, [])
  }
})

test('alternate key replies must match every requested LID and device exactly once', async t => {
  for (const changeBundles of [
    users => users.slice(1),
    users => [users[0], users[0]],
    users => [...users, { ...users[0], attrs: { jid: deviceJid(lid, 7) } }],
    users => [users[0], { ...users[1], attrs: { jid: deviceJid(ownLid, 2) } }],
    users => [users[0], { ...users[1], content: [{ tag: 'error', attrs: { code: '400', text: 'bad-request' } }] }],
  ]) {
    const f = fixture({ beforeKeyReply: refuseFirstKeyQuery, changeBundles,
      identityUsers: [userNode(pn, [], lid), userNode(ownPn, [], ownLid)] })
    const send = await consoleApp(t, () => f.sock)
    assert.equal((await send(pn)).statusCode, 502)
    assert.equal(f.queries.length, 2)
    assert.equal(f.sessions.size, 0)
    assert.deepEqual(f.sent, [])
  }
})

test('similar errors outside the refused key query never trigger fallback or replay', async t => {
  for (const [options, writes] of [
    [{ beforeKeyReply: () => keyRefusal(403) }, 0],
    [{ beforeKeyReply: () => { throw new Error('Timed out') } }, 0],
    [{ beforeKeyReply: () => keyRefusal(400, 'different-error') }, 0],
    [{ beforeKeyReply: () => { throw Object.assign(new Error('bad-request'), { data: 400 }) } }, 0],
    [{ sessionRead: () => keyRefusal() }, 0],
    [{ changeBundles: users => users.map(u => ({ ...u, content: [{ tag: 'error', attrs: { code: '400', text: 'bad-request' } }] })) }, 0],
    [{ beforeEncryption: () => keyRefusal() }, 0],
    [{ afterWrite: () => keyRefusal() }, 1],
  ]) {
    const f = fixture(options)
    const send = await consoleApp(t, () => f.sock)
    assert.equal((await send(pn)).statusCode, 502)
    assert.deepEqual(f.identityQueries, [])
    assert.equal(f.sent.length, writes)
    assert.ok(f.queries.length <= 1)
  }
})

test('a LID console send and a native PN caller both keep native refusal behavior', async t => {
  const f = fixture({ beforeKeyReply: () => keyRefusal() })
  const send = await consoleApp(t, () => f.sock)
  assert.equal((await send(lid)).statusCode, 502)
  await assert.rejects(f.sock.sendMessage(pn, { text: 'fixture' }), /bad-request/)
  assert.equal(f.queries.length, 2)
  assert.deepEqual(f.identityQueries, [])
  assert.deepEqual(f.sent, [])
})

test('Signal encrypts for the original phone devices using their verified LID bundles', async () => {
  const { queryPhoneDmKeys } = await import('../src/wa/dmKeys.js')
  const { Curve, signedKeyPair, encodeBigEndian, xmppSignedPreKey, xmppPreKey,
    parseAndInjectE2ESessions, DEFAULT_CONNECTION_CONFIG } = await import('@whiskeysockets/baileys')

  // Each synthetic endpoint has its own ephemeral Signal keys and memory store.
  function endpoint(registrationId) {
    const signedIdentityKey = Curve.generateKeyPair()
    const signedPreKey = signedKeyPair(signedIdentityKey, 1)
    const preKey = Curve.generateKeyPair()
    const store = { 'pre-key': { 1: preKey } }
    const repo = DEFAULT_CONNECTION_CONFIG.makeSignalRepository({
      creds: { registrationId, signedIdentityKey, signedPreKey },
      keys: {
        get: async (type, ids) => Object.fromEntries(ids.map(id => [id, store[type]?.[id]])),
        set: async data => {
          for (const [type, values] of Object.entries(data)) Object.assign(store[type] ||= {}, values)
        },
      },
    })
    const bundle = jid => ({
      tag: 'user', attrs: { jid }, content: [
        { tag: 'registration', attrs: {}, content: encodeBigEndian(registrationId) },
        { tag: 'identity', attrs: {}, content: signedIdentityKey.public },
        xmppSignedPreKey(signedPreKey), xmppPreKey(preKey, 1),
      ],
    })
    return { repo, bundle }
  }

  const sender = endpoint(1), linkedPhone = endpoint(2), recipient = endpoint(3)
  const recipientDevice = deviceJid(pn, 2)
  const requested = [recipientDevice, ownPn]
  const socket = {
    authState: { creds: { me: { id: ownDevice, lid: ownLid } } },
    executeUSyncQuery: query => parseResponse(query, [
      userNode(ownPn, [], ownLid), userNode(pn, [device(2, { 'key-index': '1' })], lid),
    ]),
    async query(iq) {
      const jids = iq.content[0].content.map(node => node.attrs.jid)
      if (jids[0] === recipientDevice) keyRefusal()
      assert.deepEqual(jids, [deviceJid(lid, 2), ownLid])
      return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'list', attrs: {},
        content: [linkedPhone.bundle(ownLid), recipient.bundle(deviceJid(lid, 2))] }] }
    },
  }
  const response = await queryPhoneDmKeys(socket, pn, {
    tag: 'iq', attrs: { to: '@s.whatsapp.net', xmlns: 'encrypt', type: 'get' },
    content: [{ tag: 'key', attrs: {}, content: requested.map(jid => ({ tag: 'user', attrs: { jid } })) }],
  })
  await parseAndInjectE2ESessions(response, sender.repo)
  for (const [jid, receiver] of [[ownPn, linkedPhone], [recipientDevice, recipient]]) {
    const data = Buffer.from('offline test for ' + jid)
    const encrypted = await sender.repo.encryptMessage({ jid, data })
    const decrypted = await receiver.repo.decryptMessage({ jid: ownDevice, ...encrypted })
    assert.deepEqual(Buffer.from(decrypted), data)
  }
})
