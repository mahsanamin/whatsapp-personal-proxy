import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import pino from 'pino'

// Exercise the installed key lookup without creating a WebSocket. This is
// the boundary the old 6.x console-only install patch used to intercept.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/Socket/messages-send.js') && specifier === './newsletter.js') {
      return {
        url: 'data:text/javascript,export const makeNewsletterSocket = config => config.offlineSocket',
        shortCircuit: true,
      }
    }
    return nextResolve(specifier, context)
  },
})
const { makeMessagesSocket } = await import('@whiskeysockets/baileys/lib/Socket/messages-send.js')
hook.deregister()

test('native key lookup uses mapped LID devices and leaves warm sessions alone', async () => {
  const pn = '15555550102@s.whatsapp.net'
  const companion = '15555550102:2@s.whatsapp.net'
  const lid = '15555550202:2@lid'
  const requested = []
  const refusal = new Error('fixture refusal')
  const sock = makeMessagesSocket({
    logger: pino({ level: 'silent' }),
    offlineSocket: {
      registerSocketEndHandler() {},
      registerConnectionEndHandler() {},
      signalRepository: {
        validateSession: async jid => ({ exists: jid === pn }),
        lidMapping: {
          getLIDForPN: async () => lid,
          async getLIDsForPNs(jids) {
            assert.deepEqual(jids, [companion])
            return [{ pn: companion, lid }]
          },
        },
      },
      async query(node) {
        assert.equal(node.attrs.xmlns, 'encrypt')
        requested.push(node.content[0].content.map(user => user.attrs.jid))
        throw refusal
      },
    },
  })
  await sock.assertSessions([pn])
  assert.deepEqual(requested, [])
  await assert.rejects(sock.assertSessions([pn, companion, companion]), err => err === refusal)
  assert.deepEqual(requested, [[lid]])
})
