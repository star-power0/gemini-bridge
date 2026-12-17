import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import http from 'node:http';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runInNewContext, Script } from 'node:vm';
import { DEFAULT_CONFIG, safeResolve, resolveRevealTarget, unifiedFileDiff, HttpError } from '../lib/config.mjs';
import { OAuthManager } from '../lib/oauth.mjs';
import { buildToolRegistry, handleMcpMessage } from '../lib/mcp.mjs';
import {
  DEFAULT_MODEL, buildCodexArgs, getCodexModelOptions, getTasksForUi, subscribeAgentEvents,
  loadUiDefaults, updateUiDefaults, checkWorkspace, getDefaultWorkspace, listWorkspaceChildren,
  loadPersistedTasks, recordToolEvent,
} from '../lib/agents.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('safeResolve enforces allowedRoots and sensitive file deny rules', () => {
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [REPO_ROOT] };
  const ok = safeResolve(path.join(REPO_ROOT, 'package.json'), cfg);
  assert.equal(ok.real, fs.realpathSync.native(path.join(REPO_ROOT, 'package.json')));

  assert.throws(() => safeResolve(path.dirname(REPO_ROOT), cfg), HttpError);
  assert.throws(() => safeResolve(path.join(REPO_ROOT, '.env'), cfg), HttpError);
  assert.throws(() => safeResolve(path.join(REPO_ROOT, 'config.json'), cfg), HttpError);
  assert.throws(() => safeResolve(path.join(REPO_ROOT, '.gemini-bridge', 'auth-state.json'), cfg), HttpError);
});

test('resolveRevealTarget normalizes Windows line links, workspace relatives, and rejects outside allowedRoots', () => {
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [REPO_ROOT] };
  const lineLink = '/' + path.join(REPO_ROOT, 'lib', 'agents.mjs').replace(/\\/g, '/') + ':358';
  const r1 = resolveRevealTarget(lineLink, null, cfg);
  assert.equal(r1.target, fs.realpathSync.native(path.join(REPO_ROOT, 'lib', 'agents.mjs')));
  assert.equal(r1.exactExists, true);
  assert.equal(r1.isDirectory, false);

  const r2 = resolveRevealTarget('package.json:10:2', REPO_ROOT, cfg);
  assert.equal(r2.target, fs.realpathSync.native(path.join(REPO_ROOT, 'package.json')));
  assert.equal(r2.exactExists, true);

  const r3 = resolveRevealTarget('does-not-exist-123.txt', REPO_ROOT, cfg);
  assert.equal(r3.target, fs.realpathSync.native(REPO_ROOT));
  assert.equal(r3.exactExists, false);
  assert.equal(r3.isDirectory, true);

  assert.throws(() => resolveRevealTarget(path.dirname(REPO_ROOT), null, cfg), HttpError);
});

test('fs tools support write, backup, edit, search, glob, and soft-delete', async () => {
  const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const tmpDir = path.join(os.tmpdir(), `gemini-bridge-test-${stamp}`);
  const tmpState = path.join(os.tmpdir(), `gemini-bridge-state-${stamp}`);
  await fsp.mkdir(tmpDir, { recursive: true });
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: tmpState };
  const reg = buildToolRegistry();
  const call = (name, args) => reg.byName.get(name).handler(args, cfg);

  const fileA = path.join(tmpDir, 'hello.txt');

  try {
    const w1 = await call('fs_write', { path: fileA, content: 'line1\nline2\n' });
    assert.equal(w1.ok, true);
    assert.equal(w1.existed, false);

    const e1 = await call('fs_edit', { path: fileA, old_string: 'line2', new_string: 'line2-edited' });
    assert.equal(e1.ok, true);
    assert.ok(e1.backup && fs.existsSync(e1.backup));

    const r1 = await call('fs_read', { path: fileA, start_line: 1, limit: 10 });
    assert.match(r1.content, /2: line2-edited/);

    const s1 = await call('fs_search', { path: tmpDir, query: 'line2-edited' });
    assert.equal(s1.count, 1);

    const g1 = await call('fs_glob', { path: tmpDir, pattern: '*.txt' });
    assert.deepEqual(g1.matches, ['hello.txt']);

    const d1 = await call('fs_delete', { path: fileA });
    assert.equal(d1.ok, true);
    assert.equal(fs.existsSync(fileA), false);
    assert.equal(fs.existsSync(d1.trash), true);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
    await fsp.rm(tmpState, { recursive: true, force: true });
  }
});

test('MCP registry initializes, lists tools, and reports codex adapter', async () => {
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [REPO_ROOT] };
  const reg = buildToolRegistry();

  const init = await handleMcpMessage({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  }, reg, cfg, { baseUrl: 'https://bridge.example.com' });
  assert.equal(init.status, 200);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(init.body.result.serverInfo.name, 'gemini-bridge');
  assert.equal(init.body.result.serverInfo.version, pkg.version);
  assert.equal(init.body.result.serverInfo.websiteUrl, 'https://bridge.example.com');
  assert.ok(Array.isArray(init.body.result.serverInfo.icons) && init.body.result.serverInfo.icons.length >= 2);
  assert.equal(init.body.result.serverInfo.icons[0].src, 'https://bridge.example.com/icon-128.png');
  assert.ok(init.body.result.serverInfo.icons.some((ic) => ic.src.startsWith('data:image/png;base64,')));
  assert.match(init.body.result.instructions, /agent_run/);
  assert.match(init.body.result.instructions, /3\) Resume, never restart/);
  assert.match(init.body.result.instructions, /45s/);

  const list = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, reg, cfg);
  const names = list.body.result.tools.map((t) => t.name);
  for (const expected of ['fs_read', 'fs_write', 'fs_edit', 'shell_run', 'git_status', 'agent_list', 'agent_run', 'agent_status', 'agent_resume']) {
    assert.ok(names.includes(expected), `missing tool: ${expected}`);
  }
  const resumeTool = list.body.result.tools.find((t) => t.name === 'agent_resume');
  assert.match(resumeTool.description, /Always prefer this over agent_run while a task is still in progress\.$/);
  const statusTool = list.body.result.tools.find((t) => t.name === 'agent_status');
  assert.match(statusTool.description, /default 45000, max 45000/);

  const agentsRes = await handleMcpMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'agent_list', arguments: {} },
  }, reg, cfg);
  const parsed = JSON.parse(agentsRes.body.result.content[0].text);
  const codex = parsed.agents.find((a) => a.name === 'codex');
  assert.ok(codex, 'codex adapter must be listed');
  assert.deepEqual(parsed.allowedRoots, [REPO_ROOT]);
  assert.equal(typeof codex.available, 'boolean');
  assert.ok(Array.isArray(codex.supportedReasoningEfforts));
  assert.ok(codex.supportedReasoningEfforts.includes('high'));

  const runArgs = buildCodexArgs({
    workspace: REPO_ROOT,
    sandbox: 'read-only',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'xhigh',
    lastMsgFile: 'last.txt',
  });
  assert.ok(runArgs.includes('-m') && runArgs.includes('gpt-6.2-sol'));
  assert.ok(runArgs.includes('model_reasoning_effort="xhigh"'));
});

test('public/index.html and chrome-extension manifest exist and are valid', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /EventSource\('\/api\/stream'\)/);
  assert.match(html, /href="\/icon-128\.png"/);
  for (const [, script] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) {
    assert.doesNotThrow(() => new Script(script));
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'chrome-extension', 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.equal(manifest.side_panel.default_path, 'panel.html');
  assert.ok(Array.isArray(manifest.content_scripts) && manifest.content_scripts[0].js.includes('gemini-icon.js'));
  assert.ok(Array.isArray(manifest.web_accessible_resources) && manifest.web_accessible_resources[0].resources.includes('icons/icon48.png'));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'chrome-extension', 'gemini-icon.js')));
});

test('the sidebar orders mixed sessions by activity and updates from live events', async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  const names = [
    'taskOrigin', 'taskEngine', 'timestampMs', 'turnActivityTime', 'getThreads', 'formatRelativeTime',
    'renderSwitcher', 'taskFromEvent', 'mergeTaskUpdate', 'upsertTask', 'acceptTaskEvent',
    'isTaskEventCurrent', 'timelineItemKey', 'applyTaskItemEvent', 'parseSseEvent', 'connectStream',
  ];
  const functions = names.map((name) => {
    const match = html.match(new RegExp('^    function ' + name + '\\([\\s\\S]*?^    }', 'm'));
    assert.ok(match, name);
    return match[0];
  });
  const now = Date.parse('2026-01-01T12:00:00Z');
  const minutesAgo = (minutes) => now - minutes * 60_000;
  const codex = { task_id: 'codex-1', session_id: 'codex', agent: 'codex', started_at: minutesAgo(90) };
  const state = {
    tasks: [
      { ...codex, task_id: 'codex-2', started_at: minutesAgo(45), finished_at: minutesAgo(30) },
      { task_id: 'direct', agent: 'gemini-direct', started_at: minutesAgo(120),
        updated_at: minutesAgo(70), timeline: [{ ts: minutesAgo(15) }, { ts: 'invalid' }] },
      codex,
    ],
    switcherQuery: '',
    taskEventTs: new Map(),
    taskEventToken: new Map(),
    eventTokenSeq: 0,
  };
  const listeners = new Map();
  const switcherList = {};
  const { getThreads, render } = runInNewContext('let es = null;\n' + functions.join('\n') + '\n'
    + 'function render() { renderSwitcher(getThreads()); } connectStream(); ({ getThreads, render });', {
    state, switcherList, switcherDot: {}, switcherTitle: {}, switcherCount: {},
    Date: class extends Date { static now() { return now; } },
    EventSource: class { addEventListener(type, fn) { listeners.set(type, fn); } },
    fetch: async () => ({ ok: true, json: async () => ({ task: { ...codex, updated_at: minutesAgo(10) } }) }),
    normalizeTaskRecord: (task) => task,
    detectToolEvent: () => null,
    cleanThreadTitle: (value) => value || '',
    splitFilePath: () => ({}),
    shortWorkspaceName: () => '',
    esc: String,
  });
  const order = () => Array.from(getThreads(), (thread) => thread.key);
  const dispatch = (type, event) => listeners.get(type)({ data: JSON.stringify(event) });
  assert.deepEqual(order(), ['direct', 'codex']);
  assert.deepEqual(Array.from(getThreads()[1].turns, (turn) => turn.task_id), ['codex-1', 'codex-2']);
  render();
  assert.match(switcherList.innerHTML, /data-select-thread="direct"[\s\S]*15分钟前[\s\S]*data-select-thread="codex"/);

  dispatch('task.item', {
    task: { ...codex, updated_at: minutesAgo(7) },
    ts: new Date(minutesAgo(8)).toISOString(),
    item: { kind: 'message', ts: new Date(minutesAgo(5)).toISOString() },
  });
  assert.equal(codex.updated_at, minutesAgo(5));
  assert.deepEqual(order(), ['codex', 'direct']);
  assert.match(switcherList.innerHTML, /data-select-thread="codex"[\s\S]*5分钟前[\s\S]*data-select-thread="direct"/);

  dispatch('task.updated', { task: { ...codex, updated_at: minutesAgo(2) }, ts: minutesAgo(3) });
  assert.match(switcherList.innerHTML, /data-select-thread="codex"[\s\S]*2分钟前/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(codex.updated_at, minutesAgo(2));

  dispatch('task.created', {
    task: { task_id: 'new-direct', agent: 'gemini-direct', started_at: minutesAgo(60) },
    item: { kind: 'file_change' },
  });
  assert.deepEqual(order(), ['new-direct', 'codex', 'direct']);
  assert.equal(state.tasks[0].updated_at, now);
  assert.equal(state.tasks[0].timeline[0].kind, 'file_change');
});

for (const sessionId of [undefined, 'test-session']) {
  for (const { sandbox, defaultSandbox, effectiveSandbox } of [
    { effectiveSandbox: 'workspace-write' },
    { defaultSandbox: 'workspace-write', effectiveSandbox: 'workspace-write' },
    { defaultSandbox: 'read-only', effectiveSandbox: 'read-only' },
    { defaultSandbox: 'danger-full-access', effectiveSandbox: 'danger-full-access' },
    { sandbox: 'workspace-write', defaultSandbox: 'danger-full-access', effectiveSandbox: 'workspace-write' },
    { sandbox: 'read-only', defaultSandbox: 'danger-full-access', effectiveSandbox: 'read-only' },
    { sandbox: 'danger-full-access', defaultSandbox: 'read-only', effectiveSandbox: 'danger-full-access' },
  ]) {
    test(`buildCodexArgs ${sessionId ? 'resume' : 'exec'} sandbox=${sandbox} default=${defaultSandbox}`, () => {
      const args = buildCodexArgs({
        workspace: 'workspace', sandbox, defaultSandbox, sessionId,
        model: 'test-model', reasoningEffort: 'xhigh', lastMsgFile: 'last.txt',
      });
      const sandboxArgs = effectiveSandbox === 'danger-full-access'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : (sessionId ? [] : ['-s', effectiveSandbox]);
      assert.deepEqual(args, sessionId ? [
        'exec', 'resume', '--json', '--skip-git-repo-check', '-o', 'last.txt',
        ...sandboxArgs, '-m', 'test-model', '-c', 'model_reasoning_effort="xhigh"', sessionId, '-',
      ] : [
        'exec', '--json', ...sandboxArgs, '-C', 'workspace', '--skip-git-repo-check', '-o', 'last.txt',
        '-m', 'test-model', '-c', 'model_reasoning_effort="xhigh"', '-',
      ]);
    });
  }
}

test('agent_resume passes explicit, inherited, and default sandbox policies to Codex', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-agent-'));
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state'),
    agents: { codex: { executable: process.execPath, defaultSandbox: 'danger-full-access' } },
  };
  const calls = [];
  const spawnMock = t.mock.method(childProcess, 'spawn', (_exe, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: 'sandbox-session' }) + '\n');
      child.emit('exit', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const reg = buildToolRegistry();
    const resume = reg.byName.get('agent_resume');
    assert.deepEqual(resume.inputSchema.properties.sandbox.enum, ['workspace-write', 'read-only', 'danger-full-access']);
    const baseArgs = { workspace: tmpDir, prompt: 'test', wait_ms: 1000 };
    const run = await reg.byName.get('agent_run').handler(baseArgs, cfg);
    assert.equal(run.status, 'completed');
    const resumeArgs = { ...baseArgs, session_id: run.session_id };
    const restrictedCfg = { ...cfg, agents: { codex: { ...cfg.agents.codex, defaultSandbox: 'workspace-write' } } };
    await resume.handler(resumeArgs, restrictedCfg);
    await resume.handler({ ...resumeArgs, sandbox: 'read-only' }, cfg);
    await resume.handler(resumeArgs, cfg);
    await resume.handler({ ...resumeArgs, sandbox: 'danger-full-access' }, restrictedCfg);
    await resume.handler({ ...resumeArgs, session_id: 'external-session' }, cfg);
    assert.deepEqual(calls.map((args) => args.includes('--dangerously-bypass-approvals-and-sandbox')), [true, true, false, false, true, true]);
    assert.ok(calls.slice(1).every((args) => args[1] === 'resume' && !args.includes('-s')));
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('agent_status wait_ms long-polls until running agent task completes', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-wait-'));
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state'),
    agents: { codex: { executable: process.execPath, defaultSandbox: 'read-only' } },
  };
  const spawnMock = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setTimeout(() => {
      child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: 'wait-session' }) + '\n');
      child.emit('exit', 0);
    }, 80);
    return child;
  });
  syncBuiltinESMExports();
  try {
    const reg = buildToolRegistry();
    const run = await reg.byName.get('agent_run').handler({ workspace: tmpDir, prompt: 'slow task', wait_ms: 0 }, cfg);
    assert.equal(run.status, 'running');
    assert.match(run.hint, /agent_status/);
    const done = await reg.byName.get('agent_status').handler({ task_id: run.task_id, wait_ms: 2000 }, cfg);
    assert.equal(done.status, 'completed');
    assert.equal(done.session_id, 'wait-session');
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('OAuth PKCE flow issues working Bearer token', async () => {
  const tmpStateDir = path.join(os.tmpdir(), 'gb-oauth-' + Date.now());
  const cfg = { ...DEFAULT_CONFIG, stateDir: tmpStateDir, publicBaseUrl: 'http://127.0.0.1:0' };
  const oauth = new OAuthManager(cfg);
  const { client_id, client_secret } = oauth.state.defaultClient;
  const passcode = oauth.state.approveSecret;

  const verifier = crypto.randomBytes(24).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const srv = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const readText = (r) => new Promise((resolve) => {
      const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve(Buffer.concat(c).toString('utf8')));
    });
    oauth.handleHttp(req, res, url, cfg, {
      sendJson: (r, s, b) => { r.writeHead(s, { 'content-type': 'application/json' }); r.end(JSON.stringify(b)); return true; },
      sendHtml: (r, s, h) => { r.writeHead(s, { 'content-type': 'text/html' }); r.end(h); return true; },
      readText,
      readJson: async (r) => JSON.parse((await readText(r)) || '{}'),
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const prm = await fetch(`${base}/.well-known/oauth-protected-resource`).then((r) => r.json());
    assert.ok(prm.authorization_servers.length === 1);

    const form = new URLSearchParams({
      client_id,
      redirect_uri: 'http://127.0.0.1/cb',
      state: 'xyz',
      scope: 'bridge',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      passcode,
    });
    const authRes = await fetch(`${base}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      redirect: 'manual',
    });
    assert.equal(authRes.status, 302);
    const loc = new URL(authRes.headers.get('location'));
    const code = loc.searchParams.get('code');
    assert.ok(code);
    assert.equal(loc.searchParams.get('state'), 'xyz');

    const tokRes = await fetch(`${base}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://127.0.0.1/cb',
        client_id,
        client_secret,
        code_verifier: verifier,
      }).toString(),
    }).then((r) => r.json());
    assert.ok(tokRes.access_token);
    assert.ok(oauth.verifyBearer({ headers: { authorization: `Bearer ${tokRes.access_token}` } }));
  } finally {
    srv.close();
    await fsp.rm(tmpStateDir, { recursive: true, force: true });
  }
});

test('direct fs_* mutations and shell_run stream unified diffs to UI and merge per workspace', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-direct-'));
  const wsDir = path.join(tmpDir, 'my-proj');
  await fsp.mkdir(wsDir, { recursive: true });
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state') };
  const reg = buildToolRegistry();
  const call = (name, args) => reg.byName.get(name).handler(args, cfg);

  const events = [];
  const unsub = subscribeAgentEvents((ev) => events.push(ev));
  try {
    const d1 = unifiedFileDiff('a.txt', 'one\ntwo\nthree\n', 'one\ntwo-edited\nthree\n', 'M');
    assert.match(d1, /^diff --git a\/a\.txt b\/a\.txt/m);
    assert.match(d1, /@@ -1,3 \+1,3 @@/);
    assert.match(d1, /-two\n\+two-edited/);

    const fileA = path.join(wsDir, 'app.js');
    await call('fs_write', { path: fileA, content: 'const x = 1;\nconsole.log(x);\n' });
    await call('fs_edit', { path: fileA, old_string: 'const x = 1;', new_string: 'const x = 42;' });
    const sh = await call('shell_run', { cwd: wsDir, command: 'node -p 123', wait_ms: 5000 });
    assert.equal(sh.status, 'completed');

    const directTasks = getTasksForUi().filter((t) => t.agent === 'gemini-direct' && t.workspace.toLowerCase() === wsDir.toLowerCase());
    assert.equal(directTasks.length, 1);
    const t = directTasks[0];
    assert.equal(t.status, 'completed');
    assert.ok(t.timeline.some((it) => it.kind === 'file_change' && it.title === 'fs_write'));
    assert.ok(t.timeline.some((it) => it.kind === 'file_change' && it.title === 'fs_edit'));
    assert.ok(t.timeline.some((it) => it.kind === 'command' && it.exitCode === 0 && /123/.test(it.output)));
    assert.match(t.file_changes.diff, /diff --git a\/app\.js b\/app\.js/);
    assert.equal(t.origin, 'gemini');
    assert.equal(typeof t.promptHead, 'string');
    assert.ok(events.some((ev) => ev.type === 'task.created' && ev.task.agent === 'gemini-direct'));
  } finally {
    unsub();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('direct operations always merge per workspace regardless of elapsed time', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-direct-window-'));
  const wsA = path.join(tmpDir, 'ws-a');
  const wsB = path.join(tmpDir, 'ws-b');
  await fsp.mkdir(wsA, { recursive: true });
  await fsp.mkdir(wsB, { recursive: true });
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state') };
  const reg = buildToolRegistry();
  const call = (name, args) => reg.byName.get(name).handler(args, cfg);
  let now = 1_000_000;
  const nowMock = t.mock.method(Date, 'now', () => now);
  try {
    const fileA = path.join(wsA, 'a.txt');
    await call('fs_write', { path: fileA, content: 'one' });
    const first = getTasksForUi().find((task) => task.workspace === wsA);
    assert.equal(first.updated_at, now);
    const fileB = path.join(wsB, 'b.txt');
    now += 1000;
    await call('fs_write', { path: fileB, content: 'x' });

    now += 3 * 60 * 60 * 1000;
    await call('fs_edit', { path: fileA, old_string: 'one', new_string: 'two' });
    const tasks = getTasksForUi().filter((task) => task.agent === 'gemini-direct' && [wsA, wsB].includes(task.workspace));
    const tasksA = tasks.filter((task) => task.workspace === wsA);
    assert.equal(tasksA.length, 1);
    assert.equal(tasksA[0].task_id, first.task_id);
    assert.equal(tasksA[0].started_at, first.started_at);
    assert.equal(tasksA[0].updated_at, now);
    assert.equal(tasksA[0].timeline.filter((it) => it.kind === 'file_change').length, 2);
    assert.deepEqual(tasks.map((task) => task.workspace), [wsA, wsB]);
    const saved = JSON.parse(await fsp.readFile(path.join(cfg.stateDir, 'tasks', first.task_id + '.json'), 'utf8'));
    assert.equal(saved.updatedAt, now);
  } finally {
    nowMock.mock.restore();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('tools/list exposes titles and truthful read/write annotations', async () => {
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [REPO_ROOT] };
  const reg = buildToolRegistry();
  const res = await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, reg, cfg);
  const tools = res.body.result.tools;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const readOnly = [
    'fs_list', 'fs_read', 'fs_stat', 'fs_glob', 'fs_search',
    'git_status', 'git_diff', 'shell_status', 'agent_list', 'agent_status',
  ];

  for (const name of readOnly) {
    const tool = byName.get(name);
    assert.ok(tool.title, `missing title: ${name}`);
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  }

  const destructiveLocal = [
    'fs_write', 'fs_edit', 'fs_move', 'fs_delete', 'shell_stop', 'agent_stop',
  ];
  for (const name of destructiveLocal) {
    const tool = byName.get(name);
    assert.ok(tool.title, `missing title: ${name}`);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
  }
  assert.equal(byName.get('fs_mkdir').annotations.destructiveHint, false);
  assert.equal(byName.get('fs_mkdir').annotations.readOnlyHint, false);
  for (const name of ['shell_run', 'agent_run', 'agent_resume']) {
    const tool = byName.get(name);
    assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
  }
});

test('MCP tool calls emit sanitized lifecycle events and failures on task.item', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-tool-events-'));
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state') };
  const reg = buildToolRegistry();
  const events = [];
  const unsub = subscribeAgentEvents((ev) => events.push(ev));
  const file = path.join(tmpDir, 'event.txt');
  const secret = 'FILE_CONTENT_MUST_NOT_APPEAR_IN_TOOL_ARGS';

  try {
    await handleMcpMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'fs_write', arguments: { path: file, content: secret } },
    }, reg, cfg);
    await handleMcpMessage({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'fs_read', arguments: { path: file, limit: 5 } },
    }, reg, cfg);
    const missing = await handleMcpMessage({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'fs_read', arguments: { path: path.join(tmpDir, 'missing.txt') } },
    }, reg, cfg);
    assert.equal(missing.body.result.isError, true);

    const toolItems = events
      .filter((ev) => ev.type === 'task.item' && ev.item?.kind?.startsWith('tool.'))
      .map((ev) => ev.item);
    const startedWrite = toolItems.find((it) => it.tool === 'fs_write' && it.kind === 'tool.started');
    const completedWrite = toolItems.find((it) => it.tool === 'fs_write' && it.kind === 'tool.completed');
    assert.ok(startedWrite && completedWrite);
    assert.equal(startedWrite.callId, completedWrite.callId);
    assert.equal(startedWrite.args.path, file);
    assert.equal(startedWrite.args.bytes, Buffer.byteLength(secret));
    assert.equal('content' in startedWrite.args, false);
    assert.equal(completedWrite.status, 'completed');
    assert.equal(typeof completedWrite.duration_ms, 'number');

    const readItems = toolItems.filter((it) => it.tool === 'fs_read');
    assert.ok(readItems.some((it) => it.kind === 'tool.completed' && it.args.limit === 5));
    assert.ok(readItems.some((it) => it.kind === 'tool.failed'
      && it.status === 'failed'
      && /not a file/.test(it.error)
      && typeof it.duration_ms === 'number'));
  } finally {
    unsub();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('shell_run streams throttled incremental progress and completes a background job', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-shell-progress-'));
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state'),
  };
  const reg = buildToolRegistry();
  const events = [];
  const unsub = subscribeAgentEvents((ev) => events.push(ev));

  try {
    const command = "node -e \"process.stdout.write('A');setTimeout(()=>process.stdout.write('B'),1200)\"";
    await handleMcpMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'shell_run', arguments: { cwd: tmpDir, command, wait_ms: 0 } },
    }, reg, cfg);

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !events.some((ev) => ev.item?.tool === 'shell_run' && ev.item?.kind === 'tool.completed')) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const shellItems = events
      .filter((ev) => ev.type === 'task.item' && ev.item?.tool === 'shell_run')
      .map((ev) => ev.item);
    const started = shellItems.find((it) => it.kind === 'tool.started');
    const completed = shellItems.find((it) => it.kind === 'tool.completed');
    const progress = shellItems.filter((it) => it.kind === 'tool.progress');
    assert.ok(started && completed);
    assert.equal(started.callId, completed.callId);
    assert.ok(completed.duration_ms >= 1000);
    assert.ok(progress.length >= 2, `expected incremental progress, got ${progress.length}`);
    assert.equal(progress.map((it) => it.chunk).join(''), 'AB');
    assert.ok(progress.every((it) => it.stream === 'stdout' && it.status === 'running'));
  } finally {
    unsub();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('agent_* tool events attach to the invoked Codex task without direct-task duplication', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-agent-events-'));
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state'),
    agents: { codex: { executable: process.execPath, defaultSandbox: 'read-only' } },
  };
  const spawnMock = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: 'event-session' }) + '\n');
      child.emit('exit', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  const reg = buildToolRegistry();
  const events = [];
  const unsub = subscribeAgentEvents((ev) => events.push(ev));

  try {
    const result = await handleMcpMessage({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'agent_run', arguments: { workspace: tmpDir, prompt: 'test event', wait_ms: 1000 } },
    }, reg, cfg);
    const parsed = JSON.parse(result.body.result.content[0].text);
    const toolEvents = events.filter((ev) => ev.type === 'task.item'
      && ev.item?.tool === 'agent_run'
      && ev.item?.kind?.startsWith('tool.'));
    assert.ok(toolEvents.some((ev) => ev.item.kind === 'tool.started'));
    assert.ok(toolEvents.some((ev) => ev.item.kind === 'tool.completed'));
    assert.ok(toolEvents.every((ev) => ev.task.task_id === parsed.task_id));
    assert.equal(new Set(toolEvents.map((ev) => ev.item.callId)).size, 1);
    assert.equal(
      getTasksForUi().filter((task) => task.agent === 'gemini-direct' && task.workspace === tmpDir).length,
      0,
    );
  } finally {
    unsub();
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Codex activity is serialized and persisted while the task is running', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-codex-activity-'));
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state'),
    agents: { codex: { executable: process.execPath, defaultSandbox: 'read-only' } },
  };
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const spawnMock = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  let now = 10_000;
  const nowMock = t.mock.method(Date, 'now', () => now);
  const events = [];
  const unsub = subscribeAgentEvents((ev) => events.push(ev));
  try {
    const { byName } = buildToolRegistry();
    const run = await byName.get('agent_run').handler(
      { workspace: tmpDir, prompt: 'test activity', wait_ms: 0 }, cfg,
    );
    const taskId = run.task_id;
    const recordPath = path.join(cfg.stateDir, 'tasks', taskId + '.json');
    const checkActivity = (type, kind, status = 'running') => {
      const ev = events.at(-1);
      assert.equal(ev.type, type);
      assert.equal(ev.item?.kind, kind);
      assert.equal(ev.task.task_id, taskId);
      assert.equal(ev.task.updated_at, now);
      assert.equal(ev.task.status, status);
      assert.equal(JSON.parse(fs.readFileSync(recordPath, 'utf8')).updatedAt, now);
      assert.equal(getTasksForUi().find((task) => task.task_id === taskId).updated_at, now);
    };
    checkActivity('task.created');

    now += 1000;
    child.stdout.write(JSON.stringify({
      type: 'item.completed', item: { id: 'message-1', type: 'agent_message', text: 'New message' },
    }) + '\n');
    checkActivity('task.item', 'message');

    now += 1000;
    assert.equal(recordToolEvent({
      taskId, callId: 'call-1', itemId: 'tool-1', kind: 'tool.progress',
      tool: 'shell_run', status: 'running', stream: 'stdout', chunk: 'progress',
    }, cfg), true);
    checkActivity('task.item', 'tool.progress');

    now += 1000;
    child.stderr.write('Process output');
    checkActivity('task.updated');

    now += 1000;
    child.emit('exit', 0);
    await byName.get('agent_status').handler({ task_id: taskId, wait_ms: 1000 }, cfg);
    checkActivity('task.updated', undefined, 'completed');
    loadPersistedTasks(cfg);
    assert.equal(getTasksForUi().find((task) => task.task_id === taskId).updated_at, now);
  } finally {
    unsub();
    nowMock.mock.restore();
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Codex model options expose catalog models and reasoning effort tiers', () => {
  const options = getCodexModelOptions();
  assert.ok(Array.isArray(options.models));
  assert.deepEqual(options.reasoning_efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(DEFAULT_MODEL, 'gpt-6.1-sol');
  assert.equal(options.defaults.model, 'gpt-6.1-sol');
  assert.equal(options.defaults.reasoning_effort, null);
});

test('UI defaults control agent_run model selection, yield to explicit values, and persist', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-settings-'));
  const stateDir = path.join(tmpDir, 'state');
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir,
    agents: { codex: { executable: process.execPath, defaultSandbox: 'read-only' } },
  };
  const calls = [];
  const spawnMock = t.mock.method(childProcess, 'spawn', (_exe, args) => {
    calls.push(args);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: 'settings-session' }) + '\n');
      child.emit('exit', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  const run = buildToolRegistry().byName.get('agent_run');
  try {
    loadUiDefaults(cfg);
    assert.deepEqual(getCodexModelOptions().defaults, { model: 'gpt-6.1-sol', reasoning_effort: null });

    await run.handler({ workspace: tmpDir, prompt: 'default model', wait_ms: 1000 }, cfg);
    assert.ok(calls.at(-1).includes('-m') && calls.at(-1).includes('gpt-6.1-sol'));
    assert.ok(!calls.at(-1).some((arg) => String(arg).includes('model_reasoning_effort')));

    const saved = updateUiDefaults({ model: 'panel-model', reasoning_effort: 'high' }, cfg);
    assert.deepEqual(saved, { model: 'panel-model', reasoning_effort: 'high' });
    const persisted = JSON.parse(fs.readFileSync(path.join(stateDir, 'ui-defaults.json'), 'utf8'));
    assert.deepEqual(persisted, { model: 'panel-model', reasoningEffort: 'high' });
    assert.deepEqual(getCodexModelOptions().defaults, { model: 'panel-model', reasoning_effort: 'high' });

    await run.handler({ workspace: tmpDir, prompt: 'panel model', wait_ms: 1000 }, cfg);
    assert.ok(calls.at(-1).includes('panel-model'));
    assert.ok(calls.at(-1).includes('model_reasoning_effort="high"'));

    await run.handler({
      workspace: tmpDir, prompt: 'explicit model', model: 'explicit-model', reasoning_effort: 'low', wait_ms: 1000,
    }, cfg);
    assert.ok(calls.at(-1).includes('explicit-model'));
    assert.ok(calls.at(-1).includes('model_reasoning_effort="low"'));
    assert.ok(!calls.at(-1).includes('panel-model'));

    loadUiDefaults({ ...cfg, stateDir: path.join(tmpDir, 'empty-state') });
    assert.deepEqual(getCodexModelOptions().defaults, { model: 'gpt-6.1-sol', reasoning_effort: null });
    loadUiDefaults(cfg);
    assert.deepEqual(getCodexModelOptions().defaults, { model: 'panel-model', reasoning_effort: 'high' });

    const cleared = updateUiDefaults({ reasoning_effort: '' }, cfg);
    assert.deepEqual(cleared, { model: 'panel-model', reasoning_effort: null });
    loadUiDefaults(cfg);
    assert.deepEqual(getCodexModelOptions().defaults, { model: 'panel-model', reasoning_effort: null });

    assert.throws(() => updateUiDefaults({ model: '' }, cfg), HttpError);
    assert.throws(() => updateUiDefaults({ reasoning_effort: 'bogus' }, cfg), HttpError);
  } finally {
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    loadUiDefaults({ ...DEFAULT_CONFIG, stateDir: path.join(tmpDir, 'reset-state') });
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('workspace check validates allowed directories and rejects invalid paths', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-ws-check-'));
  const allowed = path.join(tmpRoot, 'allowed');
  const outside = path.join(tmpRoot, 'outside');
  await fsp.mkdir(allowed, { recursive: true });
  await fsp.mkdir(outside, { recursive: true });
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [allowed], stateDir: path.join(tmpRoot, 'state') };
  try {
    const ok = checkWorkspace(allowed, cfg);
    assert.deepEqual(ok, { ok: true, workspace: fs.realpathSync.native(allowed) });
    const outsideRes = checkWorkspace(outside, cfg);
    assert.equal(outsideRes.ok, false);
    assert.equal(outsideRes.error, '路径不在允许的工作区内');
    const missingRes = checkWorkspace(path.join(allowed, 'missing'), cfg);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.error, `工作目录不存在：${path.join(fs.realpathSync.native(allowed), 'missing')}`);
    const file = path.join(allowed, 'file.txt');
    await fsp.writeFile(file, 'x');
    const fileRes = checkWorkspace(file, cfg);
    assert.equal(fileRes.ok, false);
    assert.equal(fileRes.error, `路径不是文件夹：${fs.realpathSync.native(file)}`);
    const emptyRes = checkWorkspace('', cfg);
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.error, '请输入工作目录');
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('default workspace uses the latest valid task workspace and falls back to allowedRoots[0]', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-ws-default-'));
  const ws = path.join(tmpRoot, 'proj');
  await fsp.mkdir(ws, { recursive: true });
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [tmpRoot], stateDir: path.join(tmpRoot, 'state') };
  try {
    const reg = buildToolRegistry();
    await reg.byName.get('fs_write').handler({ path: path.join(ws, 'a.txt'), content: 'x' }, cfg);
    assert.equal(getDefaultWorkspace(cfg), fs.realpathSync.native(ws));
    await fsp.rm(ws, { recursive: true, force: true });
    assert.equal(getDefaultWorkspace(cfg), cfg.allowedRoots[0]);
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('workspace children lists sorted subdirectories and rejects invalid paths', async () => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-ws-children-'));
  const ws = path.join(tmpRoot, 'proj');
  await fsp.mkdir(path.join(ws, 'beta'), { recursive: true });
  await fsp.mkdir(path.join(ws, 'alpha'), { recursive: true });
  await fsp.writeFile(path.join(ws, 'file.txt'), 'x');
  const cfg = { ...DEFAULT_CONFIG, allowedRoots: [tmpRoot], stateDir: path.join(tmpRoot, 'state') };
  try {
    const realWs = fs.realpathSync.native(ws);
    const result = listWorkspaceChildren(ws, cfg);
    assert.deepEqual(result, {
      path: realWs,
      children: [
        { name: 'alpha', path: path.join(realWs, 'alpha') },
        { name: 'beta', path: path.join(realWs, 'beta') },
      ],
    });
    assert.throws(
      () => listWorkspaceChildren(path.dirname(tmpRoot), cfg),
      (err) => err instanceof HttpError && err.status === 400 && err.message === '路径不在允许的工作区内',
    );
    assert.throws(
      () => listWorkspaceChildren(path.join(ws, 'missing'), cfg),
      (err) => err instanceof HttpError && err.status === 400 && err.message === `工作目录不存在：${path.join(realWs, 'missing')}`,
    );
    assert.throws(
      () => listWorkspaceChildren('', cfg),
      (err) => err instanceof HttpError && err.status === 400 && err.message === '请输入工作目录',
    );
    assert.throws(
      () => listWorkspaceChildren(path.join(ws, 'file.txt'), cfg),
      (err) => err instanceof HttpError && err.status === 400 && err.message === `路径不是文件夹：${fs.realpathSync.native(path.join(ws, 'file.txt'))}`,
    );
  } finally {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('task summaries include promptHead and origin for panel, MCP, direct, and legacy tasks', async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gb-summary-'));
  const cfg = {
    ...DEFAULT_CONFIG, allowedRoots: [tmpDir], stateDir: path.join(tmpDir, 'state'),
    agents: { codex: { executable: process.execPath, defaultSandbox: 'read-only' } },
  };
  const spawnMock = t.mock.method(childProcess, 'spawn', () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.end(JSON.stringify({ type: 'thread.started', thread_id: 'summary-session' }) + '\n');
      child.emit('exit', 0);
    });
    return child;
  });
  syncBuiltinESMExports();
  const reg = buildToolRegistry();
  const events = [];
  const unsub = subscribeAgentEvents((ev) => events.push(ev));
  try {
    const panelRun = await reg.byName.get('agent_run').handler(
      { workspace: tmpDir, prompt: 'Fix the login bug. Then run tests.\nExtra details', wait_ms: 1000 },
      cfg,
      { source: 'panel' },
    );
    const mcpRun = await reg.byName.get('agent_run').handler(
      { workspace: tmpDir, prompt: '修复登录问题；然后运行测试。', wait_ms: 1000 },
      cfg,
    );
    const tasks = getTasksForUi();
    const panelTask = tasks.find((item) => item.task_id === panelRun.task_id);
    const mcpTask = tasks.find((item) => item.task_id === mcpRun.task_id);
    assert.equal(panelTask.promptHead, 'Fix the login bug');
    assert.equal(panelTask.origin, 'panel');
    assert.equal(mcpTask.promptHead, '修复登录问题');
    assert.equal(mcpTask.origin, 'gemini');
    assert.ok(events.some((ev) => ev.type === 'task.created' && ev.task.task_id === panelRun.task_id
      && ev.task.promptHead === 'Fix the login bug' && ev.task.origin === 'panel'));

    const taskDir = path.join(cfg.stateDir, 'tasks');
    await fsp.mkdir(taskDir, { recursive: true });
    const legacy = {
      id: 'legacy-task-1',
      agent: 'codex',
      workspace: tmpDir,
      prompt: 'x'.repeat(50),
      promptPreview: 'x'.repeat(50),
      sandbox: 'read-only',
      model: 'gpt-6.1-sol',
      reasoningEffort: null,
      sessionId: 'legacy-session',
      status: 'completed',
      exitCode: 0,
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
      lastMessage: '',
      filesTouched: [],
      timeline: [],
      events: [],
    };
    await fsp.writeFile(path.join(taskDir, 'legacy-task-1.json'), JSON.stringify(legacy));
    const lastActivity = legacy.finishedAt + 3000;
    await fsp.writeFile(path.join(taskDir, 'legacy-task-2.json'), JSON.stringify({
      ...legacy,
      id: 'legacy-task-2',
      timeline: [{ ts: new Date(lastActivity).toISOString() }, { ts: legacy.finishedAt + 1000 }],
    }));
    loadPersistedTasks(cfg);
    const legacyTask = getTasksForUi().find((item) => item.task_id === 'legacy-task-1');
    assert.equal(legacyTask.origin, 'gemini');
    assert.equal(legacyTask.promptHead, `${'x'.repeat(40)}…`);
    assert.equal(legacyTask.updated_at, legacy.finishedAt);
    assert.equal(getTasksForUi().find((item) => item.task_id === 'legacy-task-2').updated_at, lastActivity);
  } finally {
    unsub();
    spawnMock.mock.restore();
    syncBuiltinESMExports();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
