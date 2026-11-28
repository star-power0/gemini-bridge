import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(HERE, '..');
export const CONFIG_PATH = path.join(ROOT_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  port: 8788,
  publicBaseUrl: '',
  allowedRoots: [],
  denyNames: [
    '.env', '.env.local', '.env.production', '.npmrc', '.netrc',
    '.git-credentials', 'id_rsa', 'id_ed25519', 'id_ecdsa',
    'credentials.json', 'service-account.json',
  ],
  denyPatterns: [
    '\\.(pem|key|pfx|p12|jks|keystore|ppk)$',
    '(^|[._-])(secret|secrets|credential|credentials|apikey|api-key|passwd|password)([._-]|$)',
  ],
  denySegments: ['.ssh', '.aws', '.gnupg', '.azure', '.kube', 'node_modules', '.git'],
  denyPrefixes: ['config.json', '.gemini-bridge', '.muse-fileapi'],
  maxReadBytes: 2 * 1024 * 1024,
  maxWriteBytes: 1024 * 1024,
  maxListEntries: 500,
  maxOutputBytes: 64 * 1024,
  syncWaitMs: 15000,
  shellTimeoutMs: 120000,
  stateDir: '.gemini-bridge',
  agents: {
    codex: {
      enabled: true,
      executable: '',
      defaultSandbox: 'workspace-write',
    },
  },
};

let cfgCache = null;
let cfgMtime = 0;

/** Load config.json, auto-reloading when modified on disk. */
export function loadConfig({ force = false } = {}) {
  let mtime = 0;
  try {
    mtime = fs.statSync(CONFIG_PATH).mtimeMs;
  } catch {
    const seeded = { ...DEFAULT_CONFIG };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(seeded, null, 2));
    cfgCache = seeded;
    cfgMtime = fs.statSync(CONFIG_PATH).mtimeMs;
    return cfgCache;
  }
  if (!force && cfgCache && mtime === cfgMtime) return cfgCache;
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  cfgCache = {
    ...DEFAULT_CONFIG,
    ...raw,
    agents: { ...DEFAULT_CONFIG.agents, ...(raw.agents || {}) },
  };
  cfgMtime = mtime;
  return cfgCache;
}

export function getStateDir(cfg) {
  return path.resolve(ROOT_DIR, cfg.stateDir || '.gemini-bridge');
}

/** Resolve symlinks for the nearest existing ancestor, then re-append tail segments. */
export function realResolve(abs) {
  let cur = abs;
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInside(child, parent) {
  const a = process.platform === 'win32' ? child.toLowerCase() : child;
  const b = process.platform === 'win32' ? parent.toLowerCase() : parent;
  const rel = path.relative(b, a);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied file or workspace path and verify it falls inside allowedRoots
 * without hitting any sensitive file or self-protection deny rules.
 */
export function safeResolve(input, cfg) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, 'path is required');
  }
  const roots = (cfg.allowedRoots || []).map((r) => realResolve(path.resolve(r)));
  if (roots.length === 0) {
    throw new HttpError(503, 'no allowedRoots configured in config.json');
  }

  const trimmed = input.trim();
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(roots[0], trimmed);
  const real = realResolve(abs);

  const root = roots.find((r) => isInside(real, r));
  if (!root) {
    throw new HttpError(403, `path "${abs}" is outside configured allowedRoots`, {
      allowedRoots: cfg.allowedRoots,
    });
  }

  const rel = path.relative(root, real);
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if ((cfg.denySegments || []).some((d) => seg.toLowerCase() === d.toLowerCase())) {
      throw new HttpError(403, `path segment "${seg}" is denied`);
    }
  }

  const base = path.basename(real);
  if ((cfg.denyNames || []).some((n) => base.toLowerCase() === n.toLowerCase())) {
    throw new HttpError(403, `filename "${base}" is denied`);
  }
  for (const p of cfg.denyPatterns || []) {
    if (new RegExp(p, 'i').test(base)) {
      throw new HttpError(403, `filename "${base}" matches a denied pattern`);
    }
  }

  // Prevent reading or mutating gemini-bridge's own config, credentials, backups, or audit logs.
  const bridgeReal = realResolve(ROOT_DIR);
  if (isInside(real, bridgeReal)) {
    const norm = path.relative(bridgeReal, real).split(/[\\/]+/).filter(Boolean).join('/');
    for (const prefix of cfg.denyPrefixes || []) {
      const p = prefix.split(/[\\/]+/).filter(Boolean).join('/');
      if (norm === p || norm.startsWith(p + '/')) {
        throw new HttpError(403, `"${norm}" is protected bridge state and cannot be accessed`);
      }
    }
  }

  return { real, root };
}

/**
 * Resolve a local file/directory path (optionally with :line[:col] suffix) inside allowedRoots
 * for local-only Explorer reveal, falling back to the nearest existing ancestor if deleted.
 */
export function resolveRevealTarget(input, workspace, cfg) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, 'path is required');
  }
  const roots = (cfg.allowedRoots || []).map((r) => realResolve(path.resolve(r)));
  if (roots.length === 0) {
    throw new HttpError(503, 'no allowedRoots configured in config.json');
  }

  let cleaned = input.trim().replace(/^file:\/\//i, '');
  if (process.platform === 'win32') {
    cleaned = cleaned.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  }
  cleaned = cleaned.replace(/:(\d+)(:\d+)?$/, '');

  let baseDir = roots[0];
  if (typeof workspace === 'string' && workspace.trim()) {
    const wsReal = realResolve(path.resolve(workspace.trim()));
    if (roots.some((r) => isInside(wsReal, r))) {
      baseDir = wsReal;
    }
  }

  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(baseDir, cleaned);
  const real = realResolve(abs);
  const root = roots.find((r) => isInside(real, r));
  if (!root) {
    throw new HttpError(403, `path "${abs}" is outside configured allowedRoots`);
  }

  let cur = real;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur || !isInside(parent, root)) {
      throw new HttpError(404, `path not found: ${real}`);
    }
    cur = parent;
  }

  const stat = fs.statSync(cur);
  return {
    target: cur,
    isDirectory: stat.isDirectory(),
    exactExists: cur === real,
  };
}

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function audit(cfg, event) {
  try {
    const file = path.join(getStateDir(cfg), 'audit.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n');
  } catch {
    /* auditing must never break a request */
  }
}

export async function backupFile(realPath, cfg) {
  const backupDir = path.join(getStateDir(cfg), 'backups');
  await fsp.mkdir(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeName = realPath.replace(/[:\\/]/g, '_');
  const dst = path.join(backupDir, `${stamp}__${safeName}`);
  await fsp.copyFile(realPath, dst);
  return dst;
}

export function trashPathFor(realPath, cfg) {
  const trashDir = path.join(getStateDir(cfg), 'trash');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeName = realPath.replace(/[:\\/]/g, '_');
  return path.join(trashDir, `${stamp}__${safeName}`);
}

export function lineDiff(oldText, newText, maxLines = 120) {
  const a = oldText ? oldText.split(/\r?\n/) : [];
  const b = newText ? newText.split(/\r?\n/) : [];
  const out = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n && out.length < maxLines; i++) {
    if (a[i] !== b[i]) {
      if (a[i] !== undefined) out.push(`- ${a[i]}`);
      if (b[i] !== undefined) out.push(`+ ${b[i]}`);
    }
  }
  return {
    changed: out.length > 0,
    lines: out,
    truncated: out.length >= maxLines,
    oldLines: a.length,
    newLines: b.length,
  };
}

export function globToRegExp(pattern) {
  const norm = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const c = norm[i];
    if (c === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

export function truncateTail(text, maxBytes) {
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  // Slice safely from tail by characters until under maxBytes.
  let out = text.slice(-maxBytes);
  while (Buffer.byteLength(out, 'utf8') > maxBytes) {
    out = out.slice(Math.ceil(out.length * 0.1));
  }
  return '[...truncated earlier output...]\n' + out;
}
