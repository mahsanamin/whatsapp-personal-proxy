import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import path from 'node:path'

const BACKUP_NAME = 'pre-baileys-7.2.1'

function statIfPresent(file) {
  try {
    return lstatSync(file)
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

function isSessionFile(name) {
  return /^[^.].*\.json(?:\.bak|\.tmp)?$/.test(name)
}

export function removeActiveSessionFiles(sessionPath) {
  const session = statIfPresent(sessionPath)
  if (!session) return
  if (!session.isDirectory()) throw new Error('Invalid WhatsApp session directory')
  // The directory is a Docker mount, and the rollback snapshot is not part
  // of the active session. Do not remove either when clearing auth state.
  for (const entry of readdirSync(sessionPath, { withFileTypes: true })) {
    if (isSessionFile(entry.name) && !entry.isDirectory()) {
      try { unlinkSync(path.join(sessionPath, entry.name)) } catch (err) {
        if (err.code !== 'ENOENT') throw err
      }
    }
  }
}

// A published directory is the completion marker, including when an unlinked
// install started with no auth files. Never include older backups or temp writes.
// The session folder is its own volume, so keep the copy inside it.
export function backupSessionBeforeUpgrade(sessionPath) {
  mkdirSync(sessionPath, { recursive: true, mode: 0o700 })
  const backups = path.join(sessionPath, '.backups')
  mkdirSync(backups, { recursive: true, mode: 0o700 })
  if (!lstatSync(backups).isDirectory()) throw new Error('Invalid WhatsApp backup directory')

  const target = path.join(backups, BACKUP_NAME)
  const existing = statIfPresent(target)
  if (existing) {
    if (!existing.isDirectory()) throw new Error('Invalid WhatsApp session snapshot')
    return { created: false }
  }

  const partial = mkdtempSync(path.join(backups, `.${BACKUP_NAME}-partial-`))
  let files = 0
  for (const entry of readdirSync(sessionPath, { withFileTypes: true })) {
    if (!isSessionFile(entry.name) || entry.name.endsWith('.tmp')) continue
    if (!entry.isFile()) throw new Error('Expected a regular WhatsApp auth file')
    const dest = path.join(partial, entry.name)
    copyFileSync(path.join(sessionPath, entry.name), dest)
    chmodSync(dest, 0o600)
    files++
  }
  renameSync(partial, target)
  return { created: true, files }
}
