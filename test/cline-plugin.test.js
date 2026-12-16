'use strict';

// Clippy's Cline plugin (integrations/cline/clippy-alerts.js), driven through
// the hooks Cline's agent runtime calls, against a stand-in Clippy.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { syncClinePlugin } = require('../bin/clippy-hooks');
const { SessionTracker } = require('../src/sessions');

const PLUGIN = path.join(__dirname, '..', 'integrations', 'cline', 'clippy-alerts.js');
const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-cline-'));
const received = [];
let slowNext = 0; // ms to sit on the next request before answering
let server;
let port;
let plugin;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = received.find(pred);
    if (hit) return hit;
    await sleep(20);
  }
  return null;
};
const snapshot = (id) => ({ conversationId: id, agentId: 'a1' });
const call = (id, toolName, input) => ({ type: 'tool-call', toolCallId: id, toolName, input });

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const delay = slowNext;
      slowNext = 0;
      const entry = {
        event: url.pathname.replace('/hook/', ''),
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body: JSON.parse(body || '{}'),
      };
      setTimeout(() => {
        received.push(entry);
        res.writeHead(204).end();
      }, delay);
    });
  });
  port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
  process.env.CLIPPY_PORT = String(port);
  process.env.CLIPPY_RELAY_DIR = relayDir;
  plugin = (await import(pathToFileURL(PLUGIN).href)).default;
  plugin.setup({}, { workspaceInfo: { rootPath: '/work/flight-clock' } });
});

after(() => {
  server.close();
  fs.rmSync(relayDir, { recursive: true, force: true });
});

test('a Cline plugin Cline will accept: hooks capability, only runtime hook stages', () => {
  assert.strictEqual(plugin.name, 'clippy-alerts');
  assert.deepStrictEqual(plugin.manifest.capabilities, ['hooks']);
  const stages = ['beforeRun', 'afterRun', 'beforeModel', 'afterModel', 'beforeTool', 'afterTool', 'onEvent'];
  for (const name of Object.keys(plugin.hooks)) assert.ok(stages.includes(name), name);
});

test('a tool still not started after the wait is Cline asking for approval', async () => {
  received.length = 0;
  const t0 = Date.now();
  const out = plugin.hooks.beforeTool({
    snapshot: snapshot('c1'),
    toolCall: call('t1', 'run_commands', { commands: ['npm test'] }),
    input: { commands: ['npm test'] },
  });
  assert.strictEqual(out, undefined, 'never changes what Cline does');
  assert.ok(Date.now() - t0 < 50, 'returns at once');

  const pre = await waitFor((r) => r.event === 'PreToolUse');
  assert.ok(pre);
  assert.strictEqual(pre.query.source, 'cline');
  assert.strictEqual(pre.headers['x-clippy-hook'], '#clippy');
  assert.strictEqual(pre.headers['x-clippy-term'], 'vscode');
  assert.strictEqual(pre.body.cwd, '/work/flight-clock');
  assert.strictEqual(pre.body.tool_name, 'Bash');
  assert.strictEqual(pre.body.tool_input.command, 'npm test');

  const ask = await waitFor((r) => r.event === 'Notification');
  assert.ok(ask, 'alerted');
  assert.strictEqual(ask.query.kind, 'permission_prompt');
  assert.strictEqual(ask.body.session_id, 'c1');
  assert.match(ask.body.message, /Cline wants to run `npm test`/);

  // You approve in Cline's panel: the tool starts, Clippy stands down.
  plugin.hooks.onEvent({ type: 'tool-started', snapshot: snapshot('c1'), toolCall: call('t1', 'run_commands', {}) });
  assert.ok(await waitFor((r) => r.event === 'UserPromptSubmit' && r.body.session_id === 'c1'));
});

test('an auto-approved tool never alerts, and its finish updates the activity line', async () => {
  received.length = 0;
  const tc = call('t2', 'editor', { path: '/work/flight-clock/src/app.js' });
  plugin.hooks.beforeTool({ snapshot: snapshot('c2'), toolCall: tc, input: tc.input });
  await sleep(30);
  plugin.hooks.onEvent({ type: 'tool-started', snapshot: snapshot('c2'), toolCall: tc });
  plugin.hooks.onEvent({ type: 'tool-finished', snapshot: snapshot('c2'), toolCall: tc });
  const post = await waitFor((r) => r.event === 'PostToolUse');
  assert.strictEqual(post.body.tool_name, 'Edit');
  assert.strictEqual(post.body.tool_input.file_path, '/work/flight-clock/src/app.js');
  await sleep(1700);
  assert.ok(!received.some((r) => r.event === 'Notification'), 'no approval alert');
  assert.ok(!received.some((r) => r.event === 'UserPromptSubmit'), 'nothing to stand down from');
});

test('a run that ends while a tool waits (rejected, cancelled) drops the alert', async () => {
  received.length = 0;
  const tc = call('t3', 'run_commands', { commands: ['rm -rf build'] });
  plugin.hooks.beforeTool({ snapshot: snapshot('c3'), toolCall: tc, input: tc.input });
  plugin.hooks.afterRun({ snapshot: snapshot('c3'), result: { status: 'aborted', outputText: '' } });
  await sleep(1700);
  assert.ok(!received.some((r) => r.event === 'Notification'));
  assert.ok(!received.some((r) => r.event === 'Stop'), 'only a completed run says finished');
});

test('in auto mode a long first tool never makes the next one look like it needs approval', async () => {
  received.length = 0;
  // Cline prepares both tools of the turn, then runs them one after another.
  const a = call('ta', 'run_commands', { commands: ['npm test'] });
  const b = call('tb', 'editor', { path: '/w/app.js' });
  plugin.hooks.beforeTool({ snapshot: snapshot('auto'), toolCall: a, input: a.input });
  plugin.hooks.beforeTool({ snapshot: snapshot('auto'), toolCall: b, input: b.input });
  plugin.hooks.onEvent({ type: 'tool-started', snapshot: snapshot('auto'), toolCall: a });
  await sleep(1800); // npm test still running; b hasn't started
  plugin.hooks.onEvent({ type: 'tool-finished', snapshot: snapshot('auto'), toolCall: a });
  plugin.hooks.onEvent({ type: 'tool-started', snapshot: snapshot('auto'), toolCall: b });
  await sleep(100);
  assert.ok(!received.some((r) => r.event === 'Notification'), 'no approval alert');
});

test('the approval alert goes away when Cline moves on to the next tool', async () => {
  received.length = 0;
  const a = call('ma', 'run_commands', { commands: ['git push'] });
  const b = call('mb', 'run_commands', { commands: ['ls'] });
  plugin.hooks.beforeTool({ snapshot: snapshot('mv'), toolCall: a, input: a.input });
  assert.ok(await waitFor((r) => r.event === 'Notification' && /git push/.test(r.body.message)));
  plugin.hooks.beforeTool({ snapshot: snapshot('mv'), toolCall: b, input: b.input }); // you clicked Approve
  assert.ok(await waitFor((r) => r.event === 'UserPromptSubmit' && r.body.session_id === 'mv'));
  plugin.hooks.onEvent({ type: 'tool-started', snapshot: snapshot('mv'), toolCall: a });
});

test('messages reach Clippy in the order Cline sent them, even when one is slow', async () => {
  received.length = 0;
  const t = call('o1', 'run_commands', { commands: ['make'] });
  slowNext = 300; // the tool's finish is held up on the way
  plugin.hooks.onEvent({ type: 'tool-finished', snapshot: snapshot('ord'), toolCall: t });
  plugin.hooks.afterRun({ snapshot: snapshot('ord'), result: { status: 'completed', outputText: 'Built.' } });
  await waitFor((r) => r.event === 'Stop' && r.body.session_id === 'ord');
  const order = received.filter((r) => r.body.session_id === 'ord').map((r) => r.event);
  assert.deepStrictEqual(order, ['PostToolUse', 'Stop'], '"finished" is never followed by older activity');
});

test('ask_question alerts at once with the question and its options', async () => {
  received.length = 0;
  plugin.hooks.beforeTool({
    snapshot: snapshot('c4'),
    toolCall: call('t4', 'ask_question', {}),
    input: { question: 'Which database?', options: ['Postgres', 'SQLite'] },
  });
  const q = await waitFor((r) => r.event === 'Notification');
  assert.strictEqual(q.query.kind, 'question');
  assert.strictEqual(q.body.message, 'Cline is asking: Which database? (Postgres / SQLite)');
  assert.ok(!received.some((r) => r.event === 'PreToolUse'));
});

test('a completed run is Cline finished, with its last words', async () => {
  received.length = 0;
  plugin.hooks.beforeRun({ snapshot: snapshot('c5') });
  plugin.hooks.afterRun({ snapshot: snapshot('c5'), result: { status: 'completed', outputText: 'All tests pass.' } });
  const stop = await waitFor((r) => r.event === 'Stop');
  assert.strictEqual(stop.body.last_assistant_message, 'All tests pass.');
  assert.ok(received.some((r) => r.event === 'UserPromptSubmit'));
});

test('on a remote machine it goes to its own VS Code window\'s bridge, with the key', async () => {
  received.length = 0;
  fs.writeFileSync(path.join(relayDir, 'key'), 'relay-key-123');
  fs.mkdirSync(path.join(relayDir, 'hosts'), { recursive: true });
  // Cline runs its plugins in worker threads of the extension host, so this
  // process's pid is the one the bridge registered.
  fs.writeFileSync(path.join(relayDir, 'hosts', String(process.pid)), String(port));
  try {
    plugin.hooks.afterRun({ snapshot: snapshot('c6'), result: { status: 'completed', outputText: 'done' } });
    const stop = await waitFor((r) => r.event === 'Stop' && r.body.session_id === 'c6');
    assert.ok(stop);
    assert.strictEqual(stop.headers['x-clippy-relay-key'], 'relay-key-123');
    // Held until Clippy has it, so the bridge keeps messages in order too.
    assert.strictEqual(stop.query.hold, '1');
  } finally {
    fs.rmSync(path.join(relayDir, 'key'));
    fs.rmSync(path.join(relayDir, 'hosts'), { recursive: true });
  }
});

test('Clippy shows a Cline buddy and says what Cline wants', () => {
  const tracker = new SessionTracker();
  const base = { session_id: 'c1', cwd: '/work/flight-clock', agent: 'cline' };
  tracker.handle('PreToolUse', null, { ...base, tool_name: 'Bash', tool_input: { command: 'npm test' } });
  const r = tracker.handle('Notification', 'permission_prompt', {
    ...base,
    message: 'Cline wants to run `npm test` — approve it in VS Code',
  });
  assert.strictEqual(r.urgency, 'urgent');
  assert.strictEqual(r.agentName, 'Cline');
  assert.match(r.message, /^Cline wants to run `npm test` — approve it in VS Code \(“flight-clock”\)$/);
  // Claude's own wording is untouched.
  const c = tracker.handle('Notification', 'permission_prompt', {
    session_id: 'x',
    cwd: '/a/b',
    message: 'Claude needs your permission to use Bash',
  });
  assert.match(c.message, /^Hey! Claude needs your permission/);
});

test('Clippy installs the plugin only where Cline lives, and keeps it current', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clippy-cline-home-'));
  try {
    const clineDir = path.join(home, '.cline');
    assert.strictEqual(syncClinePlugin({ clineDir }), 'absent');
    assert.ok(!fs.existsSync(clineDir));
    fs.mkdirSync(clineDir);
    assert.strictEqual(syncClinePlugin({ clineDir }), 'installed');
    const target = path.join(clineDir, 'plugins', 'clippy-alerts.js');
    assert.ok(fs.readFileSync(target).equals(fs.readFileSync(PLUGIN)));
    assert.strictEqual(syncClinePlugin({ clineDir }), 'current');
    fs.writeFileSync(target, '// old');
    assert.strictEqual(syncClinePlugin({ clineDir }), 'updated');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
