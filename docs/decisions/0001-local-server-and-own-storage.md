# 1. A local Node server and the user's own storage, not a BugSnap cloud

## Context

A recording needs work a browser extension cannot do well on its own. The video has to be made seekable and trimmed with ffmpeg (`server/src/media.js`). API keys for AI, GitHub, Jira and the rest have to live somewhere the browser and the public player never see. Share links have to work for people who have no account. Each of these could be served by a central BugSnap backend.

## Decision

Each person runs their own BugSnap server on their own computer (`server/src/index.js`, Express). It listens on `127.0.0.1` by default (`server/src/config.js`). Recordings are uploaded to storage the user owns: an S3 bucket (Google Drive was also an option until [decision 6](0006-s3-only-sharing.md)). The share link opens a static player that reads straight from that storage (README, "How it works"). Keys and tokens stay in `server/data` and `server/.env`.

For teams, the same server can be hosted on one machine with sign-in and per-person access keys (`server/src/auth.js`, `HOSTING.md`, commit e2c40d7).

## Alternatives considered

- A central hosted backend that stores everyone's recordings. The code has no such service; the README states that nothing is shared with the people who make BugSnap.
- An extension-only tool with no server. It would have no ffmpeg step and would have to hold tokens in the browser.

## Consequences

- No hosting cost or user data on the maintainer's side. Each user owns their recordings.
- Setup is heavier. Users install Node.js and ffmpeg, which `setup.cmd`, `setup.sh` and the setup page (`server/src/setup.js`) try to automate. The setup script itself had a first-install bug, fixed in 769bd8e.
- The server must be running while recording and uploading (README, "Known limits").
- A local HTTP API is a target for other websites. The server checks `Origin` and `Host` against cross-site requests and DNS rebinding (`server/src/index.js` around line 102, commit bf5ce6f). It refuses to listen on the network without sign-in (around line 1938, commit 8ccd374).
- Updates have to reach every copy, so the server installs GitHub releases itself (`server/src/update.js`, commit 70f5818).
