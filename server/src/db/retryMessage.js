import { BufferJSON } from '@whiskeysockets/baileys'
import { db } from './index.js'
import { expandJids } from './lidmap.js'

// Baileys uses this for outgoing retries and for the parent of incoming add-ons.
// Both lookups must match the original chat and direction.
export async function getRetryMessage(key) {
  if (typeof key?.id !== 'string' || !key.id || typeof key.fromMe !== 'boolean') return undefined
  const jids = expandJids(key.remoteJid)
  if (!jids.length) return undefined
  const row = db.prepare(`
    SELECT raw_json FROM messages WHERE id = ? AND is_from_me = ?
    AND jid IN (${jids.map(() => '?').join(',')})
  `).get(key.id, Number(key.fromMe), ...jids)
  if (row?.raw_json) return JSON.parse(row.raw_json, BufferJSON.reviver)?.message
  return undefined
}
