import { db } from './index.js'
import { PN_SUFFIX, LID_SUFFIX } from '../util/jid.js'

/**
 * WhatsApp multi-device addresses the same person by two JIDs: a phone-number
 * JID (@s.whatsapp.net) and a device-linked one (@lid). Messages land under
 * whichever the sender used, so reading "the DM with +971..." has to look under
 * both. lid_map is the cross-reference; this expands one JID into every JID
 * that refers to the same conversation.
 */
export function expandJids(jid) {
  if (typeof jid !== 'string' || !jid) return []
  // Strip only the device suffix, never the address namespace.
  jid = jid.replace(/:\d+@/, '@')
  const out = new Set([jid])

  try {
    const pn = jid.endsWith(LID_SUFFIX)
      ? db.prepare('SELECT pn FROM lid_map WHERE lid = ?').get(jid)?.pn
      : jid.endsWith(PN_SUFFIX) ? jid : null
    if (pn) {
      out.add(pn)
      for (const row of db.prepare('SELECT lid FROM lid_map WHERE pn = ?').all(pn)) {
        if (row.lid) out.add(row.lid)
      }
    }
  } catch (_) {
    // A missing lookup must not turn equal numeric IDs into an identity match.
  }

  return [...out]
}

/**
 * The address a conversation should be filed under. The phone-number JID wins:
 * it is stable, human-readable, and the one a person can actually type.
 */
export function canonicalJid(jid) {
  if (typeof jid !== 'string' || !jid.endsWith(LID_SUFFIX)) return jid
  try {
    const row = db.prepare('SELECT pn FROM lid_map WHERE lid = ?').get(jid)
    return row?.pn || jid
  } catch (_) {
    return jid
  }
}

/** canonicalJid for many rows at once, without a query per row. */
export function canonicalJidMap(jids) {
  const lids = jids.filter(j => typeof j === 'string' && j.endsWith(LID_SUFFIX))
  const map = new Map()
  if (lids.length === 0) return map
  try {
    const rows = db.prepare(
      `SELECT lid, pn FROM lid_map WHERE lid IN (${lids.map(() => '?').join(',')})`
    ).all(...lids)
    for (const row of rows) {
      if (row.pn) map.set(row.lid, row.pn)
    }
  } catch (_) {}
  return map
}

/**
 * Resolve sender JIDs to display names, following lid_map so a name saved
 * against one of a contact's two addresses is found from the other.
 * Returns a Map of jid -> name, omitting anything with no known name.
 */
export function resolveNames(jids) {
  const wanted = [...new Set(jids.filter(j => typeof j === 'string' && j))]
  const names = new Map()
  if (wanted.length === 0) return names

  // A contact can hold a different name on each of its two addresses: the
  // address-book name lands on the phone-number row while a pushName lands on
  // the @lid one. Resolve through the canonical address first so one person
  // reads with one name everywhere, whichever address a message arrived on.
  const canonical = canonicalJidMap(wanted)
  const lookups = [...new Set(wanted.flatMap(jid => expandJids(jid)))]
  const placeholders = lookups.map(() => '?').join(',')

  try {
    const own = new Map()
    for (const row of db.prepare(
      `SELECT jid, display_name FROM channel_meta
       WHERE jid IN (${placeholders}) AND display_name IS NOT NULL`
    ).all(...lookups)) {
      own.set(row.jid, row.display_name)
    }

    for (const jid of wanted) {
      // A group is never a sender; own messages fall back to the chat's JID.
      if (jid.endsWith('@g.us')) continue
      const name = own.get(canonical.get(jid) || jid) || own.get(jid) || expandJids(jid).map(alias => own.get(alias)).find(Boolean)
      if (name) names.set(jid, name)
    }
  } catch (_) {}

  return names
}

/**
 * The name the owner saved this person under in the phone's address book, or
 * null when they are not saved (as far as this server has synced).
 *
 * Only an address-book name is stored at name_rank 3: it comes from the
 * contact's app-state sync (contactAction), while profile names (pushName)
 * are rank 1 and chat names rank 2. A contact saved on the phone whose
 * app-state entry has not synced here reads as not saved.
 */
export function savedContactName(jid) {
  const aliases = expandJids(jid)
  if (!aliases.length || jid.endsWith('@g.us')) return null
  try {
    const row = db.prepare(
      `SELECT display_name FROM channel_meta
       WHERE jid IN (${aliases.map(() => '?').join(',')}) AND name_rank >= 3 AND display_name IS NOT NULL
       ORDER BY CASE WHEN jid = ? THEN 0 ELSE 1 END LIMIT 1`
    ).get(...aliases, canonicalJid(jid))
    return row?.display_name || null
  } catch (_) {
    return null
  }
}

/**
 * Rebuild lid_map from message keys already on disk, and propagate contact
 * names across every pair it learns.
 *
 * Needed because the ingest path has twice read key fields the running
 * Baileys did not emit (the names changed again in 7.x), so stored messages
 * can hold mappings that never reached lid_map. Cheap and idempotent: safe on every connect.
 */
export function backfillLidMap() {
  let mappings = 0
  let names = 0

  const upsert = db.prepare(`
    INSERT INTO lid_map (lid, pn) VALUES (?, ?)
    ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn, updated_at = datetime('now')
  `)

  // Every shape a stored key can carry. Baileys 7 writes remoteJidAlt (direct
  // chats) and participantAlt (groups); messages stored under 6.7.x carry
  // senderPn/senderLid and participantPn/participantLid. Either side of a 7.x
  // pair can be the LID, so each is read both ways round. In a direct chat we
  // sent, remoteJidAlt is our own other address, so those rows are skipped.
  // lidPairsFromKey (util/lidPairs.js) is the live-message version of this.
  const pairs = db.prepare(`
    SELECT DISTINCT lid, pn FROM (
      SELECT json_extract(raw_json, '$.key.remoteJid')      AS lid,
             json_extract(raw_json, '$.key.remoteJidAlt')   AS pn FROM messages WHERE COALESCE(json_extract(raw_json, '$.key.fromMe'), 0) = 0
      UNION
      SELECT json_extract(raw_json, '$.key.remoteJidAlt')   AS lid,
             json_extract(raw_json, '$.key.remoteJid')      AS pn FROM messages WHERE COALESCE(json_extract(raw_json, '$.key.fromMe'), 0) = 0
      UNION
      SELECT json_extract(raw_json, '$.key.participant')    AS lid,
             json_extract(raw_json, '$.key.participantAlt') AS pn FROM messages
      UNION
      SELECT json_extract(raw_json, '$.key.participantAlt') AS lid,
             json_extract(raw_json, '$.key.participant')    AS pn FROM messages
      UNION
      SELECT json_extract(raw_json, '$.key.remoteJid')      AS lid,
             json_extract(raw_json, '$.key.senderPn')       AS pn FROM messages WHERE COALESCE(json_extract(raw_json, '$.key.fromMe'), 0) = 0
      UNION
      SELECT json_extract(raw_json, '$.key.senderLid')      AS lid,
             json_extract(raw_json, '$.key.remoteJid')       AS pn FROM messages WHERE COALESCE(json_extract(raw_json, '$.key.fromMe'), 0) = 0
      UNION
      SELECT json_extract(raw_json, '$.key.participantLid') AS lid,
             json_extract(raw_json, '$.key.participant')    AS pn FROM messages
      UNION
      SELECT json_extract(raw_json, '$.key.senderLid')      AS lid,
             json_extract(raw_json, '$.key.senderPn')       AS pn FROM messages
      UNION
      SELECT json_extract(raw_json, '$.key.participant')    AS lid,
             json_extract(raw_json, '$.key.participantPn')  AS pn FROM messages
      UNION
      SELECT json_extract(raw_json, '$.key.participantLid') AS lid,
             json_extract(raw_json, '$.key.participantPn')  AS pn FROM messages
    )
    WHERE lid LIKE '%@lid' AND pn LIKE '%@s.whatsapp.net'
  `).all()

  const apply = db.transaction((rows) => {
    for (const { lid, pn } of rows) {
      upsert.run(lid, pn)
      mappings++
    }
  })

  try {
    apply(pairs)
  } catch (_) {
    return { mappings: 0, names: 0 }
  }

  // A name learned on either address belongs to both.
  try {
    names += db.prepare(`
      UPDATE channel_meta SET display_name = (
        SELECT c.display_name FROM lid_map m
        JOIN channel_meta c ON c.jid = m.lid
        WHERE m.pn = channel_meta.jid AND c.display_name IS NOT NULL
      )
      WHERE display_name IS NULL
        AND EXISTS (
          SELECT 1 FROM lid_map m JOIN channel_meta c ON c.jid = m.lid
          WHERE m.pn = channel_meta.jid AND c.display_name IS NOT NULL
        )
    `).run().changes

    names += db.prepare(`
      UPDATE channel_meta SET display_name = (
        SELECT c.display_name FROM lid_map m
        JOIN channel_meta c ON c.jid = m.pn
        WHERE m.lid = channel_meta.jid AND c.display_name IS NOT NULL
      )
      WHERE display_name IS NULL
        AND EXISTS (
          SELECT 1 FROM lid_map m JOIN channel_meta c ON c.jid = m.pn
          WHERE m.lid = channel_meta.jid AND c.display_name IS NOT NULL
        )
    `).run().changes
  } catch (_) {}

  return { mappings, names }
}
