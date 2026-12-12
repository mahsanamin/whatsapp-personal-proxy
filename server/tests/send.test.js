import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sendMessage } from '../src/wa/send.js'

const jid = '15555550100@s.whatsapp.net'
const content = { text: 'hello' }

test('the wrapper passes through the message and options without flushing the socket buffer', async () => {
  const options = { messageId: 'SYNTHETIC-ID' }
  const result = { key: { id: options.messageId, remoteJid: jid } }
  const sock = {
    async sendMessage(...args) {
      assert.deepEqual(args, [jid, content, options])
      return result
    },
    ev: { flush: () => assert.fail('Baileys owns the buffer') },
  }
  assert.equal(await sendMessage(sock, jid, content, options), result)
})

test('a send error is passed back to the caller', async () => {
  const failure = new Error('refused')
  const sock = { sendMessage: async () => { throw failure } }
  await assert.rejects(sendMessage(sock, jid, content), err => err === failure)
})

test('outbound callers leave the Baileys event buffer alone', () => {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')
  for (const file of ['api/consoleSend.js', 'api/sendText.js', 'api/media.js', 'api/actions.js', 'wa/autoreply.js', 'wa/send.js']) {
    const src = read(`../src/${file}`)
    assert.doesNotMatch(src, /\.ev\??\.flush|\.messageMutex/, file)
  }
})
