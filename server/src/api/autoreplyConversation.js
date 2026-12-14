import { createHash, randomUUID } from 'node:crypto'
import { requireSession } from '../middleware/session.js'
import { toJid } from '../util/jid.js'
import { canonicalJid, expandJids } from '../db/lidmap.js'
import { getRuleSet, getServerLimits, isAllowlisted } from '../db/autoreply.js'
import { isOwnJid } from '../wa/client.js'
import { senderIdentity, writeGeneratedReply } from '../wa/autoreply.js'
import {
  conversationStart, decide, HANDOFF_RULE_ID, nextLoopStreak, scopeRefusal, textHash, validateRuleSet,
} from '../util/autoreply.js'

const UNKNOWN = 'simulated-unknown@s.whatsapp.net'
const HOUR = 3_600_000
const MAX_TURNS = 40
const TTL = 30 * 60_000

// Every count comes from this test alone. A queued turn can advance its clock
// without delaying the HTTP response or scheduling a delivery.
function testStats(turns, since, at, text, arrived, floodSeconds) {
  const sent = turns.filter(turn => turn.reply)
  const recent = sent.filter(turn => turn.at >= since)
  const ruleLastReplyAt = Object.fromEntries(sent.map(turn => [turn.rule, turn.at]))
  const countSince = cutoff => sent.filter(turn => turn.at > cutoff).length
  const hash = textHash(text)
  const floodStart = at - floodSeconds * 1000
  return {
    replyTimes: sent.map(turn => turn.at).reverse(),
    lastReplyAt: sent.at(-1)?.at,
    ruleLastReplyAt,
    rulesReplied: Object.keys(ruleLastReplyAt),
    sameTextRuleIds: recent.filter(turn => hash && textHash(turn.text) === hash).map(turn => turn.rule),
    conversationReplies: recent.filter(turn => turn.rule !== HANDOFF_RULE_ID).length,
    conversationHandoffSent: recent.some(turn => turn.rule === HANDOFF_RULE_ID),
    conversationLastReplyAt: recent.at(-1)?.at,
    floodCount: Number(arrived >= floodStart) + turns.filter(turn => turn.arrived >= floodStart).length,
    globalRepliesLastHour: countSince(at - HOUR),
    contactRepliesLastHour: countSince(at - HOUR),
    contactRepliesLastDay: countSince(at - 24 * HOUR),
  }
}

export default async function conversationRoutes(app) {
  // Opaque continuations bind server-created history to the session, sender
  // and exact saved template. Older snapshots are safe to retry or abandon.
  const snapshots = new Map()
  function forget(id) {
    clearTimeout(snapshots.get(id)?.timer)
    snapshots.delete(id)
  }
  app.addHook('onClose', async () => {
    for (const id of snapshots.keys()) forget(id)
  })

  app.post('/autoreply/conversation', {
    preHandler: requireSession,
    bodyLimit: 24_576,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const body = request.body || {}
    const bad = message => reply.code(400).send({ code: 'BAD_INPUT', error: message })
    if (Object.keys(body).some(key => !['ruleset_id', 'sender', 'text', 'continuation'].includes(key))) {
      return bad('Unexpected test field')
    }
    if (typeof body.ruleset_id !== 'string' || !body.ruleset_id) return bad('Select a rule set')
    if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000) return bad('Enter 1 to 4000 characters')
    const unknown = body.sender === 'unknown'
    const jid = unknown ? UNKNOWN : toJid(body.sender)
    if (!unknown && !/^\d+@(s\.whatsapp\.net|lid)$/.test(jid)) return bad('Select a direct contact or enter a number')
    const chat = unknown ? UNKNOWN : canonicalJid(jid)
    const row = getRuleSet(body.ruleset_id)
    if (!row) return reply.code(404).send({ code: 'NOT_FOUND', error: 'Rule set not found' })
    const { ruleSet, ok } = validateRuleSet(row.template)
    if (!ok) return bad('The selected rule set has an invalid template')
    const binding = JSON.stringify([request.session.sessionId, chat, row.id, createHash('sha256').update(row.template).digest('hex')])
    const prior = snapshots.get(body.continuation)
    if (body.continuation !== undefined && (!prior || prior.binding !== binding)) {
      return reply.code(409).send({ code: 'TEST_RESET', error: 'This test has changed or expired. Reset to start again.' })
    }
    const turns = prior?.turns || []
    if (turns.length >= MAX_TURNS) return bad('This test has reached 40 turns. Reset to start again.')
    const aliases = unknown ? [] : expandJids(chat)
    const sender = unknown ? { senderName: null, senderSaved: false } : senderIdentity(chat)
    const message = { ...sender, chatAliases: aliases, type: 'text', text: body.text }
    const scope = scopeRefusal(ruleSet.scope, {
      chatJid: chat, aliases, allowlisted: !unknown && isAllowlisted(aliases), isOwn: !unknown && isOwnJid(chat),
    })
    const arrived = Date.now() + (prior?.offset || 0)
    let at = arrived
    const options = ruleSet.options
    const start = conversationStart({
      previousStart: prior?.start, lastIncomingAt: turns.at(-1)?.arrived, nowMs: arrived, gapMinutes: options.conversation.gap_minutes,
    })
    const lastAnswer = turns.findLast(turn => turn.reply)
    const loop = nextLoopStreak({
      previousStreak: prior?.loop.streak, checkedSentAt: prior?.loop.checkedSentAt, lastSentAt: lastAnswer?.at,
      incomingAt: arrived, replyWithinSeconds: options.loop.reply_within_seconds,
    })
    const { limits } = getServerLimits()
    function evaluate(nowMs) {
      const stats = testStats(turns, start, nowMs, body.text, arrived, options.flood.window_seconds)
      return decide({ ruleSet, message, nowMs, limits, stats: { ...stats, loopStreak: loop.streak, contactMute: prior?.mute } })
    }
    let result = scope ? { action: 'skip', reason: scope } : evaluate(at)
    const budgetAt = result.budgetAt
    const delayUntil = budgetAt || result.retryAt
    if (delayUntil) {
      if (!budgetAt && delayUntil > arrived + limits.maxAgeSeconds * 1000) {
        result = { action: 'skip', reason: 'too_old', rule: result.rule }
      } else {
        at = delayUntil
        const queuedRule = result.rule
        result = evaluate(at)
        if (result.action === 'reply' && (!result.generate || result.rule.id !== queuedRule.id)) {
          result = { action: 'skip', reason: 'rule_changed', rule: queuedRule }
        }
      }
    }
    let generated = false
    if (result.generate) {
      const history = budgetAt ? [] : turns.flatMap(turn => {
        const incoming = { role: 'them', type: 'text', text: turn.text }
        return turn.reply ? [incoming, { role: 'bot', type: 'text', text: turn.reply }] : [incoming]
      })
      const written = await writeGeneratedReply({
        decision: result, ruleSet, message, nowMs: at, chatAliases: unknown ? [UNKNOWN] : aliases,
        testContext: { history, previousAnswer: lastAnswer?.at >= at - options.conversation.gap_minutes * 60_000 ? lastAnswer.reply : null },
      })
      result = { ...result, ...written, action: written.text ? 'reply' : 'skip' }
      generated = written.generated
    }
    const turn = { arrived, at, rule: result.rule?.id ?? null, text: body.text, reply: result.text ?? null }
    const id = randomUUID()
    if (snapshots.size >= 128) forget(snapshots.keys().next().value)
    const mute = result.mute ? { until: at + result.mute.minutes * 60_000, reason: result.mute.reason } : prior?.mute
    snapshots.set(id, {
      binding, start, loop, mute, turns: [...turns, turn], offset: (prior?.offset || 0) + at - arrived,
      timer: setTimeout(() => forget(id), TTL).unref(),
    })
    return {
      continuation: id, sender_saved: sender.senderSaved,
      decision: {
        action: result.action === 'reply' ? 'would_send' : 'skip', reason: result.reason ?? null,
        rule_id: turn.rule, reply: turn.reply, generated, fallback: Boolean(result.generate && turn.reply && !generated),
        delay_ms: at - arrived,
      },
    }
  })
}
