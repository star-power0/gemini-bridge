import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { loadConfig, safeResolve, HttpError } from '../lib/config.mjs';
import { OAuthManager } from '../lib/oauth.mjs';
import { buildToolRegistry, handleMcpMessage } from '../lib/mcp.mjs';
import { buildCodexArgs } from '../lib/agents.mjs';

test('safeResolve enforces allowedRoots and sensitive file deny rules', () => {
  const cfg = loadConfig({ force: true });
  const ok = safeResolve('A:\\ClaudeWorkspace\\gemini-bridge\\package.json', cfg);
  assert.match(ok.real.toLowerCase(), /gemini-bridge\\package\.json$/);

  assert.throws(() => safeResolve('C:\\Windows\\System32\\drivers\\etc\\hosts', cfg), HttpError);
  assert.throws(() => safeResolve('A:\\ClaudeWorkspace\\.env', cfg), HttpError);
  assert.throws(() => safeResolve('A:\\ClaudeWorkspace\\gemini-bridge\\config.json', cfg), HttpError);
  assert.throws(() => safeResolve('A:\\ClaudeWorkspace\\gemini-bridge\\.gemini-bridge\\auth-state.json', cfg), HttpError);
});

test('fs tools support write, backup, edit, search, glob, and soft-delete', async () => {
  const cfg = loadConfig({ force: true });
  const reg = buildToolRegistry();
  const call = (name, args) => reg.byName.get(name).handler(args, cfg);

  const tmpDir = path.join('A:\\ClaudeWorkspace\\.tmp', 'gemini-bridge-test-' + Date.now());
  await fsp.mkdir(tmpDir, { recursive: true });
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
  }
});

test('MCP registry initializes, lists tools, and reports codex adapter', async () => {
  const cfg = loadConfig({ force: true });
  const reg = buildToolRegistry();

  const init = await handleMcpMessage({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  }, reg, cfg);
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'gemini-bridge');
  assert.match(init.body.result.instructions, /agent_run/);

  const list = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, reg, cfg);
  const names = list.body.result.tools.map((t) => t.name);
  for (const expected of ['fs_read', 'fs_write', 'fs_edit', 'shell_run', 'git_status', 'agent_list', 'agent_run', 'agent_status', 'agent_resume']) {
    assert.ok(names.includes(expected), `missing tool: ${expected}`);
  }

  const agentsRes = await handleMcpMessage({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'agent_list', arguments: {} },
  }, reg, cfg);
  const parsed = JSON.parse(agentsRes.body.result.content[0].text);
  const codex = parsed.agents.find((a) => a.name === 'codex');
  assert.ok(codex, 'codex adapter must be listed');
  assert.equal(codex.available, true);
  assert.ok(Array.isArray(codex.supportedReasoningEfforts));
  assert.ok(codex.supportedReasoningEfforts.includes('high'));

  const runArgs = buildCodexArgs({
    workspace: 'A:\\ClaudeWorkspace\\gemini-bridge',
    sandbox: 'read-only',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'xhigh',
    lastMsgFile: 'last.txt',
  });
  assert.ok(runArgs.includes('-m') && runArgs.includes('gpt-6.2-sol'));
  assert.ok(runArgs.includes('model_reasoning_effort="xhigh"'));
});

test('public/index.html and chrome-extension manifest exist and are valid', () => {
  const html = fs.readFileSync('A:\\ClaudeWorkspace\\gemini-bridge\\public\\index.html', 'utf8');
  assert.match(html, /EventSource\('\/api\/stream'\)/);
  const manifest = JSON.parse(fs.readFileSync('A:\\ClaudeWorkspace\\gemini-bridge\\chrome-extension\\manifest.json', 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.ok(manifest.permissions.includes('sidePanel'));
  assert.equal(manifest.side_panel.default_path, 'panel.html');
});

test('OAuth PKCE flow issues working Bearer token', async () => {
  const tmpStateDir = path.join(os.tmpdir(), 'gb-oauth-' + Date.now());
  const cfg = { ...loadConfig({ force: true }), stateDir: tmpStateDir, publicBaseUrl: 'http://127.0.0.1:0' };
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
