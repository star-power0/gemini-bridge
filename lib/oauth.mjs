import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getStateDir, audit } from './config.mjs';

const ACCESS_TTL_MS = 30 * 24 * 3600 * 1000;
const REFRESH_TTL_MS = 180 * 24 * 3600 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;

export class OAuthManager {
  constructor(cfg) {
    this.cfg = cfg;
    this.stateFile = path.join(getStateDir(cfg), 'auth-state.json');
    this.state = this.loadState();
  }

  loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (raw && raw.defaultClient && raw.approveSecret) {
        raw.clients ||= {};
        raw.codes ||= {};
        raw.accessTokens ||= {};
        raw.refreshTokens ||= {};
        return raw;
      }
    } catch { /* initialize below */ }

    const seeded = {
      defaultClient: {
        client_id: 'gemini-bridge-' + crypto.randomBytes(6).toString('hex'),
        client_secret: crypto.randomBytes(24).toString('base64url'),
        redirect_uris: [],
      },
      approveSecret: crypto.randomBytes(9).toString('base64url'),
      clients: {},
      codes: {},
      accessTokens: {},
      refreshTokens: {},
    };
    this.state = seeded;
    this.saveState();
    return seeded;
  }

  saveState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  sweepExpired() {
    const now = Date.now();
    let dirty = false;
    for (const [k, v] of Object.entries(this.state.codes)) {
      if (v.expiresAt < now) {
        delete this.state.codes[k];
        dirty = true;
      }
    }
    for (const [k, v] of Object.entries(this.state.accessTokens)) {
      if (v.expiresAt < now) {
        delete this.state.accessTokens[k];
        dirty = true;
      }
    }
    for (const [k, v] of Object.entries(this.state.refreshTokens)) {
      if (v.expiresAt < now) {
        delete this.state.refreshTokens[k];
        dirty = true;
      }
    }
    if (dirty) this.saveState();
  }

  getIssuer(req, cfg) {
    if (cfg.publicBaseUrl) return cfg.publicBaseUrl.replace(/\/+$/, '');
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = (req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${cfg.port}`).split(',')[0].trim();
    return `${proto}://${host}`;
  }

  getClient(clientId) {
    if (!clientId) return null;
    if (clientId === this.state.defaultClient.client_id) return this.state.defaultClient;
    return this.state.clients[clientId] || null;
  }

  verifyBearer(req) {
    this.sweepExpired();
    const auth = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(auth);
    if (!m) return null;
    const rec = this.state.accessTokens[m[1].trim()];
    if (!rec || rec.expiresAt < Date.now()) return null;
    return rec;
  }

  /** Handle OAuth discovery, registration, consent UI, and token issuance. Returns true if handled. */
  async handleHttp(req, res, url, cfg, helpers) {
    const issuer = this.getIssuer(req, cfg);
    const p = url.pathname;

    if (req.method === 'GET' && (
      p === '/.well-known/oauth-protected-resource'
      || p === '/.well-known/oauth-protected-resource/mcp'
      || p === '/mcp/.well-known/oauth-protected-resource'
    )) {
      return helpers.sendJson(res, 200, {
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['bridge'],
      });
    }

    if (req.method === 'GET' && (
      p === '/.well-known/oauth-authorization-server'
      || p === '/.well-known/openid-configuration'
    )) {
      return helpers.sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token', 'client_credentials'],
        code_challenge_methods_supported: ['S256', 'plain'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        scopes_supported: ['bridge'],
      });
    }

    if (req.method === 'POST' && p === '/oauth/register') {
      const body = await helpers.readJson(req, 64 * 1024);
      const clientId = 'dyn-' + crypto.randomBytes(8).toString('hex');
      const clientSecret = crypto.randomBytes(24).toString('base64url');
      const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      this.state.clients[clientId] = {
        client_id: clientId,
        client_secret: clientSecret,
        client_name: body.client_name || 'MCP Client',
        redirect_uris: redirectUris,
        createdAt: Date.now(),
      };
      this.saveState();
      audit(cfg, { event: 'oauth.register', clientId, redirectUris });
      return helpers.sendJson(res, 201, {
        client_id: clientId,
        client_secret: clientSecret,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
      });
    }

    if (p === '/oauth/authorize' && req.method === 'GET') {
      const q = url.searchParams;
      const clientId = q.get('client_id') || '';
      const redirectUri = q.get('redirect_uri') || '';
      const client = this.getClient(clientId);
      if (!client) {
        return helpers.sendHtml(res, 400, renderErrorPage('Unknown client_id. Verify Client ID in Gemini connector settings.'));
      }
      if (!isAllowedRedirectUri(redirectUri, client)) {
        return helpers.sendHtml(res, 400, renderErrorPage('Invalid redirect_uri.'));
      }
      return helpers.sendHtml(res, 200, renderConsentPage({
        clientId,
        redirectUri,
        state: q.get('state') || '',
        scope: q.get('scope') || 'bridge',
        codeChallenge: q.get('code_challenge') || '',
        codeChallengeMethod: q.get('code_challenge_method') || '',
      }));
    }

    if (p === '/oauth/authorize' && req.method === 'POST') {
      const raw = await helpers.readText(req, 32 * 1024);
      const form = new URLSearchParams(raw);
      const clientId = form.get('client_id') || '';
      const redirectUri = form.get('redirect_uri') || '';
      const state = form.get('state') || '';
      const scope = form.get('scope') || 'bridge';
      const codeChallenge = form.get('code_challenge') || '';
      const codeChallengeMethod = form.get('code_challenge_method') || '';
      const passcode = (form.get('passcode') || '').trim();

      const client = this.getClient(clientId);
      if (!client || !isAllowedRedirectUri(redirectUri, client)) {
        return helpers.sendHtml(res, 400, renderErrorPage('Invalid OAuth client or redirect_uri.'));
      }
      if (!timingSafeMatch(passcode, this.state.approveSecret)) {
        audit(cfg, { event: 'oauth.authorize.deny', clientId });
        return helpers.sendHtml(res, 403, renderConsentPage({
          clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod,
          error: 'Approval passcode does not match .gemini-bridge/auth-state.json',
        }));
      }

      const code = crypto.randomBytes(24).toString('base64url');
      this.state.codes[code] = {
        clientId,
        redirectUri,
        scope,
        codeChallenge,
        codeChallengeMethod,
        expiresAt: Date.now() + CODE_TTL_MS,
      };
      this.saveState();
      audit(cfg, { event: 'oauth.authorize.ok', clientId, redirectUri });

      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      if (state) target.searchParams.set('state', state);
      res.writeHead(302, { location: target.toString(), 'cache-control': 'no-store' });
      res.end();
      return true;
    }

    if (p === '/oauth/token' && req.method === 'POST') {
      const bodyText = await helpers.readText(req, 64 * 1024);
      const ct = (req.headers['content-type'] || '').toLowerCase();
      let params;
      if (ct.includes('application/json')) {
        const j = JSON.parse(bodyText || '{}');
        params = new URLSearchParams(Object.entries(j));
      } else {
        params = new URLSearchParams(bodyText);
      }

      const basic = parseBasicAuth(req.headers.authorization || '');
      const clientId = params.get('client_id') || basic?.clientId || '';
      const clientSecret = params.get('client_secret') || basic?.clientSecret || '';
      const grantType = params.get('grant_type') || '';

      const client = this.getClient(clientId);
      if (!client) {
        return helpers.sendJson(res, 401, { error: 'invalid_client' });
      }
      if (client.client_secret && clientSecret && !timingSafeMatch(clientSecret, client.client_secret)) {
        return helpers.sendJson(res, 401, { error: 'invalid_client', error_description: 'client_secret mismatch' });
      }

      if (grantType === 'authorization_code') {
        const code = params.get('code') || '';
        const rec = this.state.codes[code];
        if (!rec || rec.expiresAt < Date.now() || rec.clientId !== clientId) {
          return helpers.sendJson(res, 400, { error: 'invalid_grant' });
        }
        const redirectUri = params.get('redirect_uri') || '';
        if (redirectUri && redirectUri !== rec.redirectUri) {
          return helpers.sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        }
        if (rec.codeChallenge) {
          const verifier = params.get('code_verifier') || '';
          if (!verifyPkce(verifier, rec.codeChallenge, rec.codeChallengeMethod)) {
            return helpers.sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
          }
        }
        // Require client_secret if no PKCE was used.
        if (!rec.codeChallenge && !timingSafeMatch(clientSecret, client.client_secret)) {
          return helpers.sendJson(res, 401, { error: 'invalid_client' });
        }
        delete this.state.codes[code];
        const tokens = this.issueTokens(clientId, rec.scope);
        audit(cfg, { event: 'oauth.token.code', clientId });
        return helpers.sendJson(res, 200, tokens);
      }

      if (grantType === 'refresh_token') {
        const rt = params.get('refresh_token') || '';
        const rec = this.state.refreshTokens[rt];
        if (!rec || rec.expiresAt < Date.now() || rec.clientId !== clientId) {
          return helpers.sendJson(res, 400, { error: 'invalid_grant' });
        }
        delete this.state.refreshTokens[rt];
        const tokens = this.issueTokens(clientId, rec.scope);
        audit(cfg, { event: 'oauth.token.refresh', clientId });
        return helpers.sendJson(res, 200, tokens);
      }

      if (grantType === 'client_credentials') {
        if (!timingSafeMatch(clientSecret, client.client_secret)) {
          return helpers.sendJson(res, 401, { error: 'invalid_client' });
        }
        const tokens = this.issueTokens(clientId, params.get('scope') || 'bridge');
        audit(cfg, { event: 'oauth.token.client_credentials', clientId });
        return helpers.sendJson(res, 200, tokens);
      }

      return helpers.sendJson(res, 400, { error: 'unsupported_grant_type' });
    }

    return false;
  }

  issueTokens(clientId, scope) {
    const accessToken = crypto.randomBytes(32).toString('base64url');
    const refreshToken = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.state.accessTokens[accessToken] = { clientId, scope, expiresAt: now + ACCESS_TTL_MS };
    this.state.refreshTokens[refreshToken] = { clientId, scope, expiresAt: now + REFRESH_TTL_MS };
    this.saveState();
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope,
    };
  }
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function parseBasicAuth(header) {
  const m = /^Basic\s+(.+)$/i.exec(header);
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return {
    clientId: decodeURIComponent(decoded.slice(0, idx)),
    clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
  };
}

function verifyPkce(verifier, challenge, method) {
  if (!verifier) return false;
  if (!method || method === 'plain') return timingSafeMatch(verifier, challenge);
  if (method === 'S256') {
    const digest = crypto.createHash('sha256').update(verifier).digest('base64url');
    return timingSafeMatch(digest, challenge);
  }
  return false;
}

function isAllowedRedirectUri(uri, client) {
  if (!uri) return false;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (client.redirect_uris && client.redirect_uris.length > 0) {
    return client.redirect_uris.includes(uri);
  }
  // Allow Google's OAuth redirect hosts or localhost for testing.
  return (parsed.protocol === 'https:' && (
    parsed.hostname === 'oauth-redirect.googleusercontent.com'
    || parsed.hostname.endsWith('.googleusercontent.com')
    || parsed.hostname === 'gemini.google.com'
  )) || parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderErrorPage(msg) {
  return `<!doctype html><html><body style="font-family:system-ui;max-width:520px;margin:48px auto;padding:24px">
<h2>gemini-bridge OAuth Error</h2><p style="color:#b91c1c">${escapeHtml(msg)}</p></body></html>`;
}

function renderConsentPage({ clientId, redirectUri, state, scope, codeChallenge, codeChallengeMethod, error = '' }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Authorize gemini-bridge</title><link rel="icon" type="image/png" href="/icon-128.png"></head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:32px">
  <div style="max-width:460px;margin:40px auto;background:#1e293b;border:1px solid #334155;border-radius:12px;padding:28px">
    <h2 style="margin-top:0">Authorize gemini-bridge MCP</h2>
    <p style="color:#94a3b8;font-size:14px">Allow this client to inspect local workspaces and orchestrate local coding agents.</p>
    <div style="background:#0f172a;border-radius:8px;padding:12px;font-size:13px;margin:16px 0;word-break:break-all">
      <div><strong>Client:</strong> ${escapeHtml(clientId)}</div>
      <div><strong>Redirect:</strong> ${escapeHtml(redirectUri)}</div>
      <div><strong>Scope:</strong> ${escapeHtml(scope)}</div>
    </div>
    ${error ? `<p style="color:#fca5a5;font-size:14px">${escapeHtml(error)}</p>` : ''}
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(state)}">
      <input type="hidden" name="scope" value="${escapeHtml(scope)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
      <label style="display:block;font-size:14px;margin-bottom:8px">Approval Passcode (from <code>.gemini-bridge/auth-state.json</code>)</label>
      <input type="password" name="passcode" required autofocus style="width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#f8fafc;margin-bottom:16px">
      <button type="submit" style="width:100%;padding:12px;border:none;border-radius:8px;background:#3b82f6;color:white;font-weight:600;cursor:pointer">Approve & Connect</button>
    </form>
  </div>
</body>
</html>`;
}
