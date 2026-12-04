import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Copy the WhatsApp session folder once, before a change that rewrites it.
 *
 * Baileys 7 moves phone-number Signal sessions to LID ones on its first
 * connect and deletes the old files. Baileys 6.7.x cannot read the result, so
 * rolling back needs the folder as it was.
 *
 * The copy goes inside the session folder, under `.backups/pre-<tag>-<time>`.
 * In Docker the session folder is its own volume, so anything next to it
 * would sit in the container layer and vanish on the next recreate. Baileys
 * only opens the files it names, so the extra directory is never read. Nothing
 * here ever removes a backup.
 *
 * A marker file inside the session folder records that it was done, so a
 * restart does not copy an already-migrated folder over and over. A folder
 * with no credentials (never linked, or unlinked) has nothing worth keeping:
 * it is only marked, so a later link under the new version is not mistaken
 * for an old session.
 *
 * The copy is made under a temporary name and renamed when complete, so a
 * crash half-way leaves no backup that looks whole. Copy, never move: the
 * original is left exactly as it was.
 */
export const BACKUP_DIR = '.backups'

export function backupSessionOnce(sessionPath, tag, now = new Date()) {
  const marker = path.join(sessionPath, `.wpp-backup-${tag}`)
  if (!existsSync(sessionPath)) return { created: false, reason: 'no_session' }
  if (existsSync(marker)) return { created: false, reason: 'done' }

  if (!existsSync(path.join(sessionPath, 'creds.json'))) {
    writeFileSync(marker, `nothing to back up ${now.toISOString()}\n`)
    return { created: false, reason: 'not_linked' }
  }

  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const backups = path.join(sessionPath, BACKUP_DIR)
  const target = path.join(backups, `pre-${tag}-${stamp}`)
  const partial = `${target}.partial`
  mkdirSync(backups, { recursive: true })
  rmSync(partial, { recursive: true, force: true })
  mkdirSync(partial)
  // Only the session's own files: not earlier backups, not markers.
  for (const name of readdirSync(sessionPath)) {
    if (name === BACKUP_DIR || name.startsWith('.wpp-backup-')) continue
    cpSync(path.join(sessionPath, name), path.join(partial, name), { recursive: true, errorOnExist: true, preserveTimestamps: true })
  }
  renameSync(partial, target)
  const files = readdirSync(target).length
  writeFileSync(marker, `${target}\n`)
  return { created: true, path: target, files }
}
