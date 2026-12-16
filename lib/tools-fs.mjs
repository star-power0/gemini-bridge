import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  HttpError, safeResolve, audit, backupFile, trashPathFor, lineDiff, globToRegExp,
} from './config.mjs';

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

function shouldSkipName(name, cfg) {
  const low = name.toLowerCase();
  if ((cfg.denySegments || []).some((s) => s.toLowerCase() === low)) return true;
  if ((cfg.denyNames || []).some((n) => n.toLowerCase() === low)) return true;
  return (cfg.denyPatterns || []).some((p) => new RegExp(p, 'i').test(name));
}

async function walkFiles(dir, cfg, depth, onFile, maxDepth = 12) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (shouldSkipName(e.name, cfg)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walkFiles(full, cfg, depth + 1, onFile, maxDepth);
    } else if (e.isFile()) {
      await onFile(full);
    }
  }
}

export function getFsTools({ onDirectChange } = {}) {
  return [
    {
      name: 'fs_list',
      title: 'List directory',
      description: 'List files and subdirectories inside an allowed local path.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path or path relative to primary workspace root.' },
          depth: { type: 'integer', description: 'Optional recursion depth (1 = immediate children, max 3). Default 1.' },
        },
        required: ['path'],
      },
      handler: async (args, cfg) => {
        const { real, root } = safeResolve(args.path, cfg);
        const maxDepth = Math.min(Math.max(1, Number(args.depth) || 1), 3);
        const items = [];
        async function scan(dir, d) {
          if (items.length >= cfg.maxListEntries) return;
          const entries = await fsp.readdir(dir, { withFileTypes: true });
          for (const e of entries) {
            if (items.length >= cfg.maxListEntries) break;
            if (shouldSkipName(e.name, cfg)) continue;
            const full = path.join(dir, e.name);
            let size = null;
            if (e.isFile()) {
              try { size = fs.statSync(full).size; } catch { /* ignore */ }
            }
            items.push({
              path: path.relative(real, full).split(path.sep).join('/'),
              type: e.isDirectory() ? 'dir' : 'file',
              size,
            });
            if (e.isDirectory() && d < maxDepth) await scan(full, d + 1);
          }
        }
        await scan(real, 1);
        audit(cfg, { event: 'fs_list', path: real, count: items.length });
        return { root, path: real, count: items.length, truncated: items.length >= cfg.maxListEntries, entries: items };
      },
    },
    {
      name: 'fs_read',
      title: 'Read file',
      description: 'Read a text file with optional 1-based line range pagination (start_line, limit).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start_line: { type: 'integer', description: '1-based starting line number (default 1).' },
          limit: { type: 'integer', description: 'Maximum lines to return (default 200, max 1000).' },
        },
        required: ['path'],
      },
      handler: async (args, cfg) => {
        const { real, root } = safeResolve(args.path, cfg);
        const st = await fsp.stat(real).catch(() => null);
        if (!st || !st.isFile()) throw new HttpError(400, `not a file: ${real}`);
        if (st.size > cfg.maxReadBytes) throw new HttpError(413, `file exceeds maxReadBytes (${st.size} > ${cfg.maxReadBytes})`);
        const content = await fsp.readFile(real, 'utf8');
        const lines = content.split(/\r?\n/);
        const start = Math.max(1, Number(args.start_line) || 1);
        const limit = Math.min(Math.max(1, Number(args.limit) || 200), 1000);
        const slice = lines.slice(start - 1, start - 1 + limit);
        audit(cfg, { event: 'fs_read', path: real, bytes: st.size, start, limit });
        return {
          root, path: real, bytes: st.size,
          start_line: start, limit, total_lines: lines.length,
          truncated: start - 1 + limit < lines.length,
          content: slice.map((l, idx) => `${start + idx}: ${l}`).join('\n'),
        };
      },
    },
    {
      name: 'fs_stat',
      title: 'File metadata',
      description: 'Get file or directory metadata (exists, type, size, mtime).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, cfg) => {
        const { real, root } = safeResolve(args.path, cfg);
        const st = await fsp.stat(real).catch(() => null);
        if (!st) return { root, path: real, exists: false };
        return {
          root, path: real, exists: true,
          isFile: st.isFile(), isDirectory: st.isDirectory(),
          size: st.size, mtime: st.mtime.toISOString(),
        };
      },
    },
    {
      name: 'fs_glob',
      title: 'Find files',
      description: 'Find files matching a glob pattern (e.g. **/*.ts, src/*.py) inside a directory.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          pattern: { type: 'string' },
          limit: { type: 'integer', description: 'Max files to return (default 100, max 500).' },
        },
        required: ['path', 'pattern'],
      },
      handler: async (args, cfg) => {
        const { real, root } = safeResolve(args.path, cfg);
        const rx = globToRegExp(args.pattern);
        const limit = Math.min(Math.max(1, Number(args.limit) || 100), 500);
        const matches = [];
        await walkFiles(real, cfg, 0, async (full) => {
          if (matches.length >= limit) return;
          const rel = path.relative(real, full).split(path.sep).join('/');
          if (rx.test(rel)) matches.push(rel);
        });
        audit(cfg, { event: 'fs_glob', path: real, pattern: args.pattern, count: matches.length });
        return { root, path: real, pattern: args.pattern, count: matches.length, matches };
      },
    },
    {
      name: 'fs_search',
      title: 'Search file contents',
      description: 'Search text across files (literal substring by default, or regex=true).',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          query: { type: 'string' },
          regex: { type: 'boolean' },
          pattern: { type: 'string', description: 'Optional filename glob filter.' },
          limit: { type: 'integer', description: 'Max matching lines (default 50, max 200).' },
        },
        required: ['path', 'query'],
      },
      handler: async (args, cfg) => {
        const { real, root } = safeResolve(args.path, cfg);
        const rx = args.regex ? new RegExp(args.query, 'i') : null;
        const needle = args.query.toLowerCase();
        const fileRx = args.pattern ? globToRegExp(args.pattern) : null;
        const limit = Math.min(Math.max(1, Number(args.limit) || 50), 200);
        const hits = [];

        await walkFiles(real, cfg, 0, async (full) => {
          if (hits.length >= limit) return;
          const rel = path.relative(real, full).split(path.sep).join('/');
          if (fileRx && !fileRx.test(rel)) return;
          try {
            const st = await fsp.stat(full);
            if (st.size > cfg.maxReadBytes) return;
            const buf = await fsp.readFile(full);
            if (buf.includes(0)) return; // Skip binary files.
            const lines = buf.toString('utf8').split(/\r?\n/);
            for (let i = 0; i < lines.length && hits.length < limit; i++) {
              const line = lines[i];
              const ok = rx ? rx.test(line) : line.toLowerCase().includes(needle);
              if (ok) hits.push({ file: rel, line: i + 1, text: line.slice(0, 300) });
            }
          } catch { /* ignore unreadable files */ }
        });
        audit(cfg, { event: 'fs_search', path: real, query: args.query, count: hits.length });
        return { root, path: real, count: hits.length, hits };
      },
    },
    {
      name: 'fs_write',
      title: 'Write file',
      description: 'Create or overwrite a text file (automatically backs up existing file and returns diff).',
      annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
      handler: async (args, cfg) => {
        const { real } = safeResolve(args.path, cfg);
        const bytes = Buffer.byteLength(args.content, 'utf8');
        if (bytes > cfg.maxWriteBytes) throw new HttpError(413, `content exceeds maxWriteBytes (${bytes})`);
        const prev = await fsp.readFile(real, 'utf8').catch(() => null);
        let backup = null;
        if (prev !== null) backup = await backupFile(real, cfg);
        await fsp.mkdir(path.dirname(real), { recursive: true });
        await fsp.writeFile(real, args.content, 'utf8');
        audit(cfg, { event: 'fs_write', path: real, bytes, existed: prev !== null, backup });
        onDirectChange?.({
          action: 'fs_write',
          path: real,
          kind: prev === null ? 'A' : 'M',
          oldText: prev || '',
          newText: args.content,
          backup,
        }, cfg);
        return { ok: true, path: real, bytes, existed: prev !== null, backup, diff: lineDiff(prev || '', args.content) };
      },
    },
    {
      name: 'fs_edit',
      title: 'Edit file',
      description: 'Replace exact string in an existing file (requires unique match unless replace_all=true).',
      annotations: WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
      handler: async (args, cfg) => {
        const { real } = safeResolve(args.path, cfg);
        if (!args.old_string) throw new HttpError(400, 'old_string must be non-empty');
        const prev = await fsp.readFile(real, 'utf8').catch(() => null);
        if (prev === null) throw new HttpError(404, `file does not exist: ${real}`);
        const count = prev.split(args.old_string).length - 1;
        if (count === 0) throw new HttpError(400, 'old_string not found in file');
        if (count > 1 && !args.replace_all) {
          throw new HttpError(400, `old_string matched ${count} times; provide more context or set replace_all=true`);
        }
        const next = args.replace_all
          ? prev.split(args.old_string).join(args.new_string)
          : prev.replace(args.old_string, args.new_string);
        const backup = await backupFile(real, cfg);
        await fsp.writeFile(real, next, 'utf8');
        audit(cfg, { event: 'fs_edit', path: real, replacements: args.replace_all ? count : 1, backup });
        onDirectChange?.({
          action: 'fs_edit',
          path: real,
          kind: 'M',
          oldText: prev,
          newText: next,
          backup,
        }, cfg);
        return {
          ok: true, path: real, replacements: args.replace_all ? count : 1, backup,
          diff: lineDiff(prev, next),
        };
      },
    },
    {
      name: 'fs_mkdir',
      title: 'Create directory',
      description: 'Create a directory (recursive).',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, cfg) => {
        const { real } = safeResolve(args.path, cfg);
        await fsp.mkdir(real, { recursive: true });
        audit(cfg, { event: 'fs_mkdir', path: real });
        return { ok: true, path: real };
      },
    },
    {
      name: 'fs_move',
      title: 'Move path',
      description: 'Move or rename a file or directory within allowedRoots.',
      annotations: WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          src: { type: 'string' },
          dst: { type: 'string' },
          overwrite: { type: 'boolean' },
        },
        required: ['src', 'dst'],
      },
      handler: async (args, cfg) => {
        const { real: src } = safeResolve(args.src, cfg);
        const { real: dst } = safeResolve(args.dst, cfg);
        if (src === dst) throw new HttpError(400, 'src and dst are identical');
        const dstExists = await fsp.stat(dst).then(() => true).catch(() => false);
        if (dstExists && !args.overwrite) throw new HttpError(400, `dst exists (set overwrite=true): ${dst}`);
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        await fsp.rename(src, dst);
        audit(cfg, { event: 'fs_move', src, dst });
        onDirectChange?.({ action: 'fs_move', path: src, dst, kind: 'R' }, cfg);
        return { ok: true, src, dst };
      },
    },
    {
      name: 'fs_delete',
      title: 'Delete path',
      description: 'Soft-delete a file or directory by moving it into .gemini-bridge/trash (recoverable).',
      annotations: WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, cfg) => {
        const { real } = safeResolve(args.path, cfg);
        const st = await fsp.stat(real).catch(() => null);
        if (!st) throw new HttpError(404, `path not found: ${real}`);
        let prev = '';
        if (st.isFile() && st.size <= 256 * 1024) {
          const buf = await fsp.readFile(real).catch(() => null);
          if (buf && !buf.includes(0)) prev = buf.toString('utf8');
        }
        const trash = trashPathFor(real, cfg);
        await fsp.mkdir(path.dirname(trash), { recursive: true });
        await fsp.rename(real, trash);
        audit(cfg, { event: 'fs_delete', path: real, trash });
        onDirectChange?.({
          action: 'fs_delete',
          path: real,
          kind: 'D',
          oldText: prev,
          newText: '',
          trash,
        }, cfg);
        return { ok: true, path: real, trash };
      },
    },
  ];
}
