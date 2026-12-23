# 6. Share links through S3 only; Google Drive removed

Supersedes the Google Drive half of [decision 2](0002-sharing-through-s3-or-drive.md).

## Context

Decision 2 kept two ways to share: an S3 bucket (player inside the bucket) and Google Drive (a Google Cloud app per user, plus a player hosted on Vercel, GitHub Pages or elsewhere with a Drive API key). The Drive path needed most of the setup steps, most of the troubleshooting in INSTALL.md, a player build (`server/scripts/build-viewer.js`, `vercel.json`, `.github/workflows/player.yml`, `viewer-site/`) and a second storage path that had to behave like the first (trim, re-share, stop sharing, delete).

## Decision

BugSnap shares only through an S3-compatible bucket the user owns (Backblaze B2, Cloudflare R2 or any S3 storage). "Only this computer" stays as the no-setup option. Removed: `server/src/drive.js`, the Google sign-in routes (`/auth/google`), the Drive player build and its hosting files, the Google app and player steps on the setup page, and the Drive fallback player in `server/public/viewer.js`. The manifest builder moved into `server/src/s3.js`.

Internal names stay: a recording's share state is still `record.drive`, and the extension still calls `/api/drive`. Renaming them would mean migrating saved recordings and changing the extension for no visible gain.

## Consequences

- Setup is two choices: a bucket (about 5 minutes) or nothing.
- Links already shared through Drive stop opening, because the player that read them is gone. At start the server forgets those links (`forgetDriveLinks` in `server/src/index.js`), so sharing such a recording again gives it a link in the bucket. A setup that had chosen Drive is asked to choose again.
- One storage path to test and maintain (`server/test/s3-mock.js`, `server/test/s3-e2e.js`).
