#!/usr/bin/env node
/**
 * gemini-bridge - Local Streamable HTTP MCP server, OAuth 2.0 gateway, and local Side Panel UI.
 *
 * Lets Gemini Web App inspect/edit local workspaces, run verification commands,
 * and orchestrate local coding agents (starting with Codex) with diff feedback.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT_DIR, loadConfig, audit, HttpError, resolveRevealTarget } from './lib/config.mjs';
import { OAuthManager } from './lib/oauth.mjs';
import { buildToolRegistry, handleMcpMessage } from './lib/mcp.mjs';
import {
  subscribeAgentEvents, getTasksForUi, getTaskForUi, loadPersistedTasks, getCodexModelOptions,
} from './lib/agents.mjs';

const UI_HTML_PATH = path.join(ROOT_DIR, 'public', 'index.html');
const MAX_REQUEST_BODY = 4 * 1024 * 1024;

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}

function readText(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 2 * 1024 * 1024) {
  const text = await readText(req, limit);
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function sendEndpointError(res, err) {
  if (err instanceof HttpError) {
    return sendJson(res, err.status, { error: err.message, ...err.extra });
  }
  if (err?.message === 'request body too large') {
    return sendJson(res, 413, { error: 'request_body_too_large' });
  }
  if (err instanceof SyntaxError) {
    return sendJson(res, 400, { error: 'invalid_json', message: err.message });
  }
  return sendJson(res, 500, { error: 'internal_error', message: String(err?.message || err) });
}

function requireTaskBody(body, { workspace = false } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'JSON object required');
  }
  if (workspace && (typeof body.workspace !== 'string' || !body.workspace.trim())) {
    throw new HttpError(400, 'workspace is required');
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    throw new HttpError(400, 'prompt is required');
  }
}

/** Allow local UI & SSE endpoints only on direct loopback requests (never via tunnel). */
function isDirectLocalhost(req) {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const hasProxy = Boolean(req.headers['cf-ray'] || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']);
  const remote = req.socket?.remoteAddress || '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  return isLoopback && !hasProxy && (host === '127.0.0.1' || host === 'localhost');
}

const initCfg = loadConfig({ force: true });
loadPersistedTasks(initCfg);
const oauth = new OAuthManager(initCfg);
const registry = buildToolRegistry();

async function handleRequest(req, res) {
  const cfg = loadConfig();
  const url = new URL(req.url, `http://127.0.0.1:${cfg.port}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'gemini-bridge',
      tools: registry.list.length,
    });
  }

  // Local-only Side Panel UI, live SSE stream, and OS Explorer reveal.
  if (
    url.pathname === '/'
    || url.pathname === '/ui'
    || url.pathname === '/api/tasks'
    || url.pathname.startsWith('/api/tasks/')
    || url.pathname === '/api/agents'
    || url.pathname === '/api/models'
    || url.pathname === '/api/stream'
    || url.pathname === '/api/open-in-explorer'
  ) {
    if (!isDirectLocalhost(req)) {
      return sendJson(res, 403, { error: 'local_only', message: 'UI is accessible only from direct localhost' });
    }

    if (req.method === 'POST' && url.pathname === '/api/open-in-explorer') {
      try {
        const body = await readJson(req, 64 * 1024);
        const resolved = resolveRevealTarget(body.path, body.workspace, cfg);
        if (process.platform === 'win32') {
          const args = resolved.isDirectory ? [`"${resolved.target}"`] : [`/select,"${resolved.target}"`];
          spawn('explorer.exe', args, {
            detached: true,
            stdio: 'ignore',
            windowsVerbatimArguments: true,
          }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', resolved.isDirectory ? [resolved.target] : ['-R', resolved.target], {
            detached: true,
            stdio: 'ignore',
          }).unref();
        } else {
          spawn('xdg-open', [resolved.isDirectory ? resolved.target : path.dirname(resolved.target)], {
            detached: true,
            stdio: 'ignore',
          }).unref();
        }
        return sendJson(res, 200, { ok: true, target: resolved.target, exactExists: resolved.exactExists });
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 400;
        return sendJson(res, status, { error: err?.message || String(err) });
      }
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui')) {
      const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
      return sendHtml(res, 200, html);
    }

    if (req.method === 'GET' && url.pathname === '/api/agents') {
      const agentListTool = registry.byName.get('agent_list');
      const data = await agentListTool.handler({}, cfg);
      return sendJson(res, 200, data);
    }

    if (req.method === 'GET' && url.pathname === '/api/models') {
      return sendJson(res, 200, getCodexModelOptions());
    }

    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      return sendJson(res, 200, { tasks: getTasksForUi() });
    }

    if (req.method === 'POST' && url.pathname === '/api/tasks') {
      try {
        const body = await readJson(req, MAX_REQUEST_BODY);
        requireTaskBody(body, { workspace: true });
        const runTool = registry.byName.get('agent_run');
        const result = await runTool.handler({
          ...body,
          wait_ms: body.wait_ms ?? 0,
        }, cfg, { source: 'panel' });
        return sendJson(res, 201, { task: getTaskForUi(result.task_id) });
      } catch (err) {
        return sendEndpointError(res, err);
      }
    }

    const taskAction = /^\/api\/tasks\/([^/]+)\/(resume|stop)$/.exec(url.pathname);
    if (req.method === 'POST' && taskAction) {
      try {
        const id = decodeURIComponent(taskAction[1]);
        const action = taskAction[2];
        const existing = getTaskForUi(id);
        if (!existing) throw new HttpError(404, 'not_found');

        if (action === 'stop') {
          const stopTool = registry.byName.get('agent_stop');
          const result = await stopTool.handler({ task_id: id }, cfg);
          return sendJson(res, 200, { task: getTaskForUi(result.task_id) });
        }

        const body = await readJson(req, MAX_REQUEST_BODY);
        requireTaskBody(body);
        if (!existing.session_id || existing.agent === 'gemini-direct') {
          throw new HttpError(400, 'task cannot be resumed');
        }
        const resumeTool = registry.byName.get('agent_resume');
        const result = await resumeTool.handler({
          agent: existing.agent,
          session_id: existing.session_id,
          workspace: existing.workspace,
          prompt: body.prompt,
          sandbox: body.sandbox,
          model: body.model,
          reasoning_effort: body.reasoning_effort,
          wait_ms: body.wait_ms ?? 0,
        }, cfg, { source: 'panel' });
        return sendJson(res, 201, { task: getTaskForUi(result.task_id) });
      } catch (err) {
        return sendEndpointError(res, err);
      }
    }

    if (req.method === 'GET' && url.pathname.startsWith('/api/tasks/')) {
      const id = decodeURIComponent(url.pathname.slice('/api/tasks/'.length));
      const task = getTaskForUi(id);
      if (!task) return sendJson(res, 404, { error: 'not_found' });
      return sendJson(res, 200, { task });
    }

    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      const writeSse = (event, data) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      writeSse('snapshot', { tasks: getTasksForUi() });
      const unsub = subscribeAgentEvents((ev) => writeSse(ev.type, ev));
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ping);
        unsub();
      });
      return;
    }
  }

  const handledOAuth = await oauth.handleHttp(req, res, url, cfg, {
    sendJson, sendHtml, readText, readJson,
  });
  if (handledOAuth) return;

  if (url.pathname === '/mcp') {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version',
      });
      res.end();
      return;
    }

    const tokenRec = oauth.verifyBearer(req);
    if (!tokenRec) {
      const issuer = oauth.getIssuer(req, cfg);
      audit(cfg, { event: 'mcp.unauthorized', method: req.method });
      return sendJson(
        res,
        401,
        { error: 'unauthorized', message: 'Bearer token required' },
        { 'www-authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"` },
      );
    }

    if (req.method === 'GET') {
      return sendJson(res, 405, { error: 'method_not_allowed', message: 'Use POST /mcp for Streamable HTTP requests.' });
    }
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { error: 'method_not_allowed' });
    }

    const body = await readJson(req, MAX_REQUEST_BODY);
    if (Array.isArray(body)) {
      const responses = [];
      for (const item of body) {
        const r = await handleMcpMessage(item, registry, cfg);
        if (r.body) responses.push(r.body);
      }
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      return sendJson(res, 200, responses);
    }

    const result = await handleMcpMessage(body, registry, cfg);
    if (!result.body) {
      res.writeHead(result.status || 202);
      res.end();
      return;
    }
    return sendJson(res, result.status, result.body);
  }

  return sendJson(res, 404, { error: 'not_found', path: url.pathname });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    try {
      sendJson(res, 500, { error: 'internal_error', message: String(err?.message || err) });
    } catch { /* ignore */ }
  });
});

server.listen(initCfg.port, '127.0.0.1', () => {
  const dc = oauth.state.defaultClient;
  console.log(`gemini-bridge listening on http://127.0.0.1:${initCfg.port}`);
  console.log(`local UI: http://127.0.0.1:${initCfg.port}/ui`);
  console.log(`publicBaseUrl: ${initCfg.publicBaseUrl || '(auto from request Host)'}`);
  console.log(`allowedRoots: ${JSON.stringify(initCfg.allowedRoots)}`);
  console.log(`tools (${registry.list.length}): ${registry.list.map((t) => t.name).join(', ')}`);
  console.log(`OAuth Client ID: ${dc.client_id}`);
  console.log(`OAuth credentials & approveSecret saved in: ${oauth.stateFile}`);
});
