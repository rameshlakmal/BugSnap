# Install BugSnap on your computer

A step-by-step guide for Windows, macOS or Linux. About **10 minutes** with share links (an S3 bucket you own), **5 minutes** without.

You end up with your own copy of BugSnap and, if you want share links, your own storage bucket that also holds the share player. Nothing is shared with anyone else, including the people who make BugSnap.

---

## Before you start

| You need | Why |
| --- | --- |
| Windows 10/11, macOS 12+ or Linux | BugSnap runs a small helper program in the background |
| Chrome, Brave or Edge | For the extension |
| An S3 bucket *(optional)* | Only if you want share links. Backblaze B2 (10 GB free), Cloudflare R2 or any S3 storage |

You do **not** need to install Node.js or ffmpeg yourself. Setup does it (on macOS it uses [Homebrew](https://brew.sh); install that first if you don't have it).

---

## Step 1. Download BugSnap

Open the [latest release](../../releases/latest) and download **`bugsnap-<version>.zip`**. Extract it somewhere permanent, for example `Documents/bugsnap`. **Don't leave it in Downloads**: the browser extension loads from this folder.

- **Windows:** right-click the ZIP → **Properties** → tick **Unblock** (if you see it) → **OK**, then right-click → **Extract All**.

## Step 2. Run setup

**Windows:** double-click **`setup.cmd`** in the folder.

- If Windows shows **"Windows protected your PC"**, click **More info → Run anyway**.
- If it asks for permission to install Node.js or ffmpeg, click **Yes**.

**macOS or Linux:** open a terminal in the folder and run:

```bash
./setup.sh
```

It may ask for your password to install Node.js or ffmpeg.

Setup has four parts and prints each one:

```
[1/4] Node.js and ffmpeg     installs them if they are missing
[2/4] Server packages        downloads its parts, creates its settings file
[3/4] Background server      starts BugSnap now and every time you log in
[4/4] Finish in your browser opens http://localhost:4800/setup
```

When it finishes, the setup page opens by itself. BugSnap keeps running in the background.

## Step 3. Follow the setup page

The page at **http://localhost:4800/setup** walks you through the rest, with a link for every step.

### 3a. Where should recordings go?

- **Cloud storage (S3)**: share links anyone can open, from a bucket you own on Backblaze B2 (10 GB free), Cloudflare R2 or any S3 storage. Continue with 3b.
- **Only this computer**: no setup. Recordings stay on your laptop and links only work on it. Skip to Step 4. You can add a bucket later.

### 3b. Your storage (about 5 minutes)

BugSnap uploads recordings to a public bucket you own and puts the share player in the same bucket, so there is no website to host. File names are random, so links can't be guessed, and nobody can list or change the files without your key. The key stays on your computer.

**Backblaze B2:**

1. **Sign up** for B2 Cloud Storage and **verify your email** (Backblaze needs it before a bucket can be public).
2. **Create a bucket**: Buckets → **Create a Bucket**, a unique name such as `bugsnap-yourname`, Files in Bucket are **Public**. If Backblaze asks for a small card payment first, it goes to your account balance.
3. Copy the bucket's name and its **Endpoint** (like `s3.us-west-004.backblazeb2.com`).
4. **Make a key**: Application Keys → **Add a New Application Key**, access to your bucket only, **Read and Write**. Copy the **keyID** and **applicationKey** (shown only once).
5. Paste the four values on the setup page and click **Save and test**. When it says **Ready**, you're done.

Recommended: in Backblaze, **Caps & Alerts**, set the daily download cap to $0, so downloads beyond the free amount (3 times what you store) stop instead of costing money.

**Cloudflare R2:** create a bucket, turn on public access (your own domain, or the r2.dev address), make an API token with Object Read & Write, then paste the S3 endpoint, bucket, keys and the public address. **Other S3 storage:** a public-read bucket and a key that can read, write and delete.

## Step 4. Add the extension to your browser

The setup page copies the folder path for you.

1. Open your browser's extensions page:
   - Chrome: `chrome://extensions`
   - Brave: `brave://extensions`
   - Edge: `edge://extensions`
2. Turn on **Developer mode** (top right in Chrome and Brave, left side in Edge).
3. Click **Load unpacked** and pick the **`extension`** folder inside your BugSnap folder (paste the copied path into the address bar of the folder picker).
4. Click the puzzle-piece icon in the toolbar and **pin** BugSnap so it's always visible.

## Step 5. Try it

- Click the BugSnap icon on any website → **Record this tab**. Click stop when done, and the recording opens with its link.
- Or press **Alt+Shift+S** for the capture bar: screenshot or recording, of an area, the screen or the full page.

| Shortcut | Does |
| --- | --- |
| Alt+Shift+S | Open the capture bar |
| Alt+Shift+P | Pause or resume a recording |
| Alt+Shift+X | Stop and save a recording |

Change them at `chrome://extensions/shortcuts`.

## Step 6. Connect your tools (optional)

Open the extension's **Settings** (the gear in the BugSnap popup):

- **AI reports**: pick a provider and paste its key, or use Claude Code with no key.
- **GitHub**: a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with **Issues: Read and write**.
- **More tools**: **Jira, GitLab, Slack, Notion**. Each card links to the page where you make the token and takes about a minute.

Tokens stay on your computer. They are never sent to the browser or to anyone else.

**Privacy defaults.** Location is off (Settings → General), and request and response bodies stay out of share links (Settings → Sharing). Turn them on only if you need them. What BugSnap captures and hides is described in [SECURITY.md](SECURITY.md).

---

## Updating

BugSnap checks for a new version every hour. When there is one, the extension's panel says **BugSnap x.y.z is out**:

1. Open **Settings → About** (the panel's notice takes you there) and click **Update now**.
2. Wait about a minute. BugSnap downloads the new version, restarts, and the extension reloads itself.

Your recordings and settings (`server/data`, `server/.env`) are never touched. This works however you got BugSnap: the release ZIP or `git clone`. Pages that were already open need a refresh before the capture tools work on them again.

**No "Update now" button, or it never finds an update?** Update by hand once; after that the button works. It depends on how you got BugSnap:

- **From a ZIP, or a copied folder:** download **`bugsnap-<version>.zip`** from the [latest release](../../releases/latest), extract it, and copy everything in it over your BugSnap folder (replace files when asked). Your `server/data` folder and `server/.env` are not in the ZIP, so they are kept.
- **With `git clone`:** in the BugSnap folder, run `git pull`.

Then, in every case:

1. Run setup again: **`setup.cmd`** on Windows, `./setup.sh` on macOS and Linux. It restarts BugSnap with the new version.
2. On your extensions page (`chrome://extensions`), click the **reload** icon on the BugSnap card.

**Share player:** nothing to do: BugSnap uploads the new player to your bucket after an update.

## Something not working?

| Problem | Fix |
| --- | --- |
| Setup says **winget is not available** | Install "App Installer" from the Microsoft Store, then run `setup.cmd` again. Or install [Node.js LTS](https://nodejs.org) and [ffmpeg](https://www.gyan.dev/ffmpeg/builds/) yourself. |
| Setup says **port 4800 is in use** | Another program uses that port. Close it, or restart the laptop and run setup again. |
| The extension says it **can't reach BugSnap** | Run setup again (`setup.cmd`, or `./setup.sh --restart`). It restarts the background helper. The log is in `server/data/server.log`. |
| macOS: setup says **Homebrew is needed** | Install it from [brew.sh](https://brew.sh), then run `./setup.sh` again. |
| Settings says **use https://** for the server | A server on another computer must use https. Only `localhost` may use http. |
| **Save and test** fails on the setup page | The message says which part failed. Usually the bucket isn't public, or the key can't write to it (step 3b). Backblaze also needs your email verified before a bucket can be public. |
| A share link shows **"Can't load this recording"** | Open the setup page and click **Save and test** again: it checks the bucket and puts the player back in it. |
| Nothing happens on **Alt+Shift+S** | Another app uses the shortcut. Change it at `chrome://extensions/shortcuts`. |

To check everything without changing anything, open a terminal in the folder and run:

```
setup.cmd -Check        (Windows)
./setup.sh --check      (macOS, Linux)
```

## Uninstall

1. Remove the extension from your extensions page.
2. Stop the background server:
   - Windows: `powershell -ExecutionPolicy Bypass -File server\scripts\windows\install-autostart.ps1 -Uninstall`
   - macOS, Linux: `./setup.sh --uninstall`
3. Delete the BugSnap folder. Recordings you shared stay in your bucket until you delete them there (or delete the bucket).
