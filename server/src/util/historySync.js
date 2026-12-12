/**
 * Tracks the history sync WhatsApp sends right after a device is linked.
 *
 * With syncFullHistory the first minutes after a scan bring tens of thousands
 * of messages in chunks. The console shows how far along that is, so it needs
 * running totals and a way to tell "still syncing" from "done". WhatsApp sends
 * no explicit end marker we can rely on, so the sync counts as over once the
 * reported progress reaches 100 or no chunk has arrived for `quietMs`.
 */
export const SYNC_QUIET_MS = 20_000

export function createHistorySyncTracker({ quietMs = SYNC_QUIET_MS, now = Date.now } = {}) {
  let state = null

  const isActive = (at) => Boolean(state) &&
    at - state.lastChunkAt < quietMs &&
    !(state.progress >= 100)

  return {
    /** Count one `messaging-history.set` chunk. */
    record({ chats, contacts, messages, progress } = {}) {
      const at = now()
      // A chunk after the previous sync went quiet starts a new sync, which is
      // what a relink looks like. Carrying the old totals over would show a
      // finished sync as already most of the way there.
      if (!isActive(at)) {
        state = { startedAt: at, lastChunkAt: at, chunks: 0, chats: 0, contacts: 0, messages: 0, progress: null }
      }
      state.lastChunkAt = at
      state.chunks += 1
      state.chats += chats?.length || 0
      state.contacts += contacts?.length || 0
      state.messages += messages?.length || 0
      // Only some chunk types report progress; keep the last real figure.
      if (typeof progress === 'number') state.progress = Math.max(0, Math.min(100, progress))
    },

    /** The shape the console reads, or null if no sync has happened yet. */
    snapshot() {
      if (!state) return null
      const at = now()
      return {
        active: isActive(at),
        chats: state.chats,
        contacts: state.contacts,
        messages: state.messages,
        chunks: state.chunks,
        progress: state.progress,
        started_at: new Date(state.startedAt).toISOString(),
        last_chunk_at: new Date(state.lastChunkAt).toISOString(),
      }
    },
  }
}
