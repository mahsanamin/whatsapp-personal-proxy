import { sendMessage } from '../wa/send.js'
import { ensureConnected, recordSentMessage } from '../wa/client.js'

export default async function consoleSendRoutes(fastify, { getSocket = ensureConnected, recordSent = recordSentMessage }) {
  fastify.post('/send', { preHandler: fastify.requireSession }, async (request, reply) => {
    const { jid, message } = request.body || {}
    if (typeof jid !== 'string' || !jid || typeof message !== 'string' || !message) {
      return reply.code(400).send({ error: 'Fields "jid" and "message" required', code: 'BAD_INPUT' })
    }
    const sock = getSocket()
    if (!sock) return reply.code(503).send({ error: 'WhatsApp not connected', code: 'WA_DISCONNECTED' })

    let result
    try {
      result = await sendMessage(sock, jid, { text: message })
    } catch {
      // The send outcome may be unknown. Never retry through another JID.
    }
    const messageId = result?.key?.id
    if (typeof messageId === 'string' && messageId.length) {
      recordSent(result)
      return { ok: true, messageId }
    }
    request.log.warn('WhatsApp did not confirm the console send')
    return reply.code(502).send({ error: 'WhatsApp did not confirm the send', code: 'WA_SEND_FAILED' })
  })
}
