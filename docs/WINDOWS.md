# Clippy on Windows (work in progress)

This fork is adding Windows support alongside the existing Mac app. Mac
behaviour is unchanged.

## What works so far

- The app runs on Windows and sits in the system tray (📎).
- **Hooks.** On Windows, Clippy installs Claude Code's own `http` hooks instead
  of `curl` shell commands, so it does not matter whether Claude Code runs its
  hooks through Git Bash or PowerShell. They post to `127.0.0.1:43117`, the same
  local-only server the Mac app uses. If Clippy isn't running, Claude Code just
  carries on and shows its normal prompt.
- Sessions started from the **VS Code Claude Code extension** report through the
  same hooks as terminal sessions.
- Buddies appear when a session needs you, and permission / plan / question
  cards can be answered from Clippy.
- **Go to VS Code ↗** brings the session's VS Code window to the front — the
  one whose title names the project folder, if you have several open — and the
  buddy can perch on it and follow it around.
- **Stay quiet when I'm already in that window** compares the exact window, so
  being in another project's VS Code window doesn't silence this one.
- **Typing a follow-up** from the buddy works for sessions in Windows Terminal.
  It is switched off for VS Code (the extension's chat box can't be typed into
  from outside, and in VS Code's terminal the keys could land in an open file).
- A Windows **installer** (unsigned for now).

## Remote machines (VS Code Remote Tunnel / Remote-SSH)

When VS Code is connected to another machine (a NAS through a Remote Tunnel,
say), the Claude Code extension runs **on that machine**, so its hooks can't
reach Clippy on your computer. Two small VS Code extensions bridge the gap
over the connection VS Code already has open, from home or anywhere else:

```
Claude Code (remote) ─▶ hook.sh ─▶ Clippy Bridge (remote) on the remote's 127.0.0.1:43118
                                        │  VS Code's own connection (a command call)
Clippy (your computer) ◀── 127.0.0.1:43117 ◀── Clippy Bridge (local)
```

- No port forwarding and nothing reachable from the network: both ends are
  loopback-only, and the hop between them is VS Code calling one extension
  from the other.
- The bridge only exists while a VS Code window is connected to that machine.
  With no window connected the hooks pass instantly and Claude Code behaves as
  if Clippy weren't there.
- A private key on the remote machine (`~/.clippy-relay/key`, readable by you
  only) stops other accounts or containers there from talking to the bridge.

### Set it up

1. **Extensions** (once per computer you use VS Code on). Download the
   `clippy-windows-installer` artifact (it contains `clippy-bridge-ui.vsix` and
   `clippy-bridge-remote.vsix` next to the installer). In VS Code, **while
   connected to the remote machine**: Extensions view → `⋯` menu → **Install
   from VSIX…** → pick `clippy-bridge-ui.vsix`; repeat for
   `clippy-bridge-remote.vsix` (VS Code installs it on the remote machine).
2. **Hooks** (once per remote machine). Clippy tray → **🌐 Use with a remote
   machine…** → **Copy setup command**, then run it in a VS Code terminal on
   the remote machine:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/RoyMan0/clippywindows/main/relay/install.sh | sh
   ```

   It downloads `hook.sh`, `install.sh` and `clippy-hooks.js` from this repo
   into `~/.clippy-relay` (read them first if you like), creates the key, and
   adds Clippy's hooks to that machine's `~/.claude/settings.json`. It also
   puts Clippy's Cline plugin in `~/.cline/plugins/`, so Cline tasks running
   there alert too (see the README's "Cline support").
3. **Reload the VS Code window.**

The local extension also tells Clippy which VS Code window has focus and
which folder it has open, which is how Clippy (on the Mac especially) knows to
stay quiet only over the session's own window.

You can have the same remote machine open in VS Code on several computers
at once: each prompt goes to the computer whose VS Code window the session runs
in.

Check it: Command Palette → **Clippy Bridge: Status**. It should say
*listening* and *installed, Clippy is running*; the **Clippy Bridge** output
channel logs anything that goes wrong.

To remove the hooks from the remote machine:
`sh ~/.clippy-relay/install.sh --uninstall`, then uninstall the two extensions.

Usage: the stats panel's numbers come from Claude Code's own files on the
machine it runs on. For remote sessions the remote extension reads them there
(with Clippy's own usage code, packaged into it) and sends a summary along with
the events: context used, the last reply, and the 5-hour / weekly allowance
Claude Code cached from `/usage` (open `/usage` once if that part is empty).

Limits: With two VS Code windows on the
same remote machine, the first one carries every session's events (they all
go to the same Clippy anyway). The bridge works the same from a Mac (see [MAC.md](MAC.md)).

## Behaviour differences on Windows

- **Text on cards reaches Claude**, without typing into VS Code:
  - *Approval card:* words typed with **Deny** are Claude's reason, as
    before; words typed with **Allow** come back to Claude with the tool's
    result (Claude Code's approve can't carry a message itself).
  - *Question card:* a box under each question adds a note to the option
    you pick, or is your own answer when you pick none.
  - *Finished card:* a reply wakes Claude with it. A background Stop hook
    (Claude Code's `asyncRewake`) waits up to 30 minutes after each turn; it
    ends quietly if you click *looks good* or type in VS Code instead. After
    updating, use the tray's **Hooks are out of date — update them now** on
    this computer, and re-run the setup command on remote machines.
- **Hide the name under the buddy** (his pet name — "Pixel", "Mochi"…): Quick
  settings → uncheck **Show the name under the buddy**. The window shrinks by
  the space it took; cards still say which session is asking.
- **No Windows notification by default.** On the Mac each card also lands in
  Notification Center; on Windows a toast on top of the buddy was the same
  news twice. Turn it back on from the tray: Quick settings → **Also show a
  Windows notification**.
- **Drag the buddy anywhere, on any monitor**, and it stays there for the
  following cards instead of jumping back to the session window's corner.
  It remembers that spot after a restart too (unless that monitor is gone).
  **Go to VS Code ↗** (or Organize buddies) puts it back on automatic.

## Not on Windows yet

- Starting agents from Clippy (needs tmux, which Windows doesn't have).
- Automatic updates.
- Codex hooks (a bare install on Windows sets up Claude Code only).
- A signed installer — until then SmartScreen warns on first run.

## How window-finding works

Windows hooks can't report a terminal or process the way the Mac's do, so the
hooks pass along a few environment variables instead: `CLAUDE_CODE_ENTRYPOINT`
(is this the VS Code extension?), `VSCODE_PID` (which VS Code), `WT_SESSION`
(Windows Terminal) and `TERM_PROGRAM`. Only those listed variables are ever
sent, and only to Clippy on `127.0.0.1`.

Clippy then looks through the open windows with a small PowerShell helper it
starts once (`src/win-windows.js`) and picks the window of the right app whose
title names the project folder. If it can't tell which window is the right one,
it doesn't guess.

## Install

### Option A: the installer

1. In your fork on GitHub, open the **Actions** tab and enable workflows
   (GitHub turns them off on new forks).
2. Open the **Windows installer** workflow → the latest run on
   `main` → **Artifacts** → download `clippy-windows-installer`.
   (Or press **Run workflow** to build one.)
3. Unzip it and run `Clippy-for-Claude-Code-Setup-<version>.exe`. SmartScreen
   will say "Windows protected your PC": click **More info → Run anyway**.

### Option B: from source

You need [Node.js](https://nodejs.org) 18 or newer and Git.

```powershell
git clone https://github.com/RoyMan0/clippywindows
cd clippywindows
npm install
npm start
```

To build the installer yourself on Windows: `npm run package:win` (output in `dist\`).

### Then

Click the 📎 in the system tray (it may be under the `^` overflow arrow) and
choose **Install hooks**. Restart any running Claude Code sessions (reload the
VS Code window for the extension) so they pick the hooks up.

If you installed an earlier build of this branch, the tray menu will say the
hooks are out of date — click it to update them.

To remove the hooks later: `node bin/clippy-hooks.js uninstall` from a source
checkout, or delete the entries containing `#clippy` from
`%USERPROFILE%\.claude\settings.json`.

## Test checklist

Please note what happens at each step:

1. The app starts and a 📎 appears in the tray.
2. **Install hooks** from the tray menu. `%USERPROFILE%\.claude\settings.json`
   now has entries with `"type": "http"` pointing at `127.0.0.1:43117`.
3. In the VS Code extension, ask Claude to run a command that needs permission.
   - Does a buddy appear with an approval card?
   - Does **Allow** on the card let the command run? Does **Deny** stop it?
4. Click **Go to VS Code ↗** on a card while another app is in front. Does the
   right VS Code window come forward? With two VS Code windows open on
   different folders, does it pick the right one?
5. Let Claude finish a turn — does a "your turn" buddy appear? With VS Code in
   front on that project, does Clippy stay quiet instead?
6. Ask Claude something that makes it use a multiple-choice question
   (AskUserQuestion) — can you answer it from the card?
7. Run `claude` in **Windows Terminal** and repeat 3–5; also try typing a
   follow-up to it from the buddy.
8. On a display with scaling above 100%, does a perched buddy sit on the
   window's corner (not offset from it)?

If something fails, run Clippy from source with `npm start` and copy the lines
starting with `clippy:` from that terminal. `node scripts/win-helper-smoke.js`
checks the window helper on its own.
