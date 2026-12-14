#!/usr/bin/env node
'use strict';

/**
 * Installs/removes the Claude Code, Codex, and OpenClaw hooks that report
 * session activity to the Clippy app. Edits the user-level JSON hook files for
 * each agent. Safe to re-run; only touches entries tagged with our marker (or,
 * for OpenClaw, handler entries pointing at our clippy-hook module).
 *
 * Usage:
 *   node bin/clippy-hooks.js install   [--port N] [--agent claude|codex|openclaw|both]
 *   node bin/clippy-hooks.js uninstall [--agent claude|codex|openclaw|both]
 *   node bin/clippy-hooks.js status    [--agent claude|codex|openclaw|both]
 *
 * OpenClaw is opted into the default (no --agent) run only when ~/.openclaw
 * already exists — Clippy never creates it for non-OpenClaw users.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MARKER = '#clippy';
const LEGACY_MARKER = '#claude-clippy';
const DEFAULT_PORT = 43117;

// How long an interactive ("decide") hook may wait for the user to answer in
// the Clippy UI. The app resolves every held request well before this; the
// hook `timeout` below gives curl a little headroom on top.
const DECIDE_CURL_MAX_S = 115;
const DECIDE_HOOK_TIMEOUT_S = 120;

// Tools worth surfacing in the live activity line. Read/Grep/Glob/LS/TodoWrite
// are deliberately excluded so they never fire the PreToolUse hook (no curl
// round-trip, no latency on the noisy read-only tools). This string is a
// Claude Code matcher: `A|B` matches either tool, `mcp__.*` matches MCP tools.
const MEANINGFUL_TOOLS =
  'Bash|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|Task|ExitPlanMode|mcp__.*';

// AskUserQuestion gets its own *interactive* PreToolUse hook instead of riding
// the activity matcher: answering it means replying on stdout, which the
// fire-and-forget activity hook throws away. Kept out of MEANINGFUL_TOOLS so
// the two never both fire for the same tool call.
const QUESTION_TOOL = 'AskUserQuestion';

// Which hook events we subscribe to. For Notification hooks, `matcher` doubles
// as the ?kind= query param so the app knows why it fired; for tool hooks
// (Pre/PostToolUse, PermissionRequest) `matcher` is a Claude Code tool-name
// filter only. `mode: 'decide'` marks interactive hooks: their HTTP response
// body is echoed to stdout, which Claude Code parses as the hook's decision
// (approve/deny a permission request, answer a multiple-choice question).
// Everything else is fire-and-forget. There is deliberately no
// SessionStart hook: a session announces itself with its first real activity.
// Clippy draws nothing in the terminal at all: it used to put a small 📎 in
// Claude Code's statusline, and the prompt bar turned out to be the one place
// you do not want a second thing competing for your eye while you type.
const SPECS = [
  { event: 'Notification', matcher: 'permission_prompt' },
  { event: 'Notification', matcher: 'idle_prompt' },
  { event: 'PermissionRequest', mode: 'decide' },
  { event: 'PreToolUse', matcher: QUESTION_TOOL, mode: 'decide' },
  // Stop is deliberately passive: the chat is never held after a turn. The
  // review card shows anyway — feedback goes back as a typed prompt.
  { event: 'Stop' },
  { event: 'PreToolUse', matcher: MEANINGFUL_TOOLS },
  // `reply`: still fire-and-forget, but Clippy's answer is passed through —
  // empty, except right after an approval you added a note to, when it is
  // that note for Claude to read beside the tool's result.
  { event: 'PostToolUse', matcher: MEANINGFUL_TOOLS, mode: 'reply' },
  // Claude Code reports a failed tool on its own event, not PostToolUse.
  { event: 'PostToolUseFailure', matcher: MEANINGFUL_TOOLS, mode: 'reply' },
  { event: 'UserPromptSubmit' },
  { event: 'SessionEnd' },
  // Subagents report on the parent's session id; these two are how the app
  // knows one started and stopped, so it can list it under the session and
  // say "Delegating to Explore" instead of going quiet.
  { event: 'SubagentStart' },
  { event: 'SubagentStop' },
];

// Codex implements the same core lifecycle hook protocol, but currently has
// no Notification or PostToolUseFailure events. Its question tool is named
// request_user_input and, like Claude's AskUserQuestion, needs a dedicated
// interactive hook so Clippy can hold it while the user picks an answer.
// Its PostToolUse event also fires for non-zero shell exits, which the session
// tracker detects from tool_response instead. Edit/Write are documented aliases
// for apply_patch, and Agent is the matcher alias for spawn_agent.
const CODEX_MEANINGFUL_TOOLS =
  'Bash|apply_patch|Edit|Write|update_plan|Agent|image_gen__.*|mcp__.*';
const CODEX_QUESTION_TOOL = 'request_user_input';

const CODEX_SPECS = [
  { event: 'PermissionRequest', mode: 'decide' },
  { event: 'Stop' },
  { event: 'PreToolUse', matcher: CODEX_QUESTION_TOOL, mode: 'decide' },
  { event: 'PreToolUse', matcher: CODEX_MEANINGFUL_TOOLS },
  { event: 'PostToolUse', matcher: CODEX_MEANINGFUL_TOOLS },
  { event: 'UserPromptSubmit' },
  // Codex caps this advisory hook at three seconds.
  { event: 'SessionEnd', timeout: 3 },
];

// Which terminal window a session lives in. The hook shell's parent is the
// `claude` process, so its tty pins the exact tab in Terminal.app/iTerm2, and
// its pid lets the app walk up to the owning .app for every other terminal.
// Sent as headers so the payload Claude Code hands us stays untouched.
const TERM_HEADERS =
  `-H "X-Clippy-Term: \${TERM_PROGRAM:-}" ` +
  // "claude-vscode" when the session is the VS Code extension, which has no
  // terminal: Clippy must not type into it, and replies go another way.
  `-H "X-Clippy-Entrypoint: \${CLAUDE_CODE_ENTRYPOINT:-}" ` +
  `-H "X-Clippy-Pid: $PPID" ` +
  `-H "X-Clippy-Tty: $(ps -o tty= -p $PPID 2>/dev/null | tr -d ' ')" `;

function hookCommand(spec, port, source = 'claude') {
  const url = hookUrl(spec, port, source);
  if (spec.mode === 'decide') {
    // Interactive: stdout (the app's JSON response) is the hook decision.
    // --connect-timeout 1: if the Clippy app isn't running, fail in <1s with
    // no output, which Claude Code treats as "no decision" — zero impact.
    return (
      `curl -s --connect-timeout 1 -m ${DECIDE_CURL_MAX_S} -X POST '${url}' ` +
      `-H 'Content-Type: application/json' ${TERM_HEADERS}--data-binary @- 2>/dev/null || true ${MARKER}`
    );
  }
  if (spec.mode === 'reply') {
    // X-Clippy-Reply asks the server for an empty body unless it has
    // something to say, so nothing reaches Claude Code but a real answer.
    return (
      `curl -s -m 2 -X POST '${url}' -H 'Content-Type: application/json' -H 'X-Clippy-Reply: 1' ${TERM_HEADERS}` +
      `--data-binary @- 2>/dev/null || true ${MARKER}`
    );
  }
  if (spec.mode === 'rewake') {
    // The background reply wait (see REWAKE_SPEC). X-Clippy-Text makes the
    // server answer with the reply as plain text, or nothing at all, so sh
    // needs no JSON parser: words go to stderr with exit 2, which wakes Claude.
    return (
      `r=$(curl -s --connect-timeout 1 -m ${REWAKE_TIMEOUT_S - 10} -X POST '${url}' ` +
      `-H 'Content-Type: application/json' -H 'X-Clippy-Text: 1' ${TERM_HEADERS}--data-binary @- 2>/dev/null); ` +
      `[ -n "$r" ] && { printf '%s\n' "$r" >&2; exit 2; }; exit 0 ${MARKER}`
    );
  }
  // -m 2: never stall Claude Code; `|| true`: never report an error if the
  // Clippy app isn't running. The trailing marker comment lets us find and
  // remove our own entries later.
  return (
    `curl -s -m 2 -X POST '${url}' -H 'Content-Type: application/json' ${TERM_HEADERS}` +
    `--data-binary @- >/dev/null 2>&1 || true ${MARKER}`
  );
}

// On Windows, Claude Code runs a command hook through Git Bash when it is
// installed and PowerShell when it isn't, so one curl line can't be written
// that works for everyone. Claude Code's own `http` hook type POSTs the same
// JSON with no shell at all, and reads the response body exactly the way it
// reads a command hook's stdout, so Windows gets those instead.
const HTTP_MARKER_HEADER = 'X-Clippy-Hook';

// Environment variables the http hooks may copy into headers — the only way a
// shell-less hook can say where its session lives. Anything not listed here is
// never sent, and none of them leaves this machine (the URL is loopback).
//   TERM_PROGRAM            "vscode" inside VS Code's own terminal
//   CLAUDE_CODE_ENTRYPOINT  "claude-vscode" for the VS Code extension
//   VSCODE_PID              the editor whose windows to search
//   WT_SESSION              set inside Windows Terminal
const HTTP_ENV_VARS = ['TERM_PROGRAM', 'CLAUDE_CODE_ENTRYPOINT', 'VSCODE_PID', 'WT_SESSION'];

/** Which kind of hook entry this platform gets: 'http' on Windows, else 'command'. */
function defaultHookStyle(platform = process.platform) {
  return platform === 'win32' ? 'http' : 'command';
}

/** `Stop?source=claude`, `Notification?kind=idle_prompt&source=claude`, … */
function hookPath(spec, source) {
  const kind = spec.event === 'Notification' && spec.matcher ? `?kind=${spec.matcher}` : '';
  const separator = kind ? '&' : '?';
  return `${spec.event}${kind}${separator}source=${source}`;
}

function hookUrl(spec, port, source) {
  return `http://127.0.0.1:${port}/hook/${hookPath(spec, source)}`;
}

// On a remote machine (a NAS behind a VS Code Remote Tunnel), the hooks talk
// to the Clippy relay on that machine instead — see relay/clippy-relay.js.
const RELAY_HOOK = '.clippy-relay/hook.sh';

/** The same hook, routed through the relay; interactive ones are held open. */
function relayCommand(spec, source = 'claude') {
  const hold = spec.mode === 'decide' ? ' hold' : spec.mode === 'rewake' ? ' rewake' : '';
  return `sh "$HOME/${RELAY_HOOK}" '${hookPath(spec, source)}'${hold} ${MARKER}`;
}

/**
 * Replying to a finished turn without a terminal to type into.
 *
 * Where Clippy can't type the reply into the session (the VS Code extension,
 * a remote machine), it waits in the background instead: a second Stop hook
 * with `asyncRewake`, which Claude Code runs after the turn has ended without
 * holding anything up. It stays open until you reply on Clippy's review card —
 * then it exits 2 with your words, which wakes Claude to act on them — or until
 * you sign the turn off, type in the session yourself, or half an hour passes,
 * when it exits 0 and nothing happens. Only installed for the http and relay
 * styles: on the Mac's terminals the reply is typed in, as it always was.
 */
const REWAKE_TIMEOUT_S = 1800;
const REWAKE_SPEC = { event: 'StopWait', hookEvent: 'Stop', mode: 'rewake', timeout: REWAKE_TIMEOUT_S };
const REWAKE_PATH = '/hook/StopWait';

/** The specs a style installs: the shared list, plus the rewake wait. */
function specsFor() {
  return [...SPECS, REWAKE_SPEC];
}

/**
 * The rewake wait for Windows: a command hook (Claude Code only runs command
 * hooks in the background), pinned to PowerShell so it doesn't depend on Git
 * Bash. Plain .NET HttpWebRequest rather than Invoke-WebRequest: no proxy, a
 * half-hour timeout, and nothing to initialise. Anything going wrong — Clippy
 * not running, no answer — ends in exit 0, which changes nothing.
 */
function powershellRewake(port, source = 'claude') {
  const url = `http://127.0.0.1:${port}${REWAKE_PATH}?source=${source}`;
  const ms = (REWAKE_TIMEOUT_S - 10) * 1000;
  return (
    `$b=[Console]::In.ReadToEnd();try{` +
    `$q=[Net.HttpWebRequest]::Create('${url}');$q.Method='POST';$q.Proxy=$null;` +
    `$q.Timeout=${ms};$q.ReadWriteTimeout=${ms};$q.ContentType='application/json';` +
    `$q.Headers.Add('X-Clippy-Hook','${MARKER}');` +
    `$q.Headers.Add('X-Clippy-Entrypoint',[string]$env:CLAUDE_CODE_ENTRYPOINT);` +
    `$d=[Text.Encoding]::UTF8.GetBytes($b);$s=$q.GetRequestStream();$s.Write($d,0,$d.Length);$s.Close();` +
    `$t=(New-Object IO.StreamReader($q.GetResponse().GetResponseStream())).ReadToEnd();` +
    `$j=$t|ConvertFrom-Json;if($j.clippyRewake){[Console]::Error.WriteLine([string]$j.clippyRewake);exit 2}` +
    `}catch{};exit 0 ${MARKER}`
  );
}

function rewakeHook(port, source, style) {
  return style === 'relay'
    ? { type: 'command', command: relayCommand(REWAKE_SPEC, source), asyncRewake: true, timeout: REWAKE_TIMEOUT_S }
    : style === 'command'
    ? { type: 'command', command: hookCommand(REWAKE_SPEC, port, source), asyncRewake: true, timeout: REWAKE_TIMEOUT_S }
    : {
        type: 'command',
        shell: 'powershell',
        command: powershellRewake(port, source),
        asyncRewake: true,
        timeout: REWAKE_TIMEOUT_S,
      };
}

/**
 * The same hook as `hookCommand`, as a Claude Code `http` hook. A refused
 * connection (Clippy not running) is a non-blocking error, so the normal
 * prompt takes over exactly as it does when curl gives up.
 */
function httpHook(spec, port, source = 'claude') {
  return {
    type: 'http',
    url: hookUrl(spec, port, source),
    headers: {
      [HTTP_MARKER_HEADER]: MARKER,
      'X-Clippy-Term': '${TERM_PROGRAM}',
      'X-Clippy-Entrypoint': '${CLAUDE_CODE_ENTRYPOINT}',
      'X-Clippy-Host-Pid': '${VSCODE_PID}',
      'X-Clippy-Wt': '${WT_SESSION}',
    },
    allowedEnvVars: HTTP_ENV_VARS,
  };
}

function isOurs(hook) {
  if (!hook) return false;
  if (hook.type === 'http') {
    const marker = hook.headers && hook.headers[HTTP_MARKER_HEADER];
    return marker === MARKER;
  }
  const command = String(hook.command || '');
  return hook.type === 'command' &&
    (command.includes(MARKER) || command.includes(LEGACY_MARKER));
}

/** Remove all clippy hooks from a settings object (mutates + returns it). */
function uninstallHooks(settings) {
  // A statusline we claimed goes back to being free; one the user wrote
  // themselves is never touched.
  if (isOurs(settings.statusLine)) delete settings.statusLine;
  if (!settings.hooks) return settings;
  for (const event of Object.keys(settings.hooks)) {
    const groups = settings.hooks[event];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (Array.isArray(group.hooks)) {
        group.hooks = group.hooks.filter((h) => !isOurs(h));
      }
    }
    settings.hooks[event] = groups.filter((g) => g.hooks && g.hooks.length > 0);
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

/** Add clippy hooks to a settings object (mutates + returns it). */
function installHooksFor(settings, port, specs, source, style = 'command') {
  uninstallHooks(settings); // idempotent: replace any previous install
  settings.hooks = settings.hooks || {};
  for (const spec of specs) {
    const event = spec.hookEvent || spec.event;
    const groups = (settings.hooks[event] = settings.hooks[event] || []);
    let group = groups.find((g) => (g.matcher || '') === (spec.matcher || ''));
    if (!group) {
      group = spec.matcher ? { matcher: spec.matcher, hooks: [] } : { hooks: [] };
      groups.push(group);
    }
    group.hooks = group.hooks || [];
    const timeout = spec.timeout || (spec.mode === 'decide' ? DECIDE_HOOK_TIMEOUT_S : 5);
    if (spec.mode === 'rewake') {
      group.hooks.push(rewakeHook(port, source, style));
      continue;
    }
    group.hooks.push(
      style === 'http'
        ? { ...httpHook(spec, port, source), timeout }
        : style === 'relay'
        ? { type: 'command', command: relayCommand(spec, source), timeout }
        : { type: 'command', command: hookCommand(spec, port, source), timeout }
    );
  }
  return settings;
}

/** Add Claude Code hooks to ~/.claude/settings.json. */
function installHooks(settings, port = DEFAULT_PORT, { style = defaultHookStyle() } = {}) {
  installHooksFor(settings, port, specsFor(style), 'claude', style);
  // Claude Code renders exactly one statusline, so a user's own stays theirs:
  // we only claim the slot when it's empty (uninstallHooks above already
  // cleared a previous install of ours).
  //
  // What the slot is for now: Claude Code hands its status line the account's
  // live 5-hour and weekly usage (`rate_limits`) after every reply — the only
  // place it does, short of opening /usage. Clippy's status line prints
  // nothing and passes that on, so the stats panel is current. It is the one
  // thing Clippy puts there, and only into an empty slot: a status line the
  // user wrote themselves is never touched. Not on Windows' http style, where
  // a status line has no shell Clippy can rely on.
  const command = statuslineCommand(style, port);
  if (command && (!settings.statusLine || isOurs(settings.statusLine))) {
    settings.statusLine = { type: 'command', command };
  } else if (!command && isOurs(settings.statusLine)) {
    delete settings.statusLine;
  }
  return settings;
}

/** The silent status line that feeds Clippy live usage, or '' where there is none. */
function statuslineCommand(style, port = DEFAULT_PORT) {
  if (style === 'relay') {
    return `sh "$HOME/${RELAY_HOOK}" 'ClippyStatus?source=claude' >/dev/null 2>&1; true ${MARKER}`;
  }
  if (style === 'command') {
    return (
      `curl -s -m 1 -X POST 'http://127.0.0.1:${port}/hook/ClippyStatus?source=claude' ` +
      `-H 'Content-Type: application/json' -H 'X-Clippy-Reply: 1' --data-binary @- >/dev/null 2>&1; true ${MARKER}`
    );
  }
  return '';
}

/** Add Codex hooks to ~/.codex/hooks.json. */
function installCodexHooks(settings, port = DEFAULT_PORT) {
  return installHooksFor(settings, port, CODEX_SPECS, 'codex');
}

/** Every hook entry of ours in a settings object: {event, matcher, command}. */
function collectOurs(settings) {
  const found = [];
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    for (const group of groups || []) {
      for (const hook of group.hooks || []) {
        if (isOurs(hook)) {
          found.push({
            event,
            matcher: group.matcher || '',
            style:
              hook.type === 'http'
                ? 'http'
                : String(hook.command).includes('StopWait')
                ? 'rewake'
                : String(hook.command).includes(RELAY_HOOK)
                ? 'relay'
                : 'command',
            command: String(hook.type === 'http' ? hook.url : hook.command),
            headers: hook.type === 'http' ? Object.keys(hook.headers || {}) : [],
          });
        }
      }
    }
  }
  return found;
}

function listInstalled(settings) {
  return collectOurs(settings).map(({ event, matcher }) => ({ event, matcher }));
}

/**
 * Compare what's installed against what this build expects. The app calls this
 * on startup: hooks live in ~/.claude/settings.json and are only rewritten by
 * an explicit `hooks:install`, so upgrading Clippy otherwise leaves new events
 * (a newly answerable question, tool failures) silently unsubscribed.
 *
 * @returns {{installed: boolean, missing: string[], stale: boolean, wrongPort: boolean, noTerminalInfo: boolean}}
 */
function checkDriftFor(settings, port, specs, style = 'command') {
  const installed = collectOurs(settings);
  if (installed.length === 0) {
    return { installed: false, missing: [], stale: false, wrongPort: false, noTerminalInfo: false };
  }

  const missing = specs
    .filter((spec) =>
      spec.mode === 'rewake'
        ? !installed.find((h) => h.style === 'rewake')
        : !installed.find((h) => h.style !== 'rewake' && h.event === spec.event && h.matcher === (spec.matcher || ''))
    )
    .map((spec) => (spec.mode === 'rewake' ? 'Stop (reply from Clippy)' : `${spec.event}${spec.matcher ? ` (${spec.matcher})` : ''}`));
  const wantsRewake = specs.some((spec) => spec.mode === 'rewake');
  const regular = installed.filter((h) => h.style !== 'rewake');

  return {
    installed: true,
    missing,
    // Hooks this build no longer subscribes to (SessionStart, say) keep firing
    // from an old install until a re-install clears them.
    // So do hooks of the wrong kind for this machine: curl lines carried over
    // to Windows, say, where the shell that would run them may not exist.
    stale:
      (!wantsRewake && installed.some((h) => h.style === 'rewake')) ||
      regular.some(
        (h) =>
          h.style !== style ||
          !specs.find((spec) => spec.event === h.event && (spec.matcher || '') === h.matcher)
      ),
    // Relay hooks dial the relay, not Clippy, so they have no port to be wrong about.
    wrongPort: installed.some(
      (h) => h.style !== 'relay' && !(h.style === 'rewake' && h.command.includes(RELAY_HOOK)) && !h.command.includes(`127.0.0.1:${port}/`)
    ),
    // Older installs don't report which terminal they ran in, so "open the
    // session's window" has nothing to aim at.
    // An http hook has no tty to report; what it can carry is the editor's
    // environment, and the first Windows build didn't send that yet.
    noTerminalInfo: regular.some((h) =>
      h.style === 'command'
        ? !h.command.includes('X-Clippy-Tty') ||
          !h.command.includes('X-Clippy-Entrypoint') ||
          (specs.some((spec) => spec.mode === 'reply' && spec.event === h.event && (spec.matcher || '') === h.matcher) &&
            !h.command.includes('X-Clippy-Reply'))
        : h.style === 'http'
        ? !h.headers.includes('X-Clippy-Entrypoint')
        : false
    ),
  };
}

function checkDrift(settings, port = DEFAULT_PORT, { style = defaultHookStyle() } = {}) {
  const drift = checkDriftFor(settings, port, specsFor(style), style);
  if (!drift.installed) return drift;
  // No statusline at all means an install older than this build; one the user
  // wrote themselves is respected, so it never counts as drift.
  const want = statuslineCommand(style, port);
  if (!settings.statusLine) {
    // An empty slot we would fill: the live-usage status line is missing.
    if (want) drift.missing.push('statusLine (live usage)');
  } else if (isOurs(settings.statusLine)) {
    const command = String(settings.statusLine.command);
    if (!command.includes('ClippyStatus')) drift.stale = true; // an older one of ours
    else if (style !== 'relay' && !command.includes(`127.0.0.1:${port}/`)) drift.wrongPort = true;
    if (!want) drift.stale = true;
  }
  return drift;
}

function checkCodexDrift(settings, port = DEFAULT_PORT) {
  return checkDriftFor(settings, port, CODEX_SPECS);
}

/* ---------------- OpenClaw ---------------- */

// OpenClaw (openclaw.ai) doesn't run shell hooks; it loads ES-module handlers
// declared in ~/.openclaw/openclaw.json under hooks.internal.handlers, one
// entry per event *family*. Our single handler translates message/command
// events into the same local POSTs the curl hooks send (watch-mode only).
const OPENCLAW_EVENTS = ['message', 'command'];

// How we recognize our own handler entries: the module path carries the
// handler's filename. Matching on the name (not an exact path) also catches
// entries left by an install in another location.
const OPENCLAW_HANDLER_NAME = 'clippy-hook';

const isOurOpenclawHandler = (handler) =>
  Boolean(handler) && String(handler.module || '').includes(OPENCLAW_HANDLER_NAME);

/**
 * Ensure hooks.internal is enabled and carries exactly our two handler entries
 * (mutates + returns the parsed openclaw.json object). Idempotent, and never
 * touches handlers that aren't ours.
 */
function installOpenclawHooks(config, { port = DEFAULT_PORT, handlerPath } = {}) {
  if (!handlerPath) throw new Error('installOpenclawHooks needs a handlerPath');
  void port; // the handler reads CLIPPY_PORT from its environment
  uninstallOpenclawHooks(config); // idempotent: replace any previous install
  config.hooks = config.hooks || {};
  const internal = (config.hooks.internal = config.hooks.internal || {});
  internal.enabled = true;
  internal.handlers = internal.handlers || [];
  for (const event of OPENCLAW_EVENTS) {
    internal.handlers.push({ event, module: handlerPath });
  }
  return config;
}

/** Remove only our handler entries (mutates + returns the config). */
function uninstallOpenclawHooks(config) {
  const internal = config.hooks && config.hooks.internal;
  if (!internal || !Array.isArray(internal.handlers)) return config;
  // Other handlers may rely on hooks.internal.enabled — leave it alone.
  internal.handlers = internal.handlers.filter((h) => !isOurOpenclawHandler(h));
  return config;
}

function listOpenclawInstalled(config) {
  const handlers = config.hooks?.internal?.handlers || [];
  return handlers
    .filter(isOurOpenclawHandler)
    .map((h) => ({ event: h.event || '', matcher: '' }));
}

function checkOpenclawDrift(config) {
  const events = new Set(listOpenclawInstalled(config).map((h) => h.event));
  if (events.size === 0) {
    return { installed: false, missing: [], stale: false, wrongPort: false, noTerminalInfo: false };
  }
  return {
    installed: true,
    missing: OPENCLAW_EVENTS.filter((event) => !events.has(event)),
    stale: false,
    // The handler dials the port from its env and never knows the terminal.
    wrongPort: false,
    noTerminalInfo: false,
  };
}

/**
 * The same read-modify-write as `clippy-hooks.js install`, callable in-process —
 * this is the app's one-click path, so a fresh DMG install never needs a
 * terminal. Returns one row per agent; a failure (say, hand-edited JSON that no
 * longer parses) is reported rather than thrown, so one broken config doesn't
 * stop the other agent's install — and the broken file is left untouched.
 */
function installToFiles({ port = DEFAULT_PORT, agents = ['claude', 'codex'], pathFor } = {}) {
  const resolvePath = pathFor || settingsPathFor;
  return agents.map((agent) => {
    const settingsPath = resolvePath(agent);
    try {
      const settings = readSettings(settingsPath);
      targetFor(agent, settingsPath).install(settings, port);
      writeSettings(settingsPath, settings);
      return { agent, settingsPath, ok: true };
    } catch (err) {
      return { agent, settingsPath, ok: false, error: err.message };
    }
  });
}

/* ---------------- CLI ---------------- */

function parseArgs(argv) {
  const args = { cmd: argv[0], port: DEFAULT_PORT, settings: null, agent: null, style: null };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--port') args.port = Number(argv[++i]);
    else if (argv[i] === '--settings') args.settings = argv[++i];
    else if (argv[i] === '--agent') args.agent = argv[++i];
    else if (argv[i] === '--style') args.style = argv[++i];
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
    throw new Error(`invalid --port`);
  }
  if (args.agent && !['claude', 'codex', 'openclaw', 'both'].includes(args.agent)) {
    throw new Error(`invalid --agent`);
  }
  if (args.style && !['command', 'http', 'relay'].includes(args.style)) {
    throw new Error(`invalid --style`);
  }
  return args;
}

/** The user-level config file Clippy's hooks live in, per agent. */
function settingsPathFor(agent) {
  if (agent === 'codex') return path.join(os.homedir(), '.codex', 'hooks.json');
  if (agent === 'openclaw') return path.join(os.homedir(), '.openclaw', 'openclaw.json');
  return path.join(os.homedir(), '.claude', 'settings.json');
}

/**
 * Which agents a bare `install`/`uninstall`/`status` should touch. Claude and
 * Codex always; OpenClaw only when ~/.openclaw already exists, so we never
 * create OpenClaw config for people who don't run it (`--agent openclaw`
 * explicitly still works either way).
 */
function defaultAgents(platform = process.platform) {
  // Codex on Windows is untested, so a bare install there leaves it alone
  // (`--agent codex` still works for anyone who wants to try).
  const agents = platform === 'win32' ? ['claude'] : ['claude', 'codex'];
  if (fs.existsSync(path.join(os.homedir(), '.openclaw'))) agents.push('openclaw');
  return agents;
}

function readSettings(settingsPath) {
  if (!fs.existsSync(settingsPath)) return {};
  const raw = fs.readFileSync(settingsPath, 'utf8');
  let parsed;
  try {
    parsed = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    throw new Error(`${settingsPath} is not valid JSON; fix it first (${err.message})`);
  }
  // An array or a bare string is valid JSON and would sail through — and then
  // lose everything it held the moment we hang hooks off it and stringify it
  // back. Refuse it the same way we refuse a file that doesn't parse at all.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${settingsPath} is not valid JSON settings (expected an object); fix it first`);
  }
  return parsed;
}

/**
 * Replace the settings file in one step.
 *
 * This edits the user's real ~/.claude/settings.json, and a plain writeFileSync
 * truncates it before it writes a byte: a crash, a full disk or two installs
 * racing each other left them with no Claude Code config at all. Writing a
 * sibling temp file and renaming over the target makes the swap atomic — a
 * reader sees either the old file or the new one, never half of one.
 *
 * The rename lands on the resolved path, so a settings.json symlinked into a
 * dotfiles repo still points there afterwards, and the existing file's mode is
 * carried over (a new one is 0600: these commands are the user's own business).
 */
function writeSettings(settingsPath, settings) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  let target = settingsPath;
  let mode = 0o600;
  try {
    target = fs.realpathSync(settingsPath);
    mode = fs.statSync(target).mode & 0o777;
  } catch {
    // no file there yet — write a fresh one at the path we were given
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', { mode });
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function openclawTarget(settingsPath) {
  // The live handler is a copy inside the OpenClaw home, so deleting or moving
  // the Clippy repo never breaks a running gateway. Absolute path: OpenClaw
  // resolves handler modules from its own cwd, not from its config file.
  const handlerPath = path.join(path.dirname(path.resolve(settingsPath)), 'hooks', 'clippy-hook.mjs');
  const handlerSource = path.join(__dirname, '..', 'integrations', 'openclaw', 'clippy-hook.mjs');
  return {
    agent: 'openclaw',
    settingsPath,
    install: (settings, port) => {
      fs.mkdirSync(path.dirname(handlerPath), { recursive: true });
      fs.copyFileSync(handlerSource, handlerPath);
      return installOpenclawHooks(settings, { port, handlerPath });
    },
    uninstall: (settings) => {
      try {
        fs.rmSync(handlerPath, { force: true });
      } catch {}
      return uninstallOpenclawHooks(settings);
    },
    list: listOpenclawInstalled,
    drift: checkOpenclawDrift,
  };
}

function targetFor(agent, settingsPath, style = null) {
  if (agent === 'openclaw') return openclawTarget(settingsPath);
  const opts = style ? { style } : {};
  return {
    agent,
    settingsPath,
    install: agent === 'codex' ? installCodexHooks : (settings, port) => installHooks(settings, port, opts),
    uninstall: uninstallHooks,
    list: listInstalled,
    drift: agent === 'codex' ? checkCodexDrift : (settings, port) => checkDrift(settings, port, opts),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  // --settings remains a single-file escape hatch for tests and custom agent
  // homes. With normal paths, one command manages every supported agent.
  const selected =
    args.agent && args.agent !== 'both'
      ? [args.agent]
      : args.settings
      ? ['claude']
      : defaultAgents();
  const targets = selected.map((agent) =>
    targetFor(agent, args.settings || settingsPathFor(agent), args.style)
  );

  if (!['install', 'uninstall', 'status'].includes(args.cmd)) {
    console.log('usage: clippy-hooks.js <install|uninstall|status> [--port N] [--agent claude|codex|openclaw|both] [--settings PATH] [--style command|http|relay]');
    process.exit(args.cmd ? 1 : 0);
  }

  for (const target of targets) {
    let settings;
    try {
      settings = readSettings(target.settingsPath);
    } catch (err) {
      console.error(`error: ${err.message}`);
      process.exitCode = 1;
      continue;
    }

    if (args.cmd === 'install') {
      target.install(settings, args.port);
      writeSettings(target.settingsPath, settings);
      console.log(`Installed Clippy ${target.agent} hooks into ${target.settingsPath}`);
      continue;
    }
    if (args.cmd === 'uninstall') {
      target.uninstall(settings);
      writeSettings(target.settingsPath, settings);
      console.log(`Removed Clippy hooks from ${target.settingsPath}`);
      continue;
    }

    const found = target.list(settings);
    if (found.length === 0) {
      console.log(`No Clippy ${target.agent} hooks in ${target.settingsPath}.`);
      continue;
    }
    console.log(`Clippy ${target.agent} hooks in ${target.settingsPath}:`);
    for (const f of found) console.log(`  - ${f.event}${f.matcher ? ` (${f.matcher})` : ''}`);
    const drift = target.drift(settings, args.port);
    if (drift.missing.length || drift.stale || drift.wrongPort || drift.noTerminalInfo) {
      console.log('⚠ These hooks are out of date — re-run `npm run hooks:install`:');
      for (const m of drift.missing) console.log(`  - missing: ${m}`);
      if (drift.stale) console.log('  - leftovers from an older build (they go away on re-install)');
      if (drift.wrongPort) console.log(`  - some hooks don't point at port ${args.port}`);
      if (drift.noTerminalInfo) console.log("  - they don't report the session's terminal window");
    }
  }

  if (args.cmd === 'install' && args.style === 'relay') {
    console.log('Hooks report to the Clippy relay on this machine (started on demand).');
  } else if (args.cmd === 'install') {
    console.log(`Hooks report to http://127.0.0.1:${args.port} — start the app with: npm start`);
    console.log('Restart running agent sessions; in Codex, open /hooks and trust the new hooks.');
    if (targets.some((t) => t.agent === 'openclaw')) {
      console.log('Restart the OpenClaw gateway so it loads the new handler.');
      if (args.port !== DEFAULT_PORT) {
        console.log(`OpenClaw handler dials port ${DEFAULT_PORT} unless CLIPPY_PORT=${args.port} is set in the gateway's environment.`);
      }
    }
  }
}

/**
 * Cline (4.x) has no hook config to edit: it loads every plugin module in
 * ~/.cline/plugins (or $CLINE_DIR/plugins). Clippy's is a single file, copied
 * there — and kept current — only when Cline's folder already exists, so
 * nothing is created for people who don't use Cline.
 * @returns {'installed'|'updated'|'current'|'absent'}
 */
function syncClinePlugin({ clineDir = process.env.CLINE_DIR || path.join(os.homedir(), '.cline') } = {}) {
  if (!fs.existsSync(clineDir)) return 'absent';
  const source = path.join(__dirname, '..', 'integrations', 'cline', 'clippy-alerts.js');
  const target = path.join(clineDir, 'plugins', 'clippy-alerts.js');
  const want = fs.readFileSync(source);
  let have = null;
  try {
    have = fs.readFileSync(target);
  } catch {}
  if (have && have.equals(want)) return 'current';
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, want);
  return have ? 'updated' : 'installed';
}

if (require.main === module) main();

module.exports = {
  syncClinePlugin,
  installHooks,
  installCodexHooks,
  installOpenclawHooks,
  installToFiles,
  settingsPathFor,
  readSettings,
  writeSettings,
  uninstallHooks,
  uninstallOpenclawHooks,
  listInstalled,
  listOpenclawInstalled,
  checkDrift,
  checkCodexDrift,
  checkOpenclawDrift,
  defaultAgents,
  defaultHookStyle,
  hookCommand,
  httpHook,
  relayCommand,
  statuslineCommand,
  powershellRewake,
  specsFor,
  REWAKE_SPEC,
  HTTP_MARKER_HEADER,
  SPECS,
  CODEX_SPECS,
  OPENCLAW_EVENTS,
  MARKER,
  MEANINGFUL_TOOLS,
  CODEX_MEANINGFUL_TOOLS,
  CODEX_QUESTION_TOOL,
  QUESTION_TOOL,
  DEFAULT_PORT,
};
