import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backupSessionOnce, BACKUP_DIR } from '../src/util/sessionBackup.js'

function session(files) {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'wpp-session-')), 'wa-session')
  mkdirSync(dir)
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body)
  return dir
}

const when = new Date('2026-12-04T10:00:00.000Z')

test('a linked session is copied once, file for file, and left untouched', () => {
  const dir = session({ 'creds.json': '{"me":{"id":"1@s.whatsapp.net"}}', 'session-15555550101.0.json': 'S', 'pre-key-1.json': 'P' })
  const first = backupSessionOnce(dir, 'baileys7', when)
  assert.equal(first.created, true)
  assert.equal(first.path, path.join(dir, BACKUP_DIR, 'pre-baileys7-2026-12-04T10-00-00-000Z'))
  assert.deepEqual(readdirSync(first.path).sort(), ['creds.json', 'pre-key-1.json', 'session-15555550101.0.json'])
  assert.equal(readFileSync(path.join(first.path, 'session-15555550101.0.json'), 'utf8'), 'S')
  // The original files are still there: copy, never move.
  for (const name of ['creds.json', 'session-15555550101.0.json', 'pre-key-1.json']) {
    assert.ok(existsSync(path.join(dir, name)), `${name} was moved out of the session`)
  }

  // A restart after Baileys has migrated the folder must not copy it again.
  writeFileSync(path.join(dir, 'session-15555550201_1.0.json'), 'LID')
  assert.deepEqual(backupSessionOnce(dir, 'baileys7', new Date(when.getTime() + 1000)), { created: false, reason: 'done' })
  assert.equal(readdirSync(path.join(dir, BACKUP_DIR)).length, 1)
})

test('an unlinked folder is only marked, so a later link is not taken for an old session', () => {
  const dir = session({})
  assert.deepEqual(backupSessionOnce(dir, 'baileys7', when), { created: false, reason: 'not_linked' })
  writeFileSync(path.join(dir, 'creds.json'), '{}')
  assert.deepEqual(backupSessionOnce(dir, 'baileys7', when), { created: false, reason: 'done' })
  assert.equal(existsSync(path.join(dir, BACKUP_DIR)), false)
})

test('a missing session folder is left alone', () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'wpp-session-')), 'absent')
  assert.deepEqual(backupSessionOnce(dir, 'baileys7', when), { created: false, reason: 'no_session' })
  assert.equal(existsSync(dir), false)
})

test('a later backup with another tag skips earlier backups and markers', () => {
  const dir = session({ 'creds.json': '{}' })
  backupSessionOnce(dir, 'baileys7', when)
  const second = backupSessionOnce(dir, 'baileys8', new Date(when.getTime() + 60_000))
  assert.equal(second.created, true)
  assert.deepEqual(readdirSync(second.path), ['creds.json'])
})

test('client.js backs the session up before Baileys opens it', () => {
  const src = readFileSync(new URL('../src/wa/client.js', import.meta.url), 'utf8')
  const backup = src.indexOf("backupSessionOnce(sessionPath, 'baileys7')")
  const open = src.indexOf('await useMultiFileAuthState(sessionPath)')
  assert.ok(backup > 0 && open > 0 && backup < open, 'the session must be copied before useMultiFileAuthState reads it')
})
