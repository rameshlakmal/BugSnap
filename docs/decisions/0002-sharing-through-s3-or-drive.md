# 2. Sharing through S3 (player in the bucket) or Google Drive, without SDKs

> **Superseded in part.** Google Drive was removed in [decision 6](0006-s3-only-sharing.md); S3 is the only way to share. The S3 parts below still hold.

## Context

Share links must open for anyone, without the BugSnap server (decision 1). Google Drive came first (`server/src/drive.js`). It needs a Google Cloud app from each user and a separately hosted player with a Drive API key (commit 0abd87d). That is a long setup.

## Decision

S3-compatible storage (Backblaze B2, Cloudflare R2 and others) was added as the easier option (commit 8868918). The server uploads the share player into the bucket itself under `p/`, next to the data (`d/<slug>/`) and a small forwarding page at `<slug>` for short links (`server/src/s3.js`, header comment). Player, manifest and video share one origin, so the bucket needs no CORS rules.

Both stores talk to their APIs with plain `fetch`. `s3.js` signs requests with its own AWS Signature V4 code; `drive.js` uses no Google SDK. The server's only runtime dependencies are Express, the Anthropic SDK and a QR code library (`server/package.json`).

Each recording remembers which store its link lives in, so changing the setting does not break old links (`storeOf` in `server/src/index.js`).

## Alternatives considered

- The AWS SDK. The code avoids it on purpose ("Requests are signed with AWS Signature V4 using plain fetch: no SDK").
- Drive only, which keeps the Google Cloud and player-hosting steps for everyone.
- One central player for all users, which would conflict with decision 1.

## Consequences

- S3 setup is a public bucket and a key; "Save and test" checks it (`s3.js`, `test()`).
- Hand-written signing is security-sensitive code to maintain. It is checked against the official AWS CLI in `server/test/s3-sig-awscli.js`, and against a fake S3 server in `server/test/s3-mock.js`.
- Links are "anyone with the link". Privacy rests on the random 22-character slug and the user's own bucket settings.
- Two storage paths must behave the same (trim, re-share, stop sharing, delete).
- The player's early script is built inside a JavaScript template string. In b13f1f7 a regex `\w` in that string lost its backslash, so the early manifest fetch for short Drive links never ran. The player still worked, only slower. Fixed in 8868918 (`server/src/player-build.js`).
