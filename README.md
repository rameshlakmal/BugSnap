<div align="center">

<img src="extension/icons/logo.svg" width="88" alt="BugSnap logo" />

# BugSnap

**Record a bug once. Share one link with everything a developer needs.**

Screen recordings and screenshots with console logs, network requests, user steps and an AI-written bug report, all in one shareable player. On your computer, or on an Android phone over Wi-Fi.

![Chrome](https://img.shields.io/badge/Chrome%20%2F%20Edge-Manifest%20V3-18181b?style=flat-square&logo=googlechrome&logoColor=white)
![Node](https://img.shields.io/badge/Node-22.9%2B-18181b?style=flat-square&logo=nodedotjs&logoColor=white)
![Sharing](https://img.shields.io/badge/Sharing-your%20S3%20bucket-18181b?style=flat-square&logo=backblaze&logoColor=white)
![AI](https://img.shields.io/badge/AI%20reports-Claude%20%C2%B7%20OpenAI%20%C2%B7%20Gemini%20%C2%B7%20Ollama-e5484d?style=flat-square)
![Android](https://img.shields.io/badge/Android-over%20Wi--Fi-18181b?style=flat-square&logo=android&logoColor=white)

**[Website](https://rameshlakmal.github.io/BugSnap/)** · **[Install guide](INSTALL.md)** · [Quick start](#quick-start) · [Features](#features) · [How it works](#how-it-works)

<img src="site/assets/img/player-steps.webp" alt="BugSnap player: the recording on the left, the recorded steps on the right" width="900" />

</div>

---

## Why BugSnap?

Writing a good bug report takes longer than finding the bug. BugSnap does the boring part for you:

| You do | BugSnap does |
|---|---|
| Click **Record this tab** and reproduce the bug | Captures the video, every click and keystroke as plain sentences, console errors, failed requests, browser, OS and screen size |
| Type what went wrong, in any language (English, Sinhala, Singlish…) | Writes a clean English bug report in your team's template |
| Pick **Link to share** and click **Create** | Gives you a public link that opens in a fast player, even before the upload finishes |
| Pick **GitHub issue** and click **Create** | Files the issue with labels, assignees, project board fields and the screenshots inline |
| Press **Replay** once the fix ships | Repeats your steps in a real browser, checks the error is gone and posts the result to the issue |
| Tap the **BugSnap button** on a web page on your Android phone | Records the page with its network requests, console and taps, and opens the recording on your computer |

---

## Features

### 🎥 Record a tab or your whole screen

A small control bar sits at the bottom of the page while you record: countdown, pause, stop and discard. Click the **pen** on it to draw on the page while you talk: pen, arrow or box, in red, yellow or white. The drawing is part of the video. **Done** (or Esc) clears it and gives you the page back; Ctrl+Z undoes the last mark. When you stop, the recording opens in a dialog right on top of the page you were testing (see below).

<p align="center"><img src="site/assets/img/rec-error.webp" alt="Recording a checkout page that shows an error, with the BugSnap control bar at the bottom" width="900" /></p>

### 📱 Record on an Android phone, over Wi-Fi

Test on a real phone and still get the network requests, console errors and steps, the same as on your computer. No cable, and nothing is added to the website you test.

<p align="center"><img src="site/assets/img/phone.webp" alt="The BugSnap button on a phone's web page, its menu, and the recording bubble with Stop" width="720" /></p>

**Pair the phone once** (Android 11 or newer, on the same Wi-Fi as your computer):

1. On the phone, turn on **Developer options** (Settings → About phone → tap *Build number* 7 times), then **Wireless debugging**.
2. In BugSnap **Settings → Phone**, press **Show QR code**. The first time, BugSnap downloads Google's free phone tools (about 7 MB).
3. On the phone, tap **Pair device with QR code** and scan it. If the QR code doesn't work, use **Pair device with pairing code** and type the code under *Other ways to connect*.

After that the phone connects by itself whenever it's on the same Wi-Fi.

**Record:** open any website in Chrome on the phone (Brave works too). A small BugSnap button floats on the page; drag it anywhere. Tap it and choose:

- **Record this page**: a smooth video of the page, no time limit.
- **Record whole screen**: everything on the phone, including the keyboard and other apps, up to 3 minutes. The phone explains this before it starts.
- **Screenshot**: opens in the screenshot editor on your computer, ready to mark up.

While recording, a small bubble with the timer fades so it stays out of the way. Tap it to bring back **Stop**. When you stop, the recording opens on your computer, ready for the report. The phone's model, Android version and browser go into the Info tab and the AI report. iPhones aren't supported.

### 🪄 Share or report, right after you capture

As soon as a recording or screenshot is done, a large dialog opens over the page:

- **Left:** the video with a **trim bar** (drag the handles to cut the start or end), or the screenshot editor.
- **Right:** **Create a [Link to share ▾ / GitHub issue]**.
  - **Link to share** + **Create**: copies the public link and opens it in a new tab.
  - **GitHub issue** + **Create**: the full issue form (AI writing, repository, labels, assignees, milestone, project boards) right in the dialog.
- **Folder:** pick or create a project folder for it. New captures go to the folder you used last.

On pages where extensions can't run (like `chrome://` pages), the dialog opens in its own tab.

### 🧭 A player built for debugging

Video on the left, DevTools on the right, synced to the timeline.

- **Steps**: `Clicks the "Pricing" link`, `Types "…" into the "Email" field`. Click a step to jump to that moment.
- **Console**: errors and warnings, colour-coded and shown as red dots on the progress bar.
- **Network**: a table like the browser's (name, method, status, domain, type, size, time and a waterfall) for every request: the page, scripts, styles, images, fonts, media, fetch/XHR and WebSockets. Filter by type or **Errors only**, and click a request for its headers, payload, response, timing breakdown or WebSocket messages. Passwords, tokens, cookies and auth headers are hidden.
- **Draw on a moment**: pause where it goes wrong and press **D** (or the pen button). Add a box, an arrow, a freehand mark or a line of text, choose how long it stays on screen (2 to 15 seconds), and save. Notes show over the video when it reaches that moment, also on the share link, and are marked on the progress bar in yellow. The AI writer reads them too. Open the same moment again to change or delete a note. Trimming the video moves the notes with it.
- **Capture a frame**: press **S** (or the camera button) to turn the current moment into a screenshot you can annotate. Captured frames appear as images in the recording's GitHub issue.
- **Info**: browser, OS, window size, time zone and every page visited.
- Keyboard controls (Space, J/L, M, F), resizable panel, and **Copy link at 0:07** to point at an exact moment.

<p align="center"><img src="site/assets/img/player-network.webp" alt="Network tab with the failed order request in red" width="900" /></p>

### 🔁 Replay a bug once it's fixed

Every recording becomes a test you can run again. Open the **Replay** tab in the player:

- **Steps** are the recorded clicks, typing and choices. Turn steps off, or change the text a step types. Passwords and other hidden values are never saved: the replay asks for them each time.
- **Checks** say what "fixed" means. BugSnap suggests them from what went wrong in the recording: *no console error like the one you saw*, *`POST /api/orders` succeeds*, *no server errors*. Add your own: text is (or isn't) on the page, the address contains something, or an element from a step is visible or shows a text. While recording, the ✓ button on the recording bar adds a check right there: click any part of the page and choose *be visible* or *show this text*.
- **Design checks** catch UI bugs: wrong color, size, spacing, font or alignment. With the ✓ button, click the element and choose *look like the design*: paste the CSS from Figma (Dev Mode → Code → CSS) or type the values, and BugSnap shows next to each one what the page has now (≠ where it differs). Or choose *line up with another element*, click the second one, and pick a rule: edges or centers line up, a gap of 12px, same width, stays inside, no overlap. Sizes are compared within half a pixel and colors within rounding, so 13px is not 14px but 120.4px is 120px. You can change the values, or paste more CSS, in the Replay tab later.
- **Run on**: replay on another copy of the site, like `http://localhost:3000` or staging, to check a fix before it ships.
- **Replay** opens a small window, asks how to click, runs the steps in a new browser window and shows each step and check passing or failing. **Real clicks** use Chrome's debugger, so every site reacts as if a person clicked (Chrome shows a "started debugging this browser" bar while it runs). **Simple clicks** need no debugger and show no bar, but a few sites ignore them. Results are saved on the recording, with a picture of the page at the end, and **Post to issue** adds a "✅ Verified fixed" (or "❌ Still failing") comment to its GitHub issue.
- **Playwright test** downloads the same steps and checks as a `.spec.ts` file. Put it in your project so the bug can't come back unnoticed: `BASE_URL=http://localhost:3000 npx playwright test`.

<p align="center"><img src="site/assets/img/player-run.webp" alt="Replay tab: a replay marked Fixed, and the checks it ran" width="900" /></p>

Replays follow links into new tabs, open hover menus, scroll long lists to find an item, and work inside rich text editors, web components and frames on the page. They stay on the recorded site (a step that leads to another site stops the run) and skip file uploads. If a step fails, choose **Try again**, **Continue** or **Stop here**. Steps recorded before BugSnap 1.12 replay from their CSS path and names, which breaks more easily.

### ✨ AI bug reports

Describe the problem in a sentence, pick **Bug** or **Suggestion**, and click **Write with Claude**. BugSnap combines your words with the steps, errors and environment it captured, and writes:

```
Pricing Page - Start trial button does nothing
[suggestion] Pricing Page - It would be better to …

Description · Preconditions · Steps to reproduce · Attachments · Actual result · Expected result · Technical details
```

The report is written for people first, and for the AI agent that may fix the bug. **Technical details** at the end is one block to copy into Claude Code, Cursor or similar: the exact page address, the buttons and fields used (selectors, test ids), the console errors with their stack trace, and the requests that belong to the bug with the server's error answer. The AI only picks which captured items matter; BugSnap writes them in exactly as they were captured. Values typed into requests are left out (only field names are listed), but read the block before you post to a public repository: an error answer can contain private data. Slack messages leave this block out.

<p align="center"><img src="site/assets/img/player-report.webp" alt="Report tab with a short description and the bug report written by Claude" width="900" /></p>

Choose who writes the report:

| Provider | What you need |
|---|---|
| **Claude Code** (default) | Claude Code installed and signed in. Uses your Claude plan, no API key. |
| **Anthropic** | API key |
| **OpenAI** | API key |
| **Google Gemini** | API key from Google AI Studio |
| **OpenRouter** | One key for hundreds of models |
| **Ollama** | Free local models. Nothing leaves your computer. |

### 📸 Screenshots with annotation

Press **Alt+Shift+S** for the capture bar (like the Windows Snipping Tool): pick screenshot or recording, then drag over an area, take what is on screen (**Enter**) or the **full page** with everything below it (**F**). Open menus and dialogs stay open while you select. Then mark it up: arrows, shapes (rectangle, ellipse, line, triangle, double arrow), highlight, pen, text, numbered markers and blur. Every mark can be moved and resized later, and text can be edited in place with its own size, colour and background.

- **Full page** scrolls the page by itself and joins the screens into one tall image. Headers and chat buttons appear once, and it works in apps where only the main area scrolls. It takes about a second per screen: stay on the tab until the editor opens, or press **Esc** to cancel. Very long pages stop after about 20 screens (16,000 pixels), and content inside embedded frames is not scrolled.
- **Already have a picture?** Taken with the Snipping Tool, Print Screen or your phone: copy it, then press **Alt+Shift+V** (or **Paste** in the panel). The editor opens with it, ready to mark up and turn into a GitHub issue or a link. You can also drop an image file on it.
- **A customer sent a link or a video?** On the same screen, paste their link (Loom, YouTube, Google Drive, an image…) and write the bug: the link itself is the attachment, nothing is downloaded or copied. BugSnap shows it as a card with the page's title and preview picture, and the issue gets it under **Attachment**. A video file they emailed can be dropped in too: it opens in the player like a recording. Pages are only read for the card when they are on the public internet, never this computer or your local network.
- **Ctrl+C** copies the annotated image, ready to paste anywhere.
- Screenshots **save automatically** the moment the editor opens, so you never lose one.
- Reopen any screenshot later with **Annotate** and keep editing.

### 🐙 GitHub issues in one click

Choose **GitHub issue** in the dialog after a capture (or **Send to GitHub** in the player). The form is already filled with the preconditions, steps and attachments. Describe the bug and click **Write with Claude** to write the full report. Pick the repository, labels, assignees, milestone and project boards (with their Severity, Priority and other dropdowns), then **Create**. Screenshots and captured frames go into the issue as images, not links, and the issue number shows on the recording so you can find it again.

<p align="center"><img src="site/assets/img/gh-comment.webp" alt="GitHub issue with a Verified fixed comment from BugSnap listing the checks that passed" width="900" /></p>

### 🔌 Jira, GitLab, Slack and Notion

Pick **Jira issue**, **GitLab issue**, **Slack message** or **Notion page** in the same dialog. Write the report with Claude, choose the project or database, and send. Jira and GitLab get the screenshots as attachments; Slack and Notion get the share link. Connect each one in Settings → More tools by pasting a token.

### 🗂️ All your recordings in one place

Every recording and screenshot lands in **All recordings**, even if you never copied the link. Filter by tab, screen, screenshots or recordings with errors, search with **Ctrl+K**, and hover a card to preview it.

Group them by project with **folders**: create one with **+** in the sidebar, then drag cards onto it, use the folder button on a card, or **Ctrl+click** several cards and choose **Move to folder**. Deleting a folder never deletes what's in it.

### ⚙️ Simple settings

Everything is on one page, opened from the gear in the extension: your name, server, phone, sharing, AI provider, GitHub, Jira, GitLab, Slack, Notion and keyboard shortcuts. Changes save as you make them. Explanations sit behind the small **(i)** next to each setting: hover over it or tap it. Your S3 storage is set on the setup page (`http://localhost:4800/setup`).

---

## How it works

```mermaid
flowchart LR
    A["🧩 Extension<br/>record · screenshot"] -->|video + logs| B["🖥️ Local server<br/>ffmpeg · AI · GitHub"]
    P["📱 Android phone<br/>Chrome, over Wi-Fi"] -->|video + logs| B
    B -->|upload, anyone with link| C["☁️ Your S3 bucket<br/>Backblaze B2 · Cloudflare R2 · any S3"]
    D["🌐 Share player<br/>in the same bucket"] -->|streams from| C
    E["👀 Anyone with the link"] --> D
```

1. The **extension** records the video and everything happening on the page. On a phone, the **server** does the same through Chrome's remote debugging, over Wi-Fi.
2. The **BugSnap server** (on your computer, or hosted for your team) makes the video seekable, builds the thumbnail and uploads it to **your own S3 bucket** (Backblaze B2, Cloudflare R2 or any S3 storage).
3. The **share link** opens a static player that lives in the same bucket and streams straight from it, so there is no website to host. People watching don't need the server or an account.

With a bucket connected, recordings are kept in the cloud: they play from your bucket, and the video or image is removed from your computer about an hour after it is uploaded and checked. Details, logs and thumbnails stay in `server/data`. To keep the files on your computer too, turn off **Settings → Sharing → Keep recordings only in the cloud**.

Your API keys and tokens stay on the server, in `server/data`. They are never sent to the browser or to the public player.

---

## Quick start

> **New laptop?** Follow the full step-by-step guide: **[INSTALL.md](INSTALL.md)** (with fixes for common problems).

You run your own BugSnap with your own storage and tokens. Nothing is shared with anyone else, including the people who make BugSnap.

**You need:** Windows 10/11, macOS or Linux; Chrome, Brave or Edge; and, if you want share links, an S3 bucket (Backblaze B2 has 10 GB free).

**1. Download it**

Get **`bugsnap-<version>.zip`** from the [latest release](../../releases/latest) and extract it somewhere permanent.

**2. Run setup**

Windows: double-click **`setup.cmd`**. macOS and Linux: run **`./setup.sh`** in the folder. It installs Node.js and ffmpeg if they are missing, starts BugSnap in the background every time you log in, and opens the setup page. Run it again any time after an update.

**3. Follow the setup page**

`http://localhost:4800/setup` walks you through it with a link for every step:

1. **Where recordings go:** cloud storage (S3), or only this computer (nothing to set up, links open only on it).
2. **Cloud storage:** a public bucket and a key on Backblaze B2 (10 GB free), Cloudflare R2 or any S3 storage. Paste four values, click **Save and test**, done: the share player goes into the bucket too. [Step-by-step](INSTALL.md#3b-your-storage-about-5-minutes).
3. **The extension:** `chrome://extensions` → Developer mode → **Load unpacked** → the `extension` folder (the setup page copies the path for you).

**4. Record your first bug**

Click the BugSnap icon on any website, then **Record this tab**. Or press **Alt+Shift+S** for the capture bar: screenshot or recording, of an area, the screen or the full page.

**5. Connect your tools (optional)**

In the extension's Settings (the gear):

- **AI reports:** pick a provider and add a key, or use Claude Code with no key.
- **GitHub:** a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with **Issues: Read and write**.
- **Jira, GitLab, Slack, Notion:** under **More tools**. Each card links to the page that makes the token and takes about a minute.

<details>
<summary><b>For the template's maintainer</b></summary>

- Mark the repository as a template once: **Settings → General → Template repository**.
- Keep personal things out of the code: your storage keys and tokens live in `server/data` and `server/.env`, which git ignores.
- The share player is built from `server/public` by `server/src/player-build.js` and uploaded into each person's bucket by the server; there is nothing to host.
- Tests: `npm run smoke` (needs a running server), `npm run test:s3`, `npm run test:integrations`, `npm run test:update`. CI runs them on every push (`.github/workflows/ci.yml`).
- Releases: set `version` in `extension/manifest.json`, commit, then `git tag v<version> && git push origin v<version>`. The Release workflow attaches the download ZIPs, and everyone's BugSnap offers the update within the hour (Settings → About → Update now, `server/src/update.js`). Updates come from the repository named under `"bugsnap": { "updates" }` in `server/package.json`; set it to your own repository if you publish your own copy, or to `""` to turn updates off. `UPDATE_REPO` overrides it; `BUGSNAP_UPDATES=off` disables installing.

</details>

<details>
<summary><b>Manual setup (without the setup script)</b></summary>

```bash
cd server
npm install
npm start              # http://localhost:4800, then open /setup
```

Background start on Windows: `powershell -ExecutionPolicy Bypass -File server\scripts\windows\install-autostart.ps1` (add `-Restart` after updates, `-Uninstall` to turn it off). On macOS and Linux: `./setup.sh` (`--restart`, `--uninstall`). Log: `server/data/server.log`.

</details>

> After updating, run setup again (it restarts the server) and click the reload icon on the BugSnap card in `chrome://extensions`.

### Host it for your team

Run the server on an always-on machine (for example a free Oracle Cloud VM) so you don't have to keep your computer on. One script installs everything with HTTPS, each person signs in with their own name and password, and the extension connects with a personal access key. The first person added is the admin who manages settings and connected accounts; everyone signed in shares the team's recordings.

On Ubuntu 24.04, with ports 80 and 443 open and a domain pointing at the server:

```bash
curl -fsSL https://raw.githubusercontent.com/rameshlakmal/BugSnap/master/server/deploy/setup.sh -o setup.sh
REPO=https://github.com/rameshlakmal/BugSnap.git bash setup.sh <your-domain>

cd /opt/bugsnap/app/server
sudo -u bugsnap npm run user add <name>     # asks for a password, prints an access key
sudo systemctl restart bugsnap
```

No domain? Use the server's IP with [sslip.io](https://sslip.io), like `129-154-10-20.sslip.io`. Then put `https://<your-domain>` and the access key in the extension's **Settings → Server**. To update later, run `bash /opt/bugsnap/app/server/deploy/update.sh`.

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| **Alt+Shift+X** | Stop recording |
| **Alt+Shift+P** | Pause or resume |
| **Alt+Shift+S** | Capture bar: screenshot or recording, area, visible part or full page |
| **Alt+Shift+V** | New screenshot from an image you copied (Snipping Tool, Print Screen) |
| **Ctrl+C** (in the editor) | Copy the annotated screenshot |
| **S** (in the player) | Capture the current frame as a screenshot |
| **D** (in the player) | Draw a note on the current moment |
| **Ctrl+K** (in Recordings) | Search |

Change them at `chrome://extensions/shortcuts`.

---

<details>
<summary><b>Configuration (server/.env)</b></summary>

All optional.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4800` | HTTP port |
| `HOST` | `127.0.0.1` | Only this computer can reach the server. Other values (e.g. `0.0.0.0`) need sign-in (`REQUIRE_LOGIN=1` and users); the server won't start without it. |
| `ALLOWED_HOSTS` | empty | Extra host names (with port) the server answers to, comma-separated, e.g. `bugsnap.lan:4800`. `localhost` and `PUBLIC_BASE_URL` are always allowed. |
| `MAX_RECORDING_MB` | `2048` | Largest recording the server accepts |
| `PUBLIC_BASE_URL` | `http://localhost:PORT` | Base for local share links |
| `UPLOAD_TOKEN` | empty | Shared secret the extension must send to upload (older setup; hosted servers use sign-in and access keys instead) |
| `REQUIRE_LOGIN` | empty | `1` requires sign-in for everything (set by the hosting script). Add people with `npm run user add <name>`; the first is the admin (`npm run user admin <name>` adds more). |
| `DATA_DIR` | `server/data` | Where recordings are stored |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg binary |
| `DISABLE_LIST` | empty | `1` hides the list of all recordings |
| `ANTHROPIC_API_KEY` | empty | Anthropic key (can also be added in Settings) |
| `CLAUDE_CODE_PATH`, `AI_MODEL` | auto, `sonnet` | Claude Code location and model |
| `GITHUB_TOKEN` | empty | GitHub token (can also be added in Settings) |

</details>

<details>
<summary><b>Project layout</b></summary>

```
extension/               Chrome/Edge extension (Manifest V3, plain JavaScript, no build step)
  background.js          service worker: start/stop, metadata, screenshots, routing
  page-hook.js           console, errors, fetch and XHR capture (only while recording)
  content.js             turns clicks and typing into readable steps
  overlay.js             recording control bar on the page
  panel.js               rounded in-page panel for the toolbar button
  popup.*                record, screenshot, last recording
  recorder.*, offscreen.*  screen and tab recording
  snip.js, snap.*        area selection and screenshot editor
  full-page.js           full page screenshots (scroll, capture, join)
  review.*               the share-or-report dialog after a recording
  library.*              All recordings window (with folders)
  settings.*             settings page
server/                  Node + Express
  src/index.js           API, local player, upload queue, folders, trimming, frames
  src/auth.js            sign-in and access keys for a hosted server
  src/s3.js              S3 storage: upload, sharing, manifests, the share player in the bucket
  src/ai.js              AI reports (Claude Code, Anthropic, OpenAI, Gemini, OpenRouter, Ollama)
  src/github.js          GitHub issues and project boards
  src/media.js           ffmpeg: seekable video, thumbnails and trimming
  src/phone/             Android over Wi-Fi: pairing (adb), the button on the phone, recording
  public/                player, recordings grid
  src/player-build.js    builds the share player that goes into the bucket
  scripts/user.js        add people, passwords and access keys (npm run user)
  deploy/                setup and update scripts for hosting on Ubuntu
  test/                  end-to-end and S3 tests
```

</details>

<details>
<summary><b>Tests</b></summary>

```bash
cd server
npm run smoke        # end-to-end API check (server must be running)
npm run test:s3      # S3 upload logic against a fake bucket, offline
npm run test:phone   # phone recording helpers, offline
```

</details>

<details>
<summary><b>Known limits</b></summary>

- Share links are "anyone with the link". To stop sharing one, open it in the player and choose **Stop sharing**: its files are removed from the bucket.
- The server must be running while you record and upload; people watching only need the link.
- Network capture lists every request of the recorded tab with headers and timing; request and response bodies are kept for fetch/XHR calls (up to 64 KB each). Passwords, tokens, cookies, auth headers, JWTs and API keys are replaced with ••••, and so are secrets in addresses (see [SECURITY.md](SECURITY.md)). Bodies stay out of share links unless you turn them on in Settings. Avoid recording real customer data. Requests made by service workers are not captured.
- Screen recordings take logs and network requests only from the tab you are looking at.
- Trimming re-encodes the video and replaces it (the share link stays the same); it can't be undone.
- Recordings stop automatically after 30 minutes.
- Screen recordings capture any app on video, but steps and logs come only from browser tabs.
- The control bar appears in tab recordings. Minimise it to a dot if it's in the way.
- Screenshots capture the page and its details; console and network logs come only with recordings.
- Phone recording needs Android 11 or newer with Wireless debugging on, and the phone on the same Wi-Fi as the computer running BugSnap. Some phones turn Wireless debugging off when the Wi-Fi changes or after a while; turn it on again and the phone reconnects. iPhones aren't supported.
- On a phone, steps and logs come from the browser tab with the BugSnap button. The faded bubble shows in *Record this page* videos (it's part of the page); screenshots hide it.

</details>

---

<div align="center">

Made for faster, clearer bug reports. [MIT licensed](LICENSE) · [Security](SECURITY.md)

</div>

## How this was built

BugSnap was built with Claude Code as the implementation partner. I owned the product idea, the feature design, the architecture decisions and every review; Claude wrote most of the code under my direction.
