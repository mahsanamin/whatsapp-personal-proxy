import { requireSession } from '../middleware/session.js'
import { ensureConnected, recordSentMessage } from '../wa/client.js'
import { sendMessage } from '../wa/send.js'

export default async function consoleSendRoutes(fastify, {
  connectedSocket = ensureConnected,
  recordSent = recordSentMessage,
} = {}) {
  fastify.post('/send', { preHandler: requireSession }, async (request, reply) => {
    const { jid, message } = request.body || {}
    if (!jid || !message) {
      return reply.code(400).send({ error: 'Fields "jid" and "message" required', code: 'BAD_INPUT' })
    }
    const sock = connectedSocket()
    if (!sock) {
      return reply.code(503).send({ error: 'WhatsApp not connected', code: 'WA_DISCONNECTED' })
    }
    let result
    try {
      result = await sendMessage(sock, jid, { text: message })
    } catch (err) {
      request.log.warn({ statusCode: err?.output?.statusCode }, 'WhatsApp console send failed')
      return reply.code(502).send({ error: 'WhatsApp could not send the message', code: 'SEND_FAILED' })
    }
    recordSent(result)
    return { ok: true, messageId: result.key.id }
  })
}
