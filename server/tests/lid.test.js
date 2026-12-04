import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lidPairsFromKey } from '../src/util/lidPairs.js'

// These pin the two mistakes that made every contact show up twice: reading
// message-key fields that the running Baileys does not emit, and listing the
// two addresses of one person as two chats. Both were invisible in unit tests
// until they were pinned as source-level contracts, because the bug was a
// wrong field *name* rather than wrong logic.
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const pnA = '15555550101@s.whatsapp.net'
const lidA = '15555550201@lid'
const pnB = '15555550102@s.whatsapp.net'
const lidB = '15555550202@lid'

test('client.js learns LID pairs through lidPairsFromKey', () => {
  const src = read('../src/wa/client.js')
  assert.ok(src.includes('lidPairsFromKey(msg.key)'), 'live messages no longer feed lid_map from their keys')
})

test('a Baileys 7 direct-chat key pairs remoteJid with remoteJidAlt, either way round', () => {
  assert.deepEqual(lidPairsFromKey({ remoteJid: lidA, remoteJidAlt: pnA, fromMe: false }), [{ lid: lidA, pn: pnA }])
  assert.deepEqual(lidPairsFromKey({ remoteJid: pnA, remoteJidAlt: lidA, fromMe: false }), [{ lid: lidA, pn: pnA }])
})

test('a Baileys 7 group key pairs participant with participantAlt', () => {
  const key = { remoteJid: '120363000000000001@g.us', participant: lidB, participantAlt: pnB, fromMe: false }
  assert.deepEqual(lidPairsFromKey(key), [{ lid: lidB, pn: pnB }])
})

test('our own direct message never pairs the chat with our own alt address', () => {
  // Baileys fills remoteJidAlt from the sender, which is us.
  assert.deepEqual(lidPairsFromKey({ remoteJid: lidA, remoteJidAlt: pnB, fromMe: true }), [])
  assert.deepEqual(lidPairsFromKey({ remoteJid: lidA, senderPn: pnB, fromMe: true }), [])
})

test('keys stored under Baileys 6.7.x still yield their pairs', () => {
  assert.deepEqual(lidPairsFromKey({ remoteJid: lidA, senderPn: pnA }), [{ lid: lidA, pn: pnA }])
  assert.deepEqual(lidPairsFromKey({ remoteJid: pnA, senderLid: lidA }), [{ lid: lidA, pn: pnA }])
  assert.deepEqual(
    lidPairsFromKey({ remoteJid: '1@g.us', participant: lidB, participantPn: pnB, participantLid: lidB }),
    [{ lid: lidB, pn: pnB }],
    'the same pair seen twice is reported once',
  )
})

test('nothing is paired when both sides are the same kind or one is missing', () => {
  assert.deepEqual(lidPairsFromKey({ remoteJid: pnA, remoteJidAlt: pnB }), [])
  assert.deepEqual(lidPairsFromKey({ remoteJid: '1@g.us', participant: lidB }), [])
  assert.deepEqual(lidPairsFromKey({ remoteJid: lidA, remoteJidAlt: '12345@newsletter' }), [])
  assert.deepEqual(lidPairsFromKey(undefined), [])
  assert.deepEqual(lidPairsFromKey({ remoteJid: lidA, remoteJidAlt: { not: 'a string' } }), [])
})

test('the installed Baileys still names the alt fields lidPairsFromKey reads', () => {
  // The bug this guards: reading key fields the running Baileys does not emit
  // empties lid_map without any error, and every contact shows up twice.
  const decode = readFileSync(new URL('./Utils/decode-wa-message.js', import.meta.resolve('@whiskeysockets/baileys')), 'utf8')
  for (const field of ['remoteJidAlt:', 'participantAlt:']) {
    assert.ok(decode.includes(field), `Baileys no longer sets key.${field.slice(0, -1)}; update util/lidPairs.js`)
  }
})

test('the chat list collapses a contact\'s two addresses into one row', () => {
  const src = read('../src/api/channels.js')
  assert.ok(src.includes('canonicalJidMap'), 'channel list no longer canonicalises JIDs')
  assert.ok(src.includes('alt_jids'), 'merged rows no longer report the addresses they absorbed')
})

test('chat search matches a contact by either of its addresses', () => {
  const src = read('../src/api/channels.js')
  assert.ok(
    src.includes('FROM lid_map m'),
    'search dropped its lid_map join, so one address of a chat is filtered out before the merge',
  )
})

test('message reads span every address of a conversation', () => {
  const src = read('../src/api/messages.js')
  assert.ok(src.includes('expandJids'), 'reads no longer expand across LID and phone-number JIDs')
})

test('linkage is read from stored credentials, not the live socket', () => {
  const src = read('../src/wa/client.js')
  const body = src.match(/export function isLinked\(\)\s*\{([\s\S]*?)\n\}/)
  assert.ok(body, 'isLinked() not found')
  assert.ok(
    !body[1].includes('currentSock'),
    'isLinked reads the socket again; it is null during the post-pairing restart, ' +
    'which makes a freshly linked account look unlinked',
  )
})

test('signal keys are cached', () => {
  const src = read('../src/wa/client.js')
  assert.ok(
    src.includes('makeCacheableSignalKeyStore'),
    'uncached signal keys cause decrypt failures and "Device out of sync" on the phone',
  )
})

test('numeric values are not leaked into JSX as bare truthiness', () => {
  const src = readFileSync(new URL('../../ui/src/pages/Workspace.jsx', import.meta.url), 'utf8')
  // `a && b && 0` evaluates to 0, and React renders that as a visible "0".
  // Every guard on a SQLite integer must be coerced or compared.
  assert.ok(
    src.includes('const showSender = Boolean('),
    'showSender is truthiness-chained onto is_from_me (0/1) again; it renders a stray 0',
  )
  assert.ok(
    !/\{msg\.media_size &&/.test(src),
    'media_size guarded by bare truthiness renders a stray 0 when the size is 0',
  )
})

test('an outgoing message reconciles with its WebSocket echo', () => {
  const src = readFileSync(new URL('../../ui/src/pages/Workspace.jsx', import.meta.url), 'utf8')
  assert.ok(
    src.includes('res.messageId'),
    'handleSend no longer adopts the real message id, so the echo draws a second bubble',
  )
})

test('the WebSocket hook calls the current handlers, not the ones from first render', () => {
  const src = readFileSync(new URL('../../ui/src/ws/useWebSocket.js', import.meta.url), 'utf8')
  assert.ok(
    src.includes('handlers.current'),
    'handlers captured in the mount effect see activeJid as null forever',
  )
  assert.ok(
    src.includes('setTimeout(connect'),
    'a dropped socket must reconnect, not just clear its ref',
  )
})

test('console sessions are persisted, not held in memory', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  assert.ok(
    src.includes('SqliteSessionStore'),
    'the default in-memory store signs the owner out on every restart',
  )
})

test('messages carry a resolved sender name, not a raw JID', () => {
  const src = readFileSync(new URL('../src/api/messages.js', import.meta.url), 'utf8')
  assert.ok(src.includes('from_name'), 'message reads no longer resolve the sender name')
  assert.ok(src.includes('resolveNames'), 'sender names are no longer resolved through lid_map')
})

test('sender names resolve through the canonical address', () => {
  const src = readFileSync(new URL('../src/db/lidmap.js', import.meta.url), 'utf8')
  const fn = src.slice(src.indexOf('export function resolveNames'))
  assert.ok(
    fn.includes('canonicalJidMap'),
    'without canonicalising, one contact reads as its address-book name on one ' +
    'address and its pushName on the other',
  )
})

test('a sender label is only drawn in group chats', () => {
  const src = readFileSync(new URL('../../ui/src/pages/Workspace.jsx', import.meta.url), 'utf8')
  assert.ok(
    /const showSender = Boolean\(\s*isGroupChat/.test(src),
    'a one-to-one chat has one other participant; labelling every bubble is noise',
  )
  assert.ok(
    src.includes('msg.from_name ||'),
    'the bubble shows the raw JID again instead of preferring the resolved name',
  )
})

test('getMessage only hands Baileys messages this account sent', () => {
  // Baileys re-sends whatever getMessage returns when a peer asks for a retry.
  // A received message returned here could be re-sent under our identity
  // (GHSA-mchp-4q3r-rw7m).
  const src = read('../src/wa/client.js')
  const body = src.match(/getMessage: async \(key\) => \{([\s\S]*?)\n    \},/)
  assert.ok(body, 'getMessage not found')
  assert.match(body[1], /is_from_me = 1/, 'getMessage can return a received message')
})
