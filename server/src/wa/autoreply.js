import { createHash, randomUUID } from 'node:crypto'
import { generateMessageIDV2 } from '@whiskeysockets/baileys'
import pino from 'pino'
import { config } from '../config.js'
import { expandJids, canonicalJid, savedContactName } from '../db/lidmap.js'
import {
  activeRevision, isEnabled, loadActiveRuleSet, isAllowlisted, claimMessage, messageClaimed, recordManualReply,
  isBotReply, logDecision, contactSnapshot, saveContact, prune, getServerLimits,
  recordDecryptFailure, wasDecryptFailure, pruneDecryptFailures, recentMessages, ownMessageIdsSince,
  budgetFor, cancelBudget, pendingBudgets, hasBudget, takeBudget, saveBudget, claimedText,
  savedNameTokens, savedNamesFor, lastBotAnswer,
} from '../db/autoreply.js'
import { decide, liveMessageRefusal, answerRefusal, isDecryptFailure, isManualReply, scopeRefusal } from '../util/autoreply.js'
import { jidUser } from '../util/jid.js'
import { asksForSilence } from '../util/autoreplyQuality.js'
import { writeLlmReply } from '../util/autoreplyLlm.js'
import { ensureConnected, getOpenSocket, isOwnJid, recordSentMessage, toNumber, unwrapMessage } from './client.js'
import { sendMessage } from './send.js'

const RESET_GRACE = 5 * 60_000
const digest = value => createHash('sha256').update(value).digest('hex')
const account = socket => jidUser(socket?.user?.id)

const logger = pino({ level: config.waLogLevel })

// Ids of replies this process sent, recorded before the send so the echo can
// never be mistaken for the owner typing. The decision log covers restarts.
const botMessageIds = new Map()
const BOT_ID_TTL_MS = 10 * 60 * 1000

function rememberBotMessage(id, nowMs) {
  botMessageIds.set(id, nowMs)
  for (const [known, at] of botMessageIds) {
    if (nowMs - at > BOT_ID_TTL_MS) botMessageIds.delete(known)
  }
}

try {
  pruneDecryptFailures(Date.now())
} catch (err) {
  logger.warn({ err: err?.message }, 'could not prune decrypt failures')
}

/**
 * Called by ingestion for every upserted message, before it is normalized:
 * the stub left by a failed decryption is dropped by normalization, and its
 * id has to be on record before the resend arrives. Never throws.
 */
export function noteDecryptFailure(raw) {
  try {
    if (isDecryptFailure(raw)) recordDecryptFailure(raw.key.id, raw.key.remoteJid, Date.now())
  } catch (err) {
    logger.warn({ err: err?.message, id: raw?.key?.id }, 'could not record decrypt failure')
  }
}

/**
 * The sender as a rule sees them: the address-book name, and whether they are
 * saved at all. A profile name (pushName) is the sender's own choice and is
 * never used, so a reply to an unknown number cannot name them.
 */
export function senderIdentity(senderJid) {
  const name = savedContactName(senderJid)
  return { senderName: name, senderSaved: Boolean(name) }
}

/**
 * Fill in the text of a reply decision from an "llm" rule. Called only after
 * every gate and limit has passed. Returns { text, reason, generated }; text
 * null means nothing may be sent. Logs the reason, never the key or the text.
 *
 * Direct chats only. The validator already refuses an "llm" rule that can
 * reach a group; this holds even if a group gets through some other way, so
 * a group's members and their numbers never reach a model.
 */
export async function writeGeneratedReply({ decision, ruleSet, message, chatAliases, messageId, nowMs, action = 'sent', canRetry, testContext, unanswered }) {
  const response = decision.rule.response
  if (!chatAliases.length || chatAliases.some(jid => !/@(s\.whatsapp\.net|lid)$/.test(jid))) {
    const fallbackText = decision.generate.fallbackText
    logger.warn({ rule: decision.rule.id }, 'auto-reply model reply refused outside a direct chat')
    return { text: fallbackText || null, generated: false, reason: 'llm_blocked:not_direct_chat' }
  }
  const context = testContext ?? {
    history: unanswered ?? (response.context_messages > 0
      ? recentMessages({ chatAliases, excludeId: messageId, limit: response.context_messages })
      : []),
    previousAnswer: lastBotAnswer(chatAliases, action, nowMs - ruleSet.options.conversation.gap_minutes * 60_000),
  }
  const result = await writeLlmReply({
    response,
    status: decision.generate.status,
    fallbackText: decision.generate.fallbackText,
    nowMs,
    timezone: ruleSet.options.timezone,
    senderName: message.senderSaved ? message.senderName : null,
    ...context,
    incoming: { type: message.type, text: message.text, batch: Boolean(unanswered?.length) },
    canRetry,
    ownerName: config.ownerName,
    gateway: config.llmGateway,
    // In a direct chat the sender is the chat, so its saved names are theirs.
    guard: {
      contactNames: savedNameTokens(testContext ? Date.now() : nowMs),
      allowedNames: testContext && !message.senderSaved ? [] : savedNamesFor(chatAliases),
    },
  })
  if (!testContext && !result.generated) logger.warn({ rule: decision.rule.id, reason: result.reason }, 'auto-reply model reply not used')
  return result
}

// Timers never occupy the decision queue. The queue serializes decisions and
// sends so the next turn sees the reply counts committed by the previous one.
export function createAutoReplyEngine({ liveSocket = () => getOpenSocket() } = {}) {
  let queue = Promise.resolve()
  const pending = new Map()
  // These stop messages have arrived while earlier work is still on the queue.
  // Forget each notice as soon as intake processes it. A later turn can resume.
  const arrivingStops = new Map()

  function enqueue(work) {
    queue = queue.then(work).catch(err => logger.warn({ err: err?.message }, 'auto-reply failed'))
    return queue
  }

  function removePending(aliases, reason) {
    cancelBudget(aliases)
    for (const key of aliases) {
      const entry = pending.get(key)
      if (!entry) continue
      clearTimeout(entry.timer)
      pending.delete(key)
      if (entry.turn) skip(entry.turn, reason)
    }
  }

  function atCapacity() {
    if (pending.size < 128) return false
    // A mute or a rule change can invalidate a stored batch outside this queue.
    for (const [key, entry] of pending) {
      if (entry.token && !hasBudget(entry.token)) {
        clearTimeout(entry.timer)
        pending.delete(key)
      }
    }
    return pending.size >= 128
  }

  function defer(turn, retryAt, maxAgeSeconds) {
    if (retryAt > turn.sentAtSeconds * 1000 + maxAgeSeconds * 1000) return skip(turn, 'too_old')
    const aliases = expandJids(turn.chatJid)
    removePending(aliases, 'coalesced')
    if (atCapacity()) return skip(turn, 'pending_limit')
    const key = canonicalJid(aliases[0])
    schedule(key, { turn }, retryAt, () => runLlm(turn))
  }

  function schedule(key, entry, due, run) {
    clearTimeout(pending.get(key)?.timer)
    pending.set(key, entry)
    entry.timer = setTimeout(() => enqueue(() => {
      if (pending.get(key) !== entry) return
      pending.delete(key)
      return run()
    }), Math.max(0, due - Date.now()))
    entry.timer.unref?.()
  }

  function armBudget(key, batch, token, due) {
    schedule(key, { batch, token, due }, due, async () => {
      if (!hasBudget(token)) return
      // A reconnect re-arms persisted work. Never poll a closed socket.
      const socket = liveSocket()
      if (!socket && Date.now() <= due + RESET_GRACE) return
      try {
        const active = loadActiveRuleSet()
        if (!active?.ruleSet || active.row.id !== batch.set || active.row.mode !== 'live'
            || digest(active.row.template) !== batch.template || account(socket) !== batch.account) return
        const aliases = expandJids(batch.chat)
        if (!aliases.includes(key)) return
        const messages = batch.items.map(item => claimedText(item.id))
        if (messages.some((msg, i) => !msg?.body || !aliases.includes(msg.jid)
            || digest(msg.body) !== batch.items[i].hash || wasDecryptFailure(batch.items[i].id))) return
        const last = messages.at(-1)
        const base = { at: Date.now(), chat_jid: batch.chat, message_id: batch.items.at(-1).id,
          ruleset_id: batch.set, ruleset_name: active.row.name, rule_id: batch.rule, text_hash: batch.textHash }
        const turn = { ...active, base, chatJid: batch.chat, senderJid: last.from_jid, text: last.body,
          type: 'text', receivedAtMs: batch.firstAt, revision: activeRevision(), socket, token, due,
          firstId: batch.firstId, unanswered: messages.slice(0, -1).map(msg => ({ role: 'them', type: 'text', text: msg.body })) }
        await runLlm(turn)
      } finally {
        takeBudget(token)
      }
    })
  }

  function restoreBudgets() {
    return enqueue(() => {
      for (const { contact, token, due, batch } of pendingBudgets()) {
        if (due + RESET_GRACE < Date.now() || due > Date.now() + 86_400_000) {
          takeBudget(token)
          continue
        }
        try {
          armBudget(contact, JSON.parse(batch), token, due)
        } catch {
          takeBudget(token)
        }
      }
    })
  }

  function deferBudget(turn, decision) {
    const { chatJid, row, base, socket, receivedAtMs } = turn
    const aliases = expandJids(chatJid)
    const key = canonicalJid(chatJid)
    const old = aliases.map(jid => pending.get(jid)).find(entry => entry?.token && hasBudget(entry.token))
    if (!aliases.some(jid => pending.has(jid)) && atCapacity()) return skip(turn, 'pending_limit')
    const template = digest(row.template)
    const prior = old?.batch
    const keep = prior && prior.rule === base.rule_id && prior.set === row.id && prior.template === template
      && prior.account === account(socket) && old.due + RESET_GRACE >= Date.now()
      && !ownerWroteSince(aliases, { receivedAtMs: prior.firstAt, firstId: prior.firstId }, getServerLimits().limits.maxAgeSeconds)
    const history = decision.rule.response.context_messages
    const items = keep && history ? prior.items.slice(-history) : []
    items.push({ id: base.message_id, hash: digest(turn.text) })
    const batch = { items, chat: chatJid, set: row.id, rule: base.rule_id, template, account: account(socket),
      firstAt: keep ? prior.firstAt : receivedAtMs, firstId: keep ? prior.firstId : base.message_id, textHash: base.text_hash }
    const token = randomUUID()
    removePending(aliases, 'coalesced')
    saveBudget(key, token, decision.budgetAt, batch)
    armBudget(key, batch, token, decision.budgetAt)
  }

  function skip(turn, reason) {
    logDecision({ ...turn.base, at: Date.now(), action: 'skipped', reason })
  }

  function checkTurn(turn, initial) {
    const { row, chatJid } = turn
    const refused = preSendRefusal(row, chatJid)
    if (refused) return { reason: refused }
    if (activeRevision() !== turn.revision) return { reason: 'ruleset_changed' }
    if (row.mode === 'live' && (!turn.socket || turn.socket !== liveSocket())) return { reason: 'wa_disconnected' }
    const aliases = expandJids(chatJid)
    if (aliases.some(jid => arrivingStops.has(jid))) return { reason: 'llm_stop_requested' }
    const nowMs = Date.now()
    const { limits } = getServerLimits()
    if (turn.token) {
      if (!hasBudget(turn.token)) return { reason: 'cancelled' }
      if (nowMs > turn.due + RESET_GRACE || nowMs < turn.due) return { reason: 'too_old' }
    } else if (nowMs - turn.sentAtSeconds * 1000 > limits.maxAgeSeconds * 1000) return { reason: 'too_old' }
    if (ownerWroteSince(aliases, turn, limits.maxAgeSeconds)) return { reason: 'manual_reply_pause' }
    if (initial) return initial
    if (wasDecryptFailure(turn.base.message_id)) return { reason: 'redelivered' }
    const message = { type: turn.type, text: turn.text, chatAliases: aliases, ...senderIdentity(turn.senderJid) }
    const { stats } = contactSnapshot({
      ruleSet: turn.ruleSet, rulesetId: row.id, chatJid, senderJid: turn.senderJid, text: turn.text,
      action: row.mode === 'live' ? 'sent' : 'dry_run', nowMs, alreadyIngested: true,
    })
    const decision = decide({ ruleSet: turn.ruleSet, message, nowMs, stats, limits })
    if (decision.rule?.id !== turn.base.rule_id || !decision.generate) {
      if (!turn.token && decision.retryAt && decision.rule.id === turn.base.rule_id) return { retryAt: decision.retryAt, limits }
      return { reason: decision.reason || decision.mute?.reason || 'rule_changed' }
    }
    return { decision, message, nowMs }
  }

  async function runLlm(turn, initial) {
    const check = checkTurn(turn, initial)
    if (check.reason) return skip(turn, check.reason)
    if (check.retryAt) return defer(turn, check.retryAt, check.limits.maxAgeSeconds)
    const { decision, message, nowMs } = check
    if (!turn.token) removePending(message.chatAliases, 'coalesced')
    function changedContext(latest) {
      if (message.chatAliases.some(jid => !latest.message.chatAliases.includes(jid))) return 'scope:aliases_changed'
      if (latest.decision.generate.status !== decision.generate.status || latest.message.senderName !== message.senderName) return 'context_changed'
      return null
    }
    const written = await writeGeneratedReply({
      decision, ruleSet: turn.ruleSet, message, chatAliases: message.chatAliases, messageId: turn.base.message_id, nowMs,
      action: turn.row.mode === 'live' ? 'sent' : 'dry_run',
      unanswered: turn.unanswered,
      canRetry: () => {
        const latest = checkTurn(turn)
        return Boolean(latest.decision && !changedContext(latest))
      },
    })
    if (!written.text) return skip(turn, written.reason)
    const latest = checkTurn(turn)
    if (latest.reason) return skip(turn, latest.reason)
    if (latest.retryAt) return defer(turn, latest.retryAt, latest.limits.maxAgeSeconds)
    const changed = changedContext(latest)
    if (changed) return skip(turn, changed)
    // Commit consumption before network I/O. A crash or uncertain send cannot replay it.
    if (turn.token && !takeBudget(turn.token)) return
    return deliver(turn.row, turn.chatJid, { ...turn.base, at: Date.now() }, written, turn.socket)
  }

  function onMessageIngested(raw, normalized, upsertType) {
    const receivedAtMs = Date.now()
    const revision = activeRevision()
    const socket = liveSocket()
    // Only a fresh, in-scope stop matching an LLM rule can interrupt generation.
    // Preview it without claiming the ID or changing counters out of order.
    let stopKey
    if (!normalized?.is_from_me && normalized?.type === 'text' && asksForSilence(normalized.body)
        && handle(raw, normalized, upsertType, receivedAtMs, revision, socket, true)) {
      stopKey = expandJids(normalized.jid)[0]
      arrivingStops.set(stopKey, normalized.id)
    }
    return enqueue(() => {
      if (stopKey && arrivingStops.get(stopKey) === normalized.id) arrivingStops.delete(stopKey)
      return handle(raw, normalized, upsertType, receivedAtMs, revision, socket)
    })
  }

  function handle(raw, normalized, upsertType, receivedAtMs, revision, socket, previewStop = false) {
    const nowMs = Date.now()
    const sentAtSeconds = toNumber(raw?.messageTimestamp)
    // Read per message, so a limit changed in the console applies without a restart.
    const { limits } = getServerLimits()
    const { maxAgeSeconds } = limits

    if (normalized?.is_from_me) {
      // Cheap test first: history replays thousands of own messages on a reconnect.
      if (!isManualReply({ message: normalized, sentAtSeconds, nowMs, maxAgeSeconds, isBotMessage: false })) return
      const id = normalized.id
      if (botMessageIds.has(id) || isBotReply(id)) return
      removePending(expandJids(normalized.jid), 'manual_reply_pause')
      recordManualReply(canonicalJid(normalized.jid), nowMs)
      return
    }

    if (!isEnabled()) return
    if (liveMessageRefusal({ upsertType, message: normalized, raw })) return

    const active = loadActiveRuleSet()
    if (!active?.ruleSet) return
    const { row, ruleSet } = active

    if (previewStop) {
      if (messageClaimed(normalized.id)) return
    } else {
      if (!claimMessage(normalized.id, nowMs)) return
      prune(nowMs)
    }

    const chatJid = normalized.jid
    const aliases = expandJids(chatJid)
    const outOfScope = scopeRefusal(ruleSet.scope, {
      chatJid, aliases, allowlisted: isAllowlisted(aliases), isOwn: isOwnJid(chatJid),
    })
    if (outOfScope && previewStop) return
    if (outOfScope === 'blocklisted') {
      logDecision({ at: nowMs, chat_jid: chatJid, message_id: normalized.id, ruleset_id: row.id, ruleset_name: row.name, action: 'skipped', reason: 'blocklisted' })
      return
    }
    // Other out-of-scope chats are not logged: that would record every message
    // from everyone.
    if (outOfScope) return

    // Every condition for a clear, live message, checked before any rule.
    const refused = answerRefusal({
      message: normalized,
      content: unwrapMessage(raw?.message),
      redelivered: wasDecryptFailure(normalized.id),
      sentAtSeconds, receivedAtMs, nowMs, maxAgeSeconds,
    })
    if (refused) {
      if (previewStop) return
      logDecision({ at: nowMs, chat_jid: chatJid, message_id: normalized.id, ruleset_id: row.id, ruleset_name: row.name, action: 'skipped', reason: refused })
      return
    }

    const action = row.mode === 'live' ? 'sent' : 'dry_run'
    const sender = senderIdentity(normalized.from_jid)
    const snapshot = contactSnapshot({
      ruleSet, rulesetId: row.id, chatJid, senderJid: normalized.from_jid, text: normalized.body, action, nowMs,
    })

    const message = { type: normalized.type, text: normalized.body, chatAliases: aliases, ...sender }
    const decision = decide({
      ruleSet,
      message,
      nowMs,
      stats: snapshot.stats,
      limits,
    })

    // A dismissal can arrive outside the original rule's schedule or keywords.
    const stopsBatch = normalized.type === 'text' && asksForSilence(normalized.body) && budgetFor(aliases)
    if (previewStop) return stopsBatch || decision.reason === 'llm_stop_requested'
    if (stopsBatch) cancelBudget(aliases)
    saveContact(snapshot.contactKey, snapshot.contactUpdate, nowMs)

    const base = {
      at: nowMs, chat_jid: chatJid, message_id: normalized.id,
      ruleset_id: row.id, ruleset_name: row.name, rule_id: decision.rule?.id ?? null,
      text_hash: snapshot.textHash,
    }

    if (decision.action === 'mute') {
      const { target, minutes, reason } = decision.mute
      const key = target === 'sender' ? snapshot.floodKey : snapshot.contactKey
      saveContact(key, { muted_until: nowMs + minutes * 60_000, mute_reason: reason, ...(reason === 'loop' ? { loop_streak: 0 } : {}) }, nowMs)
      logDecision({ ...base, action: 'skipped', reason })
      return
    }
    const budget = decision.budgetAt && row.mode === 'live' && account(socket) && aliases.every(jidUser)
    if (budget || decision.retryAt || decision.generate) {
      // Keep only the fields used to decide this turn, never raw media or its keys.
      const turn = { row, ruleSet, chatJid, senderJid: normalized.from_jid, text: normalized.body, type: normalized.type,
        receivedAtMs, sentAtSeconds, revision, socket, base }
      if (budget) {
        const check = checkTurn(turn, { decision })
        if (check.reason) return skip(turn, check.reason)
        return deferBudget(turn, decision)
      }
      const initial = decision.retryAt ? { retryAt: decision.retryAt, limits } : { decision, message, nowMs }
      return runLlm(turn, initial)
    }
    if (decision.action === 'skip') {
      if (decision.reason === 'llm_stop_requested') removePending(aliases, decision.reason)
      logDecision({ ...base, action: 'skipped', reason: decision.reason })
      return
    }
    if (row.mode === 'live') removePending(aliases, 'superseded')
    return deliver(row, chatJid, base, decision)
  }
  return { onMessageIngested, restoreBudgets, idle: () => queue }
}

export const { onMessageIngested, restoreBudgets } = createAutoReplyEngine()

async function deliver(row, chatJid, base, decision, liveSocket) {
  if (row.mode !== 'live') {
    logDecision({ ...base, action: 'dry_run', reason: decision.reason, reply_text: decision.text })
    return
  }

  const refusal = preSendRefusal(row, chatJid)
  if (refusal) {
    logDecision({ ...base, action: 'skipped', reason: refusal, reply_text: decision.text })
    return
  }

  const sock = liveSocket || ensureConnected()
  if (!sock) {
    logDecision({ ...base, action: 'failed', reason: 'wa_disconnected', reply_text: decision.text })
    return
  }

  const messageId = generateMessageIDV2(sock.user?.id)
  rememberBotMessage(messageId, Date.now())
  try {
    const result = await sendMessage(sock, chatJid, { text: decision.text }, { messageId })
    recordSentMessage(result)
    // Only real sends feed loop detection: a dry run cannot provoke another bot.
    const sentAt = Date.now()
    saveContact(canonicalJid(chatJid), { last_sent_at: sentAt }, sentAt)
    logDecision({ ...base, at: liveSocket ? sentAt : base.at, action: 'sent', reason: decision.reason, reply_text: decision.text, reply_message_id: result?.key?.id || messageId })
  } catch (err) {
    logDecision({ ...base, action: 'failed', reason: `send_failed: ${String(err?.message || err).slice(0, 200)}`, reply_text: decision.text })
  }
}

/**
 * Whether the owner sent something in this chat by hand since a time. The
 * owner's messages are stored at ingestion, before the queue reaches them, so
 * this sees a takeover that happened while a model reply was being written.
 */
function ownerWroteSince(aliases, turn, maxAgeSeconds) {
  return ownMessageIdsSince({
    chatAliases: aliases, sinceMs: turn.receivedAtMs, afterMessageId: turn.firstId ?? turn.base.message_id, maxAgeSeconds,
  })
    .some(id => !botMessageIds.has(id) && !isBotReply(id))
}

/**
 * Everything that allowed the reply, read again just before it goes out:
 * the kill switch, the same rule set still active and live and unchanged, and
 * the chat still inside its scope with the current allow list.
 */
function preSendRefusal(row, chatJid) {
  if (!isEnabled()) return 'disabled'
  const current = loadActiveRuleSet()
  if (!current?.ruleSet || current.row.id !== row.id) return 'ruleset_changed'
  if (current.row.mode !== row.mode) return 'not_live'
  if (current.row.updated_at !== row.updated_at || current.row.template !== row.template) return 'ruleset_changed'
  const aliases = expandJids(chatJid)
  const outOfScope = scopeRefusal(current.ruleSet.scope, {
    chatJid, aliases, allowlisted: isAllowlisted(aliases), isOwn: isOwnJid(chatJid),
  })
  return outOfScope ? `scope:${outOfScope}` : null
}
