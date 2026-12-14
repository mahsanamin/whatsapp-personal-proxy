/**
 * The last line of defence for the WhatsApp connection.
 *
 * Retries normally come from the close handler, through the connection gate.
 * That chain has ended in silence before: a retry dropped because its token
 * was stale, or a socket that never fired 'close'. The proxy then sat
 * disconnected for days while a restart would have fixed it at once. This
 * check does not care how the connection died. It only looks at how long a
 * linked account has been without an open connection.
 *
 * `tick()` is called every minute and returns what to do:
 *   'none'      nothing, or someone is already working on it
 *   'reconnect' down for `reconnectAfterMs` and nothing in flight: start fresh
 *   'exit'      down for `exitAfterMs`: let Docker restart the container
 *
 * The clock only runs while the account is linked and not pairing, so an
 * unlinked proxy showing QR codes, or a phone that has just been linked, is
 * never restarted from under the owner.
 */
export const RECONNECT_AFTER_MS = 5 * 60_000
export const EXIT_AFTER_MS = 20 * 60_000

export function createConnectionSupervisor({
  reconnectAfterMs = RECONNECT_AFTER_MS,
  exitAfterMs = EXIT_AFTER_MS,
} = {}) {
  let downSince = null

  return {
    tick({ now, linked, pairing, open, attemptInProgress }) {
      if (open || !linked || pairing) {
        downSince = null
        return { action: 'none', downMs: 0 }
      }
      if (downSince === null) downSince = now
      const downMs = now - downSince
      if (downMs >= exitAfterMs) return { action: 'exit', downMs }
      if (downMs >= reconnectAfterMs && !attemptInProgress) return { action: 'reconnect', downMs }
      return { action: 'none', downMs }
    },
  }
}

/**
 * Health fields describing the current status. `wa_down_seconds` counts from
 * the last time the connection was open (or from startup), not from the last
 * status change, because close and connecting alternate while it is down.
 */
export function connectionHealth({ status, statusSince, downSince, now }) {
  return {
    wa_since: statusSince ? new Date(statusSince).toISOString() : null,
    wa_down_seconds: status === 'open' || !downSince ? 0 : Math.max(0, Math.floor((now - downSince) / 1000)),
  }
}
