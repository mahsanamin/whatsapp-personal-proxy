// Refuse to apply the local fixes to unfamiliar upstream source.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

const root = new URL('../../node_modules/@whiskeysockets/baileys/', import.meta.url)
if (JSON.parse(readFileSync(new URL('package.json', root))).version !== '6.7.24') {
  throw new Error('Review the Baileys DM compatibility patch before upgrading')
}

function preparePatch(file, digest, edits) {
  const path = new URL('lib/Socket/' + file, root)
  const installed = readFileSync(path, 'utf8')
  // Undo an already-installed edit in memory for npm rebuild.
  let original = installed
  for (const [before, after] of edits) original = original.replace(after, () => before)
  if (createHash('sha256').update(original).digest('hex') !== digest) {
    throw new Error('Unexpected Baileys source in ' + file)
  }
  let source = original
  for (const [before, after] of edits) {
    if (!source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
      throw new Error('Ambiguous Baileys patch in ' + file)
    }
    source = source.replace(before, () => after)
  }
  return { path, installed, source }
}

// Stock splits a device-qualified own LID at ':'. An unsuffixed number@lid
// survives that split and jidEncode appends a second @lid.
const send = preparePatch('messages-send.js', '578d49a06f862f471a7d6cc2c855bd5227874b8a799caf8b79f4627205136eb7', [
  ["authState.creds?.me?.lid.split(':')[0]", "authState.creds?.me?.lid.replace(/^([0-9]+)@lid$/, '$1').split(':')[0]"],
  ['const assertSessions = async (jids, force)', 'const assertSessions = async (jids, force, queryKeys = query)'],
  [`'fetching sessions');
            const result = await query({`, `'fetching sessions');
            const result = await queryKeys({`],
  ['useCachedGroupMetadata, statusJidList }) =>', 'useCachedGroupMetadata, statusJidList, wppQueryPhoneDmKeys }) =>'],
  ['await assertSessions(allJids, false);', `await assertSessions(allJids, false,
                    wppQueryPhoneDmKeys && (iq => wppQueryPhoneDmKeys(sock, jid, iq)));`],
  ['useCachedGroupMetadata: options.useCachedGroupMetadata,', `useCachedGroupMetadata: options.useCachedGroupMetadata,
                    wppQueryPhoneDmKeys: options.wppQueryPhoneDmKeys,`],
])
const receive = preparePatch('messages-recv.js', 'f949a18ee1dfef50a00a767bc2fd5e696dc7b2c1af386a31b4ac7fbb167b6519', [
  [`logger.debug({ node }, 'connection closed, ignoring retry req');
                            }
                        });`, `logger.debug({ node }, 'connection closed, ignoring retry req');
                            }
                        }).catch(err => onUnexpectedError(err, 'sending message retry request'));`],
])

for (const { path, installed, source } of [send, receive]) {
  if (installed !== source) writeFileSync(path, source)
}
