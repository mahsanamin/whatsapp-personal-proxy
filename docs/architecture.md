# Architecture

WPP is a single-tenant gateway: one WhatsApp account, one server, many client machines.

```mermaid
flowchart LR
    Phone["📱 Your phone<br/>(linked device)"]
    WA[("WhatsApp<br/>servers")]

    subgraph Host["The one machine that runs WPP"]
        Nginx["wpp-nginx :3900"]
        Server["wpp-server<br/>Fastify :3901"]
        UI["wpp-ui<br/>React build :5973"]
        DB[("SQLite<br/>data/db/wpp.db")]
        Sess[("WA session<br/>data/wa-session/")]
    end

    Browser["🖥️ Browser<br/>web console"]
    CLI["⌨️ wpp CLI<br/>on other machines"]

    Phone -->|"QR link"| WA
    Browser -->|"session cookie"| Nginx
    CLI -->|"Bearer sk_..."| Nginx
    Nginx -->|"/api/*, /ws"| Server
    Nginx -->|"/*"| UI
    Server <-->|"Baileys"| WA
    Server --- DB
    Server --- Sess

    classDef frontend fill:#1971c2,stroke:#74c0fc,stroke-width:2px;
    classDef backend  fill:#2f9e44,stroke:#8ce99a,stroke-width:2px;
    classDef external fill:#e8590c,stroke:#ffc078,stroke-width:2px;
    classDef data     fill:#6741d9,stroke:#b197fc,stroke-width:2px;
    classDef infra    fill:#0c8599,stroke:#66d9e8,stroke-width:2px;

    class Browser,CLI,UI frontend;
    class Server backend;
    class WA,Phone external;
    class DB,Sess data;
    class Nginx infra;
```

## Services

| Service | Stack | Listens |
|---|---|---|
| `wpp-server` | Node 24, Fastify, Baileys, better-sqlite3 | 3901 (container) |
| `wpp-ui` | React 18, Vite, Tailwind | 5973 (container) |
| `wpp-nginx` | nginx:alpine | 80 → host `${BIND_HOST}:3900` |

The UI container listens on **5973 in both development and production** — Vite's dev
port in dev, an nginx `listen 5973` in the built image — so `nginx/nginx.conf` has one
upstream that is correct either way.

## Request paths

- `/api/*` → nginx strips `/api` → Fastify. A route declared as `/channels` is public at `/api/channels`.
- `/ws` → Fastify WebSocket, used by the web console.
- `/*` → the UI container.

TLS is never terminated inside the stack. Put a real reverse proxy in front (host nginx,
Tailscale Serve, Caddy, Cloudflare Tunnel) and let it speak plain HTTP to the container.
Fastify runs with `trustProxy: true`, so `X-Forwarded-Proto` flips the secure-cookie flag
when the public URL is HTTPS.

## Two credentials, two audiences

The web console and the API are deliberately separate. The console holds a session cookie
and can do everything, including linking WhatsApp and minting tokens. Every other machine
holds a `sk_` bearer token limited to explicit scopes, so a notifier that only needs
`personal:send` cannot read your messages.

Tokens are SHA-256 hashed at rest. The plaintext is shown once, at creation.

## The WhatsApp link

Baileys speaks the WhatsApp multi-device protocol as a linked device — the same thing
WhatsApp Web is. Credentials live in `data/wa-session/` as Baileys' multi-file auth state.
**That directory is a credential**: anyone holding it can impersonate the account.

Linking happens only in the web console. The server emits QR codes on an event bus; the
console polls `/api/auth/wa/status` and renders them. A QR expires after roughly 20
seconds, so the status endpoint nulls anything older than 25 to avoid showing a dead code.

On a successful connection the server syncs every participating group into
`channel_meta`, so groups are searchable by name straight away.

### Upgrade and rollback

Baileys 7 can move Signal sessions from phone-number IDs to LIDs on connect. Rolling
back the image alone does not undo that migration. Before opening the first socket,
7.2.1 saves the existing auth files under `data/wa-session/.backups/pre-baileys-7.2.1/`.
The snapshot only becomes visible at that path when the copy completes. If the copy
fails, the web server stays available but does not open the WhatsApp socket. Keep the
snapshot on the same machine and protect it like the active session. An empty snapshot
means there was no previous auth state to restore.

Before deploying, keep the working 6.7.24 image available and stop the old server so
it cannot write auth files while the new one starts. If retrying the upgrade after a
rollback to 6.7.24, move any existing snapshot to a separate protected directory first
so the upgrade copies the current auth files. Verify the snapshot exists before accepting
the deployment. Test an authorized console send, a fresh incoming message,
and an authorized auto-reply. Check for decrypt failures and confirm the service stays
healthy. A healthy HTTP response alone does not verify any of those WhatsApp paths.

To roll back, stop the 7.2.1 server. Set aside the migrated auth files and restore the
pre-upgrade files to the session directory. Do not overlay old files on top of the
migrated ones. Keep the snapshot and any other backups separate from active auth
files. Start the saved 6.7.24 image and verify the connection and message flow. Leave
`data/db/` and `data/media/` in place so messages, rules, and media are not rolled back.
If WhatsApp has unlinked the device since the snapshot, the old credentials may no
longer work; get approval before pairing again.

### Staying connected

When the socket closes, `wa/client.js` logs the close code, its name, the error message
and the attempt token at warn level. It then looks the code up in `DISCONNECT_ACTIONS`
(`util/reconnectPolicy.js`). Only one code removes the stored credentials, because they
cannot be recreated without the phone:

| Code | Baileys name | What happens |
|---|---|---|
| 401 | `loggedOut` | The phone removed this device. The session is cleared and the console shows a QR code. No retry. |
| 403 | `forbidden` | Credentials kept. Slow retry. |
| 440 | `connectionReplaced` | Credentials kept. Slow retry. This usually means a second client is using the same credentials, and a fast retry makes the two knock each other off in a loop. |
| 411 | `multideviceMismatch` | Credentials kept. Slow retry. Baileys suggests linking again, which only the owner can decide to do. |
| 500 | `badSession` | Credentials kept. Normal retry. Baileys suggests deleting the session, which is again the owner's call. |
| 408 | `timedOut` / `connectionLost` | Normal retry. |
| 428 | `connectionClosed` | Normal retry. |
| 503 | `unavailableService` | Normal retry. |
| 515 | `restartRequired` | Normal retry. This always happens right after pairing. |
| other | (unknown, or no code) | Normal retry. |

A normal retry waits 1 second, doubling up to 60 seconds. A slow retry waits 5 minutes,
doubling up to 30 minutes. The tests check the table against the installed Baileys
`DisconnectReason`. In 7.2.1 a stream error with code 516 is reported as `loggedOut`.

Retries go through the connection gate (`util/connectionGate.js`), so a socket that has
been replaced cannot schedule one. Each retry is logged when it is scheduled, and when it
is skipped because its attempt is stale.

That chain has failed silently before. On 2026-12-01 a run of 503 errors ended with no
retry at all, and the proxy stayed disconnected for 3.5 days until a container restart
reconnected it at once. So a supervisor (`util/connectionSupervisor.js`) also runs every
minute. It does not depend on the gate, or on how the socket died:

- When a linked account has been without an open connection for 5 minutes and nothing is
  in flight (no retry pending and no attempt started in the last 2 minutes), it starts a
  fresh connection.
- After 20 minutes it logs at fatal level and exits the process. `restart: unless-stopped`
  then restarts the container, the same fix that worked by hand.
- It never acts while the account is unlinked or showing a QR code, and its clock starts
  only once the account is linked. So a phone that has just been paired gets the full
  20 minutes to finish connecting.

A slow retry can wait longer than 20 minutes, so a 403 that does not clear up leads to a
container restart about every 20 minutes. That is one connection attempt every 20
minutes, which is reasonable.

`/api/health` reports `wa_since` (when the current status began) and `wa_down_seconds`
(how long since the connection was last open, 0 while open). `ok` stays true while
WhatsApp is down, so nginx and the container healthcheck do not flap. In production,
Node runs without watch mode. An uncaught callback error takes down the process so
Docker can restart it instead of leaving the container up with no HTTP server.

## LID / PN duality

This is the one WhatsApp quirk worth understanding before reading the code.

Multi-device gives the same person two addresses: a phone-number JID
(`971501234567@s.whatsapp.net`, "PN") and a device-linked one (`8837...@lid`, "LID").
Chats often arrive under the LID while contact names arrive under the PN — so without
cross-referencing them, chats show up nameless and half a DM goes missing.

The `lid_map` table holds the correspondence, populated from contact events, chat
objects, `lid-mapping.update`, history sync, and message keys. New messages carry
`remoteJidAlt` or `participantAlt`; the backfill still reads the 6.7.x sender and
participant fields. On an outgoing direct message the alternate address can be our own,
so it is not used to learn a recipient mapping.
Two things depend on it:

- **Names** propagate in both directions when a mapping is learned (`wa/client.js`).
- **Reads** expand one JID into every JID for the same conversation
  (`db/lidmap.js`), so `GET /api/channels/971501234567@s.whatsapp.net/messages`
  returns the whole thread regardless of which address the sender used.

## Storage

Everything is under `./data/` on the host, bind-mounted into the containers:

```
data/
├── db/wpp.db        SQLite (messages, channel_meta, tokens, whitelist, tabs, lid_map, profile_pictures)
├── wa-session/      Baileys auth state — treat as a credential
└── media/           Only files explicitly saved
```

SQLite runs in WAL mode so reads do not block while Baileys is writing.

## Media policy

Media is never downloaded automatically. Messages store the mime type, size, sha256, and
the encrypted media key; the bytes are fetched from WhatsApp only when a caller asks for
that specific message, and written to disk only via the explicit `.../media/save` route.
This keeps the disk footprint of a busy account near zero.

Profile pictures follow the same rule. `GET /api/channels/:jid/picture` asks WhatsApp
only when the console actually displays an avatar, and the UI loads avatars lazily, so
only rows on screen ask. The preview-size bytes (a few KB) go into `profile_pictures`
for 24 hours, and so does "no picture visible", so privacy-hidden contacts are not queried
on every render. A transient failure is retried after 10 minutes and keeps serving the
previous picture meanwhile. When WhatsApp announces a picture change (`contacts.update`
with `imgUrl`), the row is dropped right away, so the 24 hours only limits how long a
missed announcement can leave an old picture showing. At most four picture queries run
at once (`wa/pictures.js`). The client tries the canonical JID first, then the chat's
other addresses from `expandJids()`.

## Event flow

Baileys events land on a Node `EventEmitter` that the server decorates onto Fastify. Two
transports fan it out:

- `/ws` — WebSocket, with per-chat and per-tab subscriptions. Used by the console.
- `/api/events` — Server-Sent Events. Used by `wpp watch`, because SSE needs nothing
  beyond Python's standard library.

### Auto-reply

After a message is stored, `wa/autoreply.js` looks at it on its own queue, so it never
slows ingestion. Only fresh `notify` messages from chats in the active rule set's scope
get as far as a decision, and every decision is logged. The rules, limits and checks are
pure functions in `util/autoreply.js`. Replies go out through `wa/send.js` like every
other send. See [`autoreply.md`](autoreply.md).

### Contact-name confidence and repair

Message profile names belong only to incoming authors. Outgoing message names
must never name a recipient, and outgoing sender addresses must never be paired
with the recipient address. Names are ranked: manual edits, address-book names,
chat/legacy names, then incoming profile names. Lower-ranked updates cannot
replace stronger names. The channel list prefers the phone-number name and
applies search limits after merging linked addresses.

On connection, legacy names matching an outgoing profile name for that recipient
are repaired from incoming history. Previous values are kept locally in
`contact_name_repairs`. If no incoming name is available, the UI falls back to the
address until contact sync provides one. Messages and allow-list entries are
preserved. A completion marker makes the repair run once, with the marker committed in the
same transaction as the corrections. Failed repairs can retry; successful ones
do not rescan the archive or overwrite newer profile names on reconnect.
Repair does not infer identity from matching names.

### Conversation operations

A known phone-number address and all of its mapped LIDs are one conversation.
Detail reads include every address; metadata edits and read cursors update all
addresses atomically. Delayed read requests cannot move the cursor backwards.
Tab counts count conversations, not address rows.

Allow-list checks use the same verified mapping. New entries use the canonical
phone-number address when known, and attempts to allow another address of an
already allowed contact return `DUPLICATE`. Existing LID entries remain effective.
Names and coincidentally equal numeric IDs never grant send permission; token
scope requirements still apply independently.

### Unread state

Unread counts do not come from the size of the message archive or delivery status.
`conversation_unread` stores WhatsApp snapshots and subsequent live deltas.
History counters are absolute; positive live counters increment them. An explicit
read update clears the count, and a mark-unread action is a flag rather than a
negative number. A newer snapshot can reconcile offline activity; stale history
cannot undo a more recent read.

Older installations did not preserve this state. Until a usable snapshot or read
event arrives, `unread_count` is null and `unread_known` is false. New activity can
supply an `unread_lower_bound`; the console shows a dot instead of inventing an
exact number. The CLI preserves that uncertainty in compact output, and the brief
reports whether its counts are complete. Unknown history is never counted as unread.

The console acknowledges a chat only after loading its messages while the page is
visible and focused. Failed requests, stale responses after switching chats, and
hidden tabs do not acknowledge anything. Reads apply across mapped addresses and
preserve tracked arrivals newer than the rendered page. These acknowledgements
are local to WPP; they do not send WhatsApp read receipts. WhatsApp read updates
are applied when received from the linked device.

Browser regression tests use synthetic API and WebSocket fixtures, with no live
account access. Install the UI dev dependencies and run `npm run test:browser`
from `ui/` with `BROWSER_EXECUTABLE` pointing to Chromium (default:
`/usr/bin/chromium-browser`). Tests start their own local Vite server and cover
visible/hidden reads, live arrivals, failed loads and rapid chat switching.
