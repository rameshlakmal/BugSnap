# Install BugSnap on your computer

A step-by-step guide for Windows, macOS or Linux. About **15 minutes** with share links, **5 minutes** without.

You end up with your own copy of BugSnap: your own Google app, your own Drive, your own share player. Nothing is shared with anyone else, including the people who make BugSnap.

---

## Before you start

| You need | Why |
| --- | --- |
| Windows 10/11, macOS 12+ or Linux | BugSnap runs a small helper program in the background |
| Chrome, Brave or Edge | For the extension |
| A Google account *(optional)* | Only if you want share links. A **personal** account works best: company accounts often block new apps |
| A GitHub or Vercel account *(optional)* | One free place to host your share player. Netlify or any other host works too |

You do **not** need to install Node.js or ffmpeg yourself. Setup does it (on macOS it uses [Homebrew](https://brew.sh); install that first if you don't have it).

---

## Step 1. Download BugSnap

Open the [latest release](../../releases/latest) and download **`bugsnap-<version>.zip`**. Extract it somewhere permanent, for example `Documents/bugsnap`. **Don't leave it in Downloads**: the browser extension loads from this folder.

- **Windows:** right-click the ZIP → **Properties** → tick **Unblock** (if you see it) → **OK**, then right-click → **Extract All**.
- **Want your share player on Vercel or GitHub Pages?** Those build it from a GitHub repository, so make your own copy instead: **Use this template → Create a new repository** (or fork), then **Code → Download ZIP** or `git clone`. Your recordings are never stored in the repository.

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

- **Google Drive**: you get share links anyone can open. Continue with 3b and 3c.
- **Only this computer**: no setup. Recordings stay on your laptop and links only work on it. Skip to Step 4.

### 3b. Your Google app (about 5 minutes)

BugSnap uses your own Google app to save to your Drive. Each link on the page opens the right Google Cloud screen:

1. **Create a project** named `BugSnap`.
2. **Turn on the Google Drive API**. Check that the BugSnap project is selected at the top of the page.
3. **Set up the sign-in screen**: Get started, app name `BugSnap`, your email, audience **External**, Create.
4. **Add the Drive permission**: Add or remove scopes, paste `https://www.googleapis.com/auth/drive.file` under "Manually add scopes", Update, Save.
5. **Publish the app**: Publish app, Confirm. Don't skip this: an app left in "Testing" signs you out every 7 days.
6. **Create the sign-in client**: type **Desktop app**, name `BugSnap`, Create.

Paste the **client ID** and **client secret** on the setup page and click **Save and connect Drive**. Sign in with Google. If Google says *"Google hasn't verified this app"*, click **Advanced → Go to BugSnap**. It's your own app, so this is expected.

### 3c. Your share player (about 3 minutes)

The player is the web page that opens when someone clicks a share link. You host it yourself, for free, wherever you prefer.

First, **create an API key** in Google Cloud: Create credentials → API key. Then edit it: **API restrictions → Restrict key → Google Drive API → Save**.

Then pick one place for the player. The setup page shows the steps for the one you click.

| | Vercel | GitHub Pages | Somewhere else |
| --- | --- | --- | --- |
| Cost | Free (Hobby plan) | Free | Depends on the host |
| Your GitHub copy | Can be private | Must be public | Either |
| Updates | Automatic on every push | Automatic on every push | You upload again |
| Address | `your-project.vercel.app` | `your-name.github.io/your-copy` | Whatever your host gives |

#### Option A: Vercel

1. Go to [vercel.com/new](https://vercel.com/new) and sign in with GitHub.
2. **Import** your BugSnap copy. Not in the list? Click **Adjust GitHub App Permissions** and give Vercel access to it.
3. Leave the build settings as they are (BugSnap's `vercel.json` fills them in). Open **Environment Variables** and add:
   Name: `DRIVE_API_KEY`. Value: the key.
4. Click **Deploy** and wait about a minute.
5. On the project page, copy the address under **Domains**: the short one, like `https://your-project.vercel.app`. (Not the long deployment address with random letters: that one asks viewers to log in.)

#### Option B: GitHub Pages

1. On your GitHub copy: **Settings → Secrets and variables → Actions → Variables tab → New repository variable**.
   Name: `DRIVE_API_KEY`. Value: the key.
2. **Settings → Pages → Source: GitHub Actions.** (Your copy must be public for this on a free account.)
3. **Actions tab → Player → Run workflow.** Wait about a minute until it shows a green tick.
4. Your address is `https://<your-name>.github.io/<your-copy>`. The setup page fills it in for you.

#### Option C: Somewhere else (Netlify, Cloudflare Pages, your own server)

1. Paste your key on the setup page and click **Save and check** (the check fails for now, that's fine).
2. Open a terminal in the `server` folder and run `npm run build:viewer`. It makes a `viewer-site` folder next to `server`.
3. Upload that folder to your host. The easiest: drag it onto [Netlify Drop](https://app.netlify.com/drop).
4. Copy the address your host gives you. It must start with `https://`.

**Finally**, back on the setup page: pick the same option, paste the key and the address, and click **Save and check**. It says **Player is live** when everything is right.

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
- Or press **Alt+Shift+S** for the capture bar: screenshot or recording, of an area or the whole page.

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

**Privacy defaults.** Location is off (Settings → General), and request and response bodies stay out of share links (Settings → Google Drive). Turn them on only if you need them. What BugSnap captures and hides is described in [SECURITY.md](SECURITY.md).

---

## Updating

BugSnap checks for a new version every hour. When there is one, the extension's panel says **BugSnap x.y.z is out**:

1. Open **Settings → About** (the panel's notice takes you there) and click **Update now**.
2. Wait about a minute. BugSnap downloads the new version, restarts, and the extension reloads itself.

Your recordings and settings (`server/data`, `server/.env`) are never touched. This works however you got BugSnap: the release ZIP, a template copy or `git clone`. Pages that were already open need a refresh before the capture tools work on them again.

**Coming from a version without "Update now"** (before 1.10.0), update by hand once:

1. Get the new files (download the [latest release](../../releases/latest) again, or `git pull`) and copy them over your BugSnap folder. **Keep your `server/data` folder and `server/.env` file.**
2. Run setup again: **`setup.cmd`** on Windows, `./setup.sh` on macOS and Linux. It restarts BugSnap with the new version.
3. On your extensions page, click the **reload** icon on the BugSnap card.

**Share player on Vercel or GitHub Pages:** it is built from your GitHub copy, not from this folder. Player changes are rare and the release notes say when there is one; then update your GitHub copy (**Sync fork**, or copy the `server/public` files into it) and it rebuilds by itself.

## Something not working?

| Problem | Fix |
| --- | --- |
| Setup says **winget is not available** | Install "App Installer" from the Microsoft Store, then run `setup.cmd` again. Or install [Node.js LTS](https://nodejs.org) and [ffmpeg](https://www.gyan.dev/ffmpeg/builds/) yourself. |
| Setup says **port 4800 is in use** | Another program uses that port. Close it, or restart the laptop and run setup again. |
| The extension says it **can't reach BugSnap** | Run setup again (`setup.cmd`, or `./setup.sh --restart`). It restarts the background helper. The log is in `server/data/server.log`. |
| macOS: setup says **Homebrew is needed** | Install it from [brew.sh](https://brew.sh), then run `./setup.sh` again. |
| Settings says **use https://** for the server | A server on another computer must use https. Only `localhost` may use http. |
| Google says **access blocked** | Use a personal Google account, and check step 3b.5 (publish the app). |
| A share link shows **"Can't load this recording"** | Check `DRIVE_API_KEY` where your player lives (step 3c). After changing it, rebuild: Vercel **Deployments → ⋯ → Redeploy**; GitHub **Actions → Player → Run workflow**; other hosts: build and upload again. |
| A share link asks people to **log in to Vercel** | You used a deployment address. Use the short address under **Domains** on the setup page. |
| The player build fails with **DRIVE_API_KEY is not set** | Vercel: add it in **Settings → Environment Variables**, then redeploy. GitHub: add the repository variable, then run the Player workflow. |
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
3. Delete the BugSnap folder. Recordings already on Google Drive stay in the **BugSnap** folder on your Drive.
