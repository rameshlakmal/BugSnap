# 5. Replay with a choice of real clicks (debugger) or simple clicks

## Context

Once a bug is fixed, the tester wants to know the fix works. A recording already holds the steps, so it can be replayed as a test (commit c25c456). The hard part is making a click on someone else's website behave like a person's click.

## Decision

The steps and checks are kept as a plain test model shared by the player, the replay window and the export (`extension/lib/replay-model.js`). The replay window (`extension/replay.js`) offers two ways to click, chosen per run:

- **Real clicks** use `chrome.debugger` to send mouse and keyboard input through the DevTools protocol (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`). The page cannot tell them from a person's.
- **Simple clicks** dispatch DOM events from inside the page (`extension/replay-page.js`). There is no debugger and no warning bar.

If Chrome blocks the debugger on a page (for example when another extension has put a frame in it), the run switches to simple clicks and the step says why (`blockedByOtherExtension`, around line 470).

The same model exports a Playwright `.spec.ts` file (`toPlaywright`).

## Alternatives considered

- Simple clicks only. The code notes they cannot open menus that use CSS `:hover`, and some sites ignore them.
- Real clicks only. Chrome then shows "started debugging this browser" on every run, and some pages block it.
- Playwright only. The export exists, but in-extension replay needs no Node or test setup.

## Consequences

- The tester trades realism against the debugger bar each run.
- The `debugger` permission is declared in `extension/manifest.json` for every user, even those who never replay.
- Finding the right element is the weak spot. The recorder saves more about each element (link, position, classes, frame), and steps recorded before 1.12 replay from their CSS path and break more easily (README).
- Replays act on real sites. `riskySteps` warns when a step may pay, delete or send something.
- Results, with a final screenshot, can be posted to the GitHub issue.
