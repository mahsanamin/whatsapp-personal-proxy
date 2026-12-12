import { queryPhoneDmKeys } from '../wa/dmKeys.js'
import { sendMessage } from '../wa/send.js'
import { ensureConnected } from '../wa/client.js'

export default async function consoleSendRoutes(fastify, { getSocket = ensureConnected }) {
  fastify.post('/send', { preHandler: fastify.requireSession }, async (request, reply) => {
    const { jid, message } = request.body || {}
    if (typeof jid !== 'string' || !jid || typeof message !== 'string' || !message) {
      return reply.code(400).send({ error: 'Fields "jid" and "message" required', code: 'BAD_INPUT' })
    }
    const sock = getSocket()
    if (!sock) return reply.code(503).send({ error: 'WhatsApp not connected', code: 'WA_DISCONNECTED' })

    try {
      const options = /^[0-9]+@s\.whatsapp\.net$/.test(jid) ? { wppQueryPhoneDmKeys: queryPhoneDmKeys } : undefined
      const result = await sendMessage(sock, jid, { text: message }, options)
      const messageId = result?.key?.id
      if (typeof messageId === 'string' && messageId.length) return { ok: true, messageId }
    } catch {
      // The send outcome may be unknown. Never retry through another JID.
    }
    request.log.warn('WhatsApp did not confirm the console send')
    return reply.code(502).send({ error: 'WhatsApp did not confirm the send', code: 'WA_SEND_FAILED' })
  })
}
