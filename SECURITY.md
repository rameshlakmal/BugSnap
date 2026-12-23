# Security

## Reporting a problem

Please don't open a public issue for a security problem. Use **Security → Report a vulnerability**
on this repository's GitHub page (a private report only the maintainers see). Say what you found,
how to reproduce it, and what someone could do with it. You'll get an answer within a week.

## What BugSnap captures, and where it goes

A recording holds what you'd see in the browser's DevTools while you reproduced the bug: the
video, your clicks and typing as steps, console messages, and the page's network requests.

- **It stays on your computer** until you share it. The BugSnap server runs on your machine and
  keeps recordings in `server/data`.
- **Share links** upload the recording to *your* S3 bucket as "anyone with the link". File names
  are random, so links can't be guessed. Use **Stop sharing** on a recording to delete its files
  from the bucket and take the link back.
- **Request and response bodies** are kept locally but left out of share links unless you switch
  them on (Settings → Sharing).
- **Location** is off unless you switch it on (Settings → General).

### Hidden before anything is saved

- Password fields, card and one-time-code fields, and fields named like secrets (token, API key,
  PIN, CVV, IBAN…). Mark anything else private with `data-private` on the element.
- Header values such as `Authorization`, `Cookie` and other auth/session/token headers.
- JSON and form fields named like secrets, and secret-looking values anywhere: JWTs,
  `Bearer …`, and common key formats (GitHub, Slack, Google, AWS, OpenAI, Anthropic, Stripe,
  GitLab, Atlassian).
- In every address: token-like query parameters, `#access_token=…` fragments, and long random path
  segments (password-reset and magic links).

Redaction can't know everything a page considers private (customer names in an admin panel, for
example). Don't record real customer data you aren't allowed to share.

### Screen recordings

Logs and network requests come only from the tab you are looking at, not from other open tabs.

## How the pieces are protected

| Part | Protection |
| --- | --- |
| Local server | Listens on this computer only (127.0.0.1). Answers only its own pages and the BugSnap extension; requests from other websites and DNS-rebinding tricks are refused. Won't listen on the network without sign-in. |
| Hosted server | Sign-in for everything (scrypt passwords, lockout after failed tries, personal access keys). Only admins change settings and connected accounts. Changing a password signs that person out everywhere. Everyone signed in sees the team's recordings. |
| Tokens and keys | Stored only on the server (`server/data`), never sent to the browser or the share player. A saved Jira or GitLab token is never sent to a different address. |
| Extension | The access key goes only to the exact server address you set, and only over https unless it's this computer; it's cleared when you change servers. BugSnap's pages can't be framed by other sites. Commands from web pages are limited to what the page UI needs. |
| Uploads | WebM recordings only, 2 GB each by default (`MAX_RECORDING_MB`). ffmpeg runs without a shell, with a fixed input format and a time limit. |
| Share player | A static page in your bucket that reads only from the same bucket. It holds no keys: the bucket's access key stays on your server. |

## Keep it up to date

Run `setup.cmd` (Windows) or `./setup.sh` (macOS, Linux) after downloading a new version: it
installs the latest packages and restarts the server.
