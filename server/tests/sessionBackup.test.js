import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { backupSessionBeforeUpgrade, removeActiveSessionFiles } from '../src/util/sessionBackup.js'

const target = path.join('.backups', 'pre-baileys-7.2.1')

function sessionFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'wpp-auth-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('a complete private snapshot preserves only the pre-upgrade auth files', t => {
  const root = sessionFixture(t)
  writeFileSync(path.join(root, 'creds.json'), 'original')
  writeFileSync(path.join(root, 'session-fixture.json.bak'), 'previous')
  writeFileSync(path.join(root, 'session-fixture.json.tmp'), 'partial')
  writeFileSync(path.join(root, 'wpp.db'), 'synthetic database')
  mkdirSync(path.join(root, '.backups', 'older'), { recursive: true })
  assert.deepEqual(backupSessionBeforeUpgrade(root), { created: true, files: 2 })
  const dest = path.join(root, target)
  assert.deepEqual(readdirSync(dest).sort(), ['creds.json', 'session-fixture.json.bak'])
  assert.equal(statSync(dest).mode & 0o777, 0o700)
  assert.equal(statSync(path.join(dest, 'creds.json')).mode & 0o777, 0o600)
  writeFileSync(path.join(root, 'creds.json'), 'migrated')
  assert.deepEqual(backupSessionBeforeUpgrade(root), { created: false })
  assert.equal(readFileSync(path.join(dest, 'creds.json'), 'utf8'), 'original')
})

test('an incomplete snapshot does not permit the migration to continue', t => {
  const root = sessionFixture(t)
  writeFileSync(path.join(root, 'creds.json'), 'synthetic')
  symlinkSync('creds.json', path.join(root, 'session-fixture.json'))
  assert.throws(() => backupSessionBeforeUpgrade(root), /expected a regular/i)
  assert.throws(() => statSync(path.join(root, target)), { code: 'ENOENT' })
  assert.equal(readFileSync(path.join(root, 'creds.json'), 'utf8'), 'synthetic')
})

test('a new install records that there is nothing to restore', t => {
  const root = sessionFixture(t)
  assert.deepEqual(backupSessionBeforeUpgrade(root), { created: true, files: 0 })
  writeFileSync(path.join(root, 'creds.json'), 'first pairing was on 7.x')
  assert.deepEqual(backupSessionBeforeUpgrade(root), { created: false })
  assert.deepEqual(readdirSync(path.join(root, target)), [])
})

test('clearing active auth files retains the volume, rollback snapshot and database', t => {
  const root = sessionFixture(t)
  for (const file of ['creds.json', 'creds.json.bak', 'session-fixture.json.tmp', 'wpp.db']) {
    writeFileSync(path.join(root, file), 'synthetic')
  }
  backupSessionBeforeUpgrade(root)
  removeActiveSessionFiles(root)
  assert.deepEqual(readdirSync(root).sort(), ['.backups', 'wpp.db'])
  assert.equal(readFileSync(path.join(root, target, 'creds.json'), 'utf8'), 'synthetic')
})
