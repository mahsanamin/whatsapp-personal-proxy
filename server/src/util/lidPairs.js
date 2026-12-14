/**
 * The LID/phone-number pairs a message key reveals.
 *
 * Baileys 7.x puts the other address of the sender on the key as
 * `remoteJidAlt` (direct chats) or `participantAlt` (groups). Baileys 6.7.x
 * used `senderPn`/`senderLid` and `participantPn`/`participantLid` instead.
 * Both shapes are read: messages stored before the upgrade keep the old
 * fields in raw_json, and backfillLidMap reads those.
 *
 * Each pair is returned only when one side is an @lid and the other an
 * @s.whatsapp.net address, whichever order they arrive in.
 *
 * In a direct chat we sent, `remoteJidAlt` is our own other address, not the
 * chat's (Baileys fills it from the sender attributes), so it is skipped there.
 */
const LID = /@lid$/
const PN = /@s\.whatsapp\.net$/

function pair(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return null
  if (LID.test(a) && PN.test(b)) return { lid: a, pn: b }
  if (PN.test(a) && LID.test(b)) return { lid: b, pn: a }
  return null
}

export function lidPairsFromKey(key) {
  if (!key) return []
  const candidates = []

  if (!key.fromMe) {
    // 7.x: the chat's other address.
    candidates.push([key.remoteJid, key.remoteJidAlt])
    // 6.7.x: the chat filed under one address, the key naming the other.
    candidates.push([key.remoteJid, key.senderPn])
    candidates.push([key.senderLid, key.remoteJid])
  }
  candidates.push([key.senderLid, key.senderPn])

  // Inside a group the sender is the participant, addressed either way.
  candidates.push([key.participant, key.participantAlt])
  candidates.push([key.participant, key.participantPn])
  candidates.push([key.participantLid, key.participant])
  candidates.push([key.participantLid, key.participantPn])

  const seen = new Set()
  const pairs = []
  for (const [a, b] of candidates) {
    const found = pair(a, b)
    if (!found) continue
    const id = `${found.lid}|${found.pn}`
    if (seen.has(id)) continue
    seen.add(id)
    pairs.push(found)
  }
  return pairs
}
