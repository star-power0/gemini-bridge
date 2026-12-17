import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError, ROOT_DIR } from './config.mjs';
import { getFsTools } from './tools-fs.mjs';
import { getShellTools } from './tools-shell.mjs';
import { getAgentTools, recordDirectFileChange, recordDirectCommand, recordToolEvent } from './agents.mjs';

const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
const ICON_128_PATH = path.join(ROOT_DIR, 'chrome-extension', 'icons', 'icon128.png');
const ICON_128_DATA_URI = fs.existsSync(ICON_128_PATH)
  ? `data:image/png;base64,${fs.readFileSync(ICON_128_PATH).toString('base64')}`
  : null;
const SERVER_INFO = { name: 'gemini-bridge', title: 'Gemini Bridge', version: PKG_VERSION };
const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INSTRUCTIONS = [
  'You are connected to gemini-bridge, a local Windows workspace & multi-agent orchestrator.',
  'Follow these rules automatically without asking the user which tools to call:',
  '1) Route smartly (self vs Codex): Handle Q&A, general web search, reading files (fs_list/fs_glob/fs_search/fs_read/git_status), tiny 1-2 line edits (fs_write/fs_edit), and quick commands (shell_run) yourself. Delegate to agent_run(agent="codex") only for multi-file coding, complex debugging, refactors, test suites, local browser/MCP workflows, or when explicitly requested.',
  '2) Wait to completion automatically: After calling agent_run or agent_resume, if status is "running", keep calling agent_status(task_id) (it long-polls up to 45s) until completed or failed. Never stop mid-run to ask the user whether to read the result; live progress is already shown in the user\'s Side Panel.',
  '3) Resume, never restart: If a task you delegated to Codex is not fully done, every later call to Codex about it MUST be agent_resume with that task\'s session_id. Use agent_run only for a genuinely new, unrelated task. When the last run ended with unfinished work, failed checks, or open questions, continue in the same session_id.',
  '4) Report clearly in natural language: Lead with the main conclusion in 1-2 sentences, then list key changes, results, or sources concisely. Speak like a sharp senior engineering partner—plain, accurate, and readable, avoiding raw tool dumps, boilerplate disclaimers, childish slang, or parallel-sentence rhetoric. Use include_details=true / include_diff=true only when deeper evidence is needed.',
].join('\n');

const TOOL_ARG_FIELDS = {
  fs_list: ['path', 'depth'],
  fs_read: ['path', 'start_line', 'limit'],
  fs_stat: ['path'],
  fs_glob: ['path', 'pattern', 'limit'],
  fs_search: ['path', 'query', 'regex', 'pattern', 'limit'],
  fs_write: ['path'],
  fs_edit: ['path', 'replace_all'],
  fs_mkdir: ['path'],
  fs_move: ['src', 'dst', 'overwrite'],
  fs_delete: ['path'],
  git_status: ['workspace'],
  git_diff: ['workspace', 'staged', 'stat_only', 'path'],
  shell_run: ['command', 'cwd', 'wait_ms'],
  shell_status: ['job_id'],
  shell_stop: ['job_id'],
  agent_list: [],
  agent_run: ['agent', 'workspace', 'sandbox', 'model', 'reasoning_effort', 'wait_ms'],
  agent_status: ['task_id', 'wait_ms', 'include_diff', 'include_details'],
  agent_resume: ['agent', 'session_id', 'workspace', 'sandbox', 'model', 'reasoning_effort', 'wait_ms'],
  agent_stop: ['task_id'],
};

function clipArg(value, maxChars) {
  if (typeof value !== 'string') return value;
  return value.length > maxChars ? `${value.slice(0, maxChars - 3)}...` : value;
}

function summarizeToolArgs(name, args = {}) {
  const out = {};
  for (const key of TOOL_ARG_FIELDS[name] || []) {
    if (args[key] === undefined) continue;
    const maxChars = key === 'command' ? 800 : 400;
    out[key] = clipArg(args[key], maxChars);
  }
  if (name === 'fs_write' && typeof args.content === 'string') {
    out.bytes = Buffer.byteLength(args.content, 'utf8');
  }
  if ((name === 'agent_run' || name === 'agent_resume') && typeof args.prompt === 'string') {
    out.prompt_preview = clipArg(args.prompt.replace(/\s+/g, ' '), 180);
  }
  return out;
}

function createProgressEmitter(callback, intervalMs = 500) {
  const pending = [];
  let timer = null;
  let stopped = false;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pending.length) return;
    const batches = [];
    for (const entry of pending.splice(0)) {
      const last = batches[batches.length - 1];
      if (last && last.stream === entry.stream) last.chunk += entry.chunk;
      else batches.push({ ...entry });
    }
    for (const batch of batches) callback(batch);
  };

  const schedule = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, intervalMs);
  };

  return {
    push(progress) {
      if (stopped || !progress?.chunk) return;
      pending.push({
        stream: progress.stream === 'stderr' ? 'stderr' : 'stdout',
        chunk: String(progress.chunk),
      });
      schedule();
    },
    stop() {
      flush();
      stopped = true;
    },
  };
}

export function buildToolRegistry() {
  const all = [
    ...getFsTools({ onDirectChange: recordDirectFileChange }),
    ...getShellTools({ onDirectCommand: recordDirectCommand }),
    ...getAgentTools(),
  ];
  const byName = new Map(all.map((t) => [t.name, t]));
  return { list: all, byName };
}

function rpcOk(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcErr(id, code, message, data) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data ? { data } : {}) } };
}

function buildServerInfo(cfg, baseUrl) {
  const effectiveBaseUrl = String(baseUrl || cfg?.publicBaseUrl || '').trim().replace(/\/+$/, '');
  const icons = [];
  if (effectiveBaseUrl) {
    icons.push(
      { src: `${effectiveBaseUrl}/icon-128.png`, mimeType: 'image/png', sizes: ['128x128'] },
      { src: `${effectiveBaseUrl}/icon-48.png`, mimeType: 'image/png', sizes: ['48x48'] },
    );
  }
  if (ICON_128_DATA_URI) {
    icons.push({ src: ICON_128_DATA_URI, mimeType: 'image/png', sizes: ['128x128'] });
  }
  return {
    ...SERVER_INFO,
    ...(effectiveBaseUrl ? { websiteUrl: effectiveBaseUrl } : {}),
    ...(icons.length ? { icons } : {}),
  };
}

/** Handle a single MCP JSON-RPC message over Streamable HTTP POST. */
export async function handleMcpMessage(msg, registry, cfg, { baseUrl } = {}) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || !msg.method) {
    return { status: 400, body: rpcErr(msg?.id, -32600, 'Invalid JSON-RPC request') };
  }

  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return { status: 202, body: null };
  }

  if (method === 'initialize') {
    const requestedVersion = params?.protocolVersion;
    const protocolVersion = typeof requestedVersion === 'string' && requestedVersion.startsWith('202')
      ? requestedVersion
      : PROTOCOL_VERSION;
    return {
      status: 200,
      body: rpcOk(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: buildServerInfo(cfg, baseUrl),
        instructions: SERVER_INSTRUCTIONS,
      }),
    };
  }

  if (method === 'ping') {
    return { status: 200, body: rpcOk(id, {}) };
  }

  if (method === 'tools/list') {
    return {
      status: 200,
      body: rpcOk(id, {
        tools: registry.list.map(({ name, title, description, inputSchema, annotations }) => ({
          name, title, description, inputSchema, annotations,
        })),
      }),
    };
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const tool = registry.byName.get(name);
    if (!tool) {
      return { status: 200, body: rpcErr(id, -32601, `Unknown tool: ${name}`) };
    }

    const startedAt = Date.now();
    const callId = `tool-${crypto.randomBytes(4).toString('hex')}`;
    const argsSummary = summarizeToolArgs(name, args);
    let startedEmitted = false;
    let targetTaskId = null;
    let progressSeq = 0;
    let deferredCompletion = null;
    let finished = false;

    const emit = (kind, { status, durationMs = Date.now() - startedAt, ...extra }) => {
      recordToolEvent({
        taskId: targetTaskId,
        callId,
        itemId: `${callId}:${kind.slice('tool.'.length)}${extra.sequence ? `:${extra.sequence}` : ''}`,
        kind,
        tool: name,
        title: tool.title || name,
        args: argsSummary,
        status,
        durationMs,
        ...extra,
      }, cfg);
    };

    const emitStarted = (taskId = targetTaskId) => {
      if (startedEmitted) return;
      if (taskId) targetTaskId = taskId;
      startedEmitted = true;
      emit('tool.started', { status: 'running', durationMs: 0 });
    };

    const progressEmitter = createProgressEmitter(({ stream, chunk }) => {
      progressSeq += 1;
      emit('tool.progress', {
        status: 'running',
        stream,
        chunk,
        sequence: progressSeq,
      });
    });

    const finish = (kind, extra) => {
      if (finished) return;
      progressEmitter.stop();
      finished = true;
      emit(kind, extra);
    };

    const ctx = {
      onProgress(progress) {
        progressEmitter.push(progress);
      },
      onTaskCreated(task) {
        targetTaskId = task?.id || null;
        emitStarted(targetTaskId);
      },
      deferCompletion(promise) {
        deferredCompletion = promise;
      },
    };

    if (name !== 'agent_run' && name !== 'agent_resume') emitStarted();

    try {
      const result = await tool.handler(args, cfg, ctx);
      if (!startedEmitted) emitStarted();
      if (deferredCompletion) {
        Promise.resolve(deferredCompletion).then((outcome) => {
          if (outcome?.ok === false) {
            finish('tool.failed', {
              status: 'failed',
              error: outcome.error || 'tool failed',
              exitCode: outcome.exitCode ?? null,
            });
          } else {
            finish('tool.completed', {
              status: 'completed',
              exitCode: outcome?.exitCode ?? null,
            });
          }
        }, (err) => {
          finish('tool.failed', {
            status: 'failed',
            error: String(err?.message || err),
          });
        });
      } else {
        finish('tool.completed', { status: 'completed' });
      }
      return {
        status: 200,
        body: rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        }),
      };
    } catch (err) {
      const payload = err instanceof HttpError
        ? { error: err.message, status: err.status, ...err.extra }
        : { error: String(err?.message || err) };
      if (!startedEmitted) emitStarted();
      finish('tool.failed', { status: 'failed', error: payload.error });
      return {
        status: 200,
        body: rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          isError: true,
        }),
      };
    }
  }

  if (isNotification) return { status: 202, body: null };
  return { status: 200, body: rpcErr(id, -32601, `Method not found: ${method}`) };
}
