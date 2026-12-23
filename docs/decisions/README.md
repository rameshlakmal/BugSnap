# Design decisions

These notes record the main design decisions in BugSnap, why the code looks the way it does, and what each choice costs. Each one points to the files and commits it is based on.

| # | Decision | Main files |
|---|---|---|
| 1 | [A local Node server and the user's own storage, not a BugSnap cloud](0001-local-server-and-own-storage.md) | `server/src/index.js`, `server/src/config.js`, `server/src/auth.js` |
| 2 | [Sharing through S3 (player in the bucket) or Google Drive, without SDKs](0002-sharing-through-s3-or-drive.md) (Drive part superseded by 6) | `server/src/s3.js`, `server/src/player-build.js` |
| 3 | [Android capture through Wireless debugging and the DevTools protocol](0003-android-capture-over-wireless-debugging.md) | `server/src/phone/` |
| 4 | [Several AI providers, with Claude Code as the default](0004-several-ai-providers-claude-code-default.md) | `server/src/ai.js` |
| 5 | [Replay with a choice of real clicks (debugger) or simple clicks](0005-replay-real-or-simple-clicks.md) | `extension/replay.js`, `extension/lib/replay-model.js` |
| 6 | [Share links through S3 only; Google Drive removed](0006-s3-only-sharing.md) (supersedes the Drive part of 2) | `server/src/s3.js`, `server/src/index.js`, `server/src/player-build.js` |

Format: Context, Decision, Alternatives considered, Consequences. Where the code does not show why a choice was made, the note states the trade-off instead of guessing a reason.
