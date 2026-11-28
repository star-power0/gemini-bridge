#!/usr/bin/env node
/**
 * gemini-bridge - Local Streamable HTTP MCP server & OAuth 2.0 gateway.
 *
 * Lets Gemini Web App inspect/edit local workspaces, run verification commands,
 * and orchestrate local coding agents (starting with Codex) with diff feedback.
 */

import http from 'node:http';
import { loadConfig, audit } from './lib/config.mjs';
import { OAuthManager } from './lib/oauth.mjs';
import { buildToolRegistry, handleMcpMessage } from './lib/mcp.mjs';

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

const initCfg = loadConfig({ force: true });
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

    const body = await readJson(req, 4 * 1024 * 1024);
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
  console.log(`publicBaseUrl: ${initCfg.publicBaseUrl || '(auto from request Host)'}`);
  console.log(`allowedRoots: ${JSON.stringify(initCfg.allowedRoots)}`);
  console.log(`tools (${registry.list.length}): ${registry.list.map((t) => t.name).join(', ')}`);
  console.log(`OAuth Client ID: ${dc.client_id}`);
  console.log(`OAuth credentials & approveSecret saved in: ${oauth.stateFile}`);
});
