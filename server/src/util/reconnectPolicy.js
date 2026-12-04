/**
 * What to do when the WhatsApp socket closes, by close code.
 *
 * One table, so a Baileys upgrade that renumbers or adds DisconnectReason
 * values changes one place. Codes are Baileys' DisconnectReason, unchanged
 * from 6.7.24 to 7.0.2; tests/reconnect.test.js checks them against the
 * installed version.
 *
 * Only `loggedOut` destroys the credentials. Every other code keeps them and
 * keeps retrying: on 2026-12-01 a run of 503s ended in 3.5 days of silence,
 * and a plain restart with the same credentials reconnected at once. Clearing
 * working credentials cannot be undone without the phone, so a guess that a
 * code is fatal costs far more than another retry.
 *
 * action: 'clear' (unlinked by the phone, show a QR next) or 'retry'.
 * backoff: 'normal' (1s doubling to 60s) or 'slow' (5 min doubling to 30 min).
 */
export const DISCONNECT_ACTIONS = {
  // The phone removed this device. The credentials are dead.
  401: { name: 'loggedOut', action: 'clear' },
  // WhatsApp refused the account. Seen as temporary; hammering it would not help.
  403: { name: 'forbidden', action: 'retry', backoff: 'slow' },
  // Usually a second client running with the same credentials. Retrying fast
  // makes the two kick each other off in a loop.
  440: { name: 'connectionReplaced', action: 'retry', backoff: 'slow' },
  // Baileys suggests re-linking. Re-linking needs the owner; retrying slowly
  // costs nothing and recovers if it was transient.
  411: { name: 'multideviceMismatch', action: 'retry', backoff: 'slow' },
  // Baileys suggests deleting the session. Not without the owner's say-so.
  500: { name: 'badSession', action: 'retry', backoff: 'normal' },
  408: { name: 'timedOut', action: 'retry', backoff: 'normal' },
  428: { name: 'connectionClosed', action: 'retry', backoff: 'normal' },
  503: { name: 'unavailableService', action: 'retry', backoff: 'normal' },
  // Mandatory after pairing and after some server-side changes.
  515: { name: 'restartRequired', action: 'retry', backoff: 'normal' },
}

const UNKNOWN = { name: 'unknown', action: 'retry', backoff: 'normal' }

export function disconnectAction(code) {
  return { code: code ?? null, ...(DISCONNECT_ACTIONS[code] || UNKNOWN) }
}

const NORMAL_BASE_MS = 1000
const NORMAL_MAX_MS = 60_000
const SLOW_BASE_MS = 5 * 60_000
const SLOW_MAX_MS = 30 * 60_000

/** Delay before retry number `retries` (0-based). */
export function retryDelay(backoff, retries) {
  const n = Math.max(0, Math.min(retries, 30))
  if (backoff === 'slow') return Math.min(SLOW_BASE_MS * 2 ** n, SLOW_MAX_MS)
  return Math.min(NORMAL_BASE_MS * 2 ** n, NORMAL_MAX_MS)
}
