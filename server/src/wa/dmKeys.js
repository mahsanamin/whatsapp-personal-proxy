import { USyncQuery, USyncUser, jidNormalizedUser } from '@whiskeysockets/baileys'

const pnDevice = /^([0-9]+)(?::([1-9][0-9]*))?@s\.whatsapp\.net$/
const lidValue = /^([0-9]+)(?:@lid)?$/

// This function is passed only to the console PN send's assertSessions key IQ.
// The caller still encrypts, stores sessions and relays under its original JIDs.
export async function queryPhoneDmKeys(sock, destination, iq) {
  try {
    return await sock.query(iq)
  } catch (err) {
    // Baileys' assertNodeErrorFree puts the peer's code in Boom.data.
    if (err?.isBoom !== true || err.data !== 400 || err.message !== 'bad-request') throw err
  }

  const phoneByWireJid = await resolveKeyAddresses(sock, destination, iq.content[0].content)
  // A fresh IQ gets its own correlation ID. Never call sendMessage or relayMessage here.
  const response = await sock.query({
    tag: 'iq', attrs: { xmlns: 'encrypt', type: 'get', to: iq.attrs.to },
    content: [{ tag: 'key', attrs: {}, content: Array.from(phoneByWireJid.keys(), jid => ({ tag: 'user', attrs: { jid } })) }],
  })
  return bindKeyResponse(response, phoneByWireJid)
}

async function resolveKeyAddresses(sock, destination, requestedUsers) {
  const own = sock.authState.creds.me
  const ownPn = jidNormalizedUser(own.id)
  const ownLidUser = own.lid && /^([0-9]+)(?::[0-9]+)?(?:@lid)?$/.exec(own.lid)?.[1]
  const devices = requestedUsers.map(({ attrs }) => {
    const match = pnDevice.exec(attrs.jid)
    if (!match) throw new Error('Unexpected phone device in refused key query')
    const pn = match[1] + '@s.whatsapp.net'
    if (pn !== destination && pn !== ownPn) throw new Error('Key query contains an unrelated phone')
    return { jid: attrs.jid, pn, device: Number(match[2] || 0) }
  })

  // Ask for both identities and device metadata in the same response. Never
  // infer a LID from matching digits or associate rows by their order.
  const phones = new Set(devices.map(device => device.pn))
  const discovery = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()
  for (const pn of phones) discovery.withUser(new USyncUser().withId(pn))
  const rows = (await sock.executeUSyncQuery(discovery))?.list
  if (!Array.isArray(rows) || rows.length !== phones.size) throw new Error('Incomplete phone identity response')

  const identities = new Map()
  const lidUsers = new Set()
  for (const row of rows) {
    const lidUser = typeof row.lid === 'string' && lidValue.exec(row.lid)?.[1]
    if (!phones.has(row.id) || identities.has(row.id) || !lidUser || lidUsers.has(lidUser) ||
        !Array.isArray(row.devices?.deviceList)) throw new Error('Unverified phone identity')
    if (own.lid && (!ownLidUser || ((row.id === ownPn) !== (lidUser === ownLidUser)))) {
      throw new Error('Conflicting linked account identity')
    }
    identities.set(row.id, { lidUser, deviceList: row.devices.deviceList })
    lidUsers.add(lidUser)
  }

  const phoneByWireJid = new Map()
  for (const { pn, device, jid } of devices) {
    const { lidUser, deviceList } = identities.get(pn)
    const entries = deviceList.filter(entry => entry.id === device)
    // Native DM sends seed the primary even with an empty device list.
    // For companions require a current keyed device. 6.x drops hosted domain
    // metadata during extraction, so it cannot safely translate hosted keys.
    const keyIndex = entries[0]?.keyIndex
    if (device > 255 || device === 99 || entries.length > 1 || entries[0]?.isHosted ||
        (device !== 0 && !(Number.isSafeInteger(keyIndex) && keyIndex > 0))) {
      throw new Error('Unverified phone device')
    }
    const wireJid = lidUser + (device ? ':' + device : '') + '@lid'
    phoneByWireJid.set(wireJid, jid)
  }

  return phoneByWireJid
}

function bindKeyResponse(response, phoneByWireJid) {
  const lists = response?.content?.filter(node => node.tag === 'list')
  const list = lists?.[0]
  if (response?.tag !== 'iq' || response.attrs?.type !== 'result' || lists?.length !== 1 ||
      !Array.isArray(list?.content)) throw new Error('Invalid key response')

  // The native parser injects by the returned JID. Bind each bundle to the
  // exact PN/device that requested it, only after checking the whole reply.
  const users = list.content.map(node => {
    const wireJid = node.attrs?.jid
    const jid = phoneByWireJid.get(wireJid)
    if (node.tag !== 'user' || !jid) throw new Error('Unexpected device in key response')
    phoneByWireJid.delete(wireJid)
    return { ...node, attrs: { ...node.attrs, jid } }
  })
  if (phoneByWireJid.size) throw new Error('Incomplete key response')
  return { ...response, content: [{ ...list, content: users }] }
}
