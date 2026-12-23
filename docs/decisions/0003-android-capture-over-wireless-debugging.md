# 3. Android capture through Wireless debugging and the DevTools protocol

## Context

Testers also test on real phones, and a phone recording is only useful with the same network, console and steps as a desktop one. Chrome extensions do not run in Chrome on Android, so the desktop extension cannot be reused there directly.

## Decision

The BugSnap server reaches the phone the way `chrome://inspect` does (commit ef7907f):

- It uses Google's `adb` over Wireless debugging (Android 11+). Pairing is by QR code or 6-digit code. `adb` is found on PATH or downloaded once from Google into `server/data/tools` (`server/src/phone/adb.js`).
- It forwards each browser's `*_devtools_remote` socket and attaches to every tab over the DevTools protocol (`server/src/phone/cdp.js`, `attach()` in `server/src/phone/index.js`).
- It injects a floating BugSnap button into an isolated JavaScript world, so the site cannot see or change it. The extension's own `content.js` and `page-hook.js` are reused for steps, console and network (`server/src/phone/inject.js`).
- Two recording modes. "Record this page" streams JPEG frames with `Page.startScreencast` and joins them with ffmpeg from an ffconcat list, with no time limit. "Record whole screen" uses Android's `screenrecord`, which stops at 3 minutes (`SCREEN_LIMIT_MS`).

## Alternatives considered

- A native Android app, which would need its own capture of web traffic.
- A script added to the website under test. The README states that nothing is added to the website you test.
- A USB cable. The code uses Wi-Fi pairing only.

## Consequences

- No app on the phone; steps and logs match the desktop format.
- Requirements are strict: Android 11+, Developer options, Wireless debugging, same Wi-Fi. Some phones turn Wireless debugging off. iPhones are not supported (README, "Known limits").
- Page mode is as smooth as the screencast frame rate; whole-screen mode is limited to 3 minutes.
- The phone's clock differs from the computer's, so event times are shifted by a measured offset (`addPageEvents`).
- JPEG frames are full-range and Chrome will not play VP9 tagged full-range. Videos are now encoded in normal range, and older ones are repaired on startup (`repairPhoneVideos` in `server/src/index.js`).
