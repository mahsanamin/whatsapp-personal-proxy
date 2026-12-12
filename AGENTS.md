# Working on WhatsApp Personal Proxy

WPP runs a Fastify server linked to a WhatsApp account through Baileys. It stores
messages in SQLite. The owner uses the React web console. Other machines use the
single-file Python CLI, `wpp`, with a scoped bearer token.

## Working with Codex

Carry an authorized task through implementation and verification. Use the permissions
available in the session, resolve routine choices independently, and continue after
recoverable failures. An explicit instruction limiting the files or actions takes
precedence. Ask only when progress requires missing information or new authorization.

For a local CLI session with full filesystem access and no command approval prompts,
launch from this checkout with `codex --sandbox danger-full-access --ask-for-approval never`.
The launcher and any managed policy determine the effective permissions. Editing
this file cannot change the sandbox of a running session.

## Start of a coding session

Check the published Baileys versions against the resolved version at
`packages["node_modules/@whiskeysockets/baileys"].version` in `server/package-lock.json`.
Use local npm or run the same query in Docker:

```sh
npm view @whiskeysockets/baileys versions --json
# Docker alternative
docker run --rm node:24-alpine npm view @whiskeysockets/baileys versions --json
```

Compare versions numerically. Exclude prereleases and the deprecated 6.17.16.
Check the candidate with `npm view @whiskeysockets/baileys@<version> deprecated`.
If a newer supported stable release is available, tell the user before other coding
work. A version check alone does not authorize a dependency upgrade.

## Where to look

| When working on | Read |
| --- | --- |
| Setup and stack commands | [README](README.md), [configuration](docs/configuration.md), and the `proxy` script |
| Server, console, or CLI changes | [Architecture](docs/architecture.md), [project structure](docs/project-structure.md), and the rules for [security](docs/ai_rules/security.md), [code conventions](docs/ai_rules/code-conventions.md), [error handling](docs/ai_rules/error-handling.md), and [testing](docs/ai_rules/testing.md) |
| Routes, guards, or scopes | [Adding endpoints](docs/ai_rules/adding-endpoints.md) and [API reference](docs/endpoints.md). Verify the route registration in `server/src/index.js` and the guard in the handler's route options. |
| CLI changes or agent use | [CLI reference](docs/cli.md) and [agent usage](docs/llm-reference.md). Keep `wpp` a single Python file using only the standard library. |
| Auto-reply | [Rule format, limits, privacy, and simulation](docs/autoreply.md) |
| An upcoming feature | [Feature brief workflow](features/README.md) and the corresponding brief in `features/upcoming/` |

## Behavior to preserve

- nginx strips `/api/` when proxying REST requests. Declare `/channels` in Fastify
  and call `/api/channels` at the edge. The console WebSocket uses `/ws`. The Vite
  dev server and production UI container both listen on port 5973.
- An authenticated console session passes `requireScope`. A bearer token alone
  cannot pass `requireSession`. Token sends require the destination's send scope
  and, for non-personal DMs and groups, an allow-list match. See
  `server/src/util/sendPermission.js`. Keep the general `POST /send` session-only.
- The public bootstrap route `/api/cli/wpp` serves the CLI without credentials.
  Treat the linked-device session directory and CLI tokens as credentials.
- For DM history, use `expandJids()` in `server/src/db/lidmap.js` to read both
  the phone-number and linked-device JIDs. Keep per-message failure handling in
  `server/src/wa/client.js` so one malformed event cannot interrupt the batch.
- Media download is on demand by default. With `MEDIA_AUTO_DOWNLOAD=1` or
  `true`, ingestion can archive eligible media subject to
  `MEDIA_AUTO_DOWNLOAD_MAX_MB`. See `server/src/config.js` and `archiveMedia()`
  in `server/src/wa/client.js` when changing this behavior.
- Use a separate least-privilege token for each CLI client. CLI operations normally
  return JSON on stdout and structured failures on stderr with a nonzero exit.
  `wpp watch` streams events. Pass `--yes` only for the exact write the user
  authorized. For a send, authorization must cover the recipient and message.

## Verification

Run `./proxy test` from the repository root for server and CLI changes. The server
suite uses Node 24 or later and installed server dependencies, including native
`better-sqlite3`. The script prefers local npm and falls back to a Node 24 Docker
container. The CLI suite uses host Python 3. Check the output for both suites
because the script skips a suite when its runner is unavailable.

For the UI unread flow, run `npm --prefix ui run test:browser` with UI dependencies
and Chromium installed. Set `BROWSER_EXECUTABLE` if Chromium is outside the test's
default path. This browser check runs separately from `./proxy test`.

Enable the pre-push hook once per clone with `git config core.hooksPath .githooks`.
See [.githooks/pre-push](.githooks/pre-push) for its server syntax check, UI build,
CLI checks, unit suites, package checks, dependency audits, and personal-data sweep.
