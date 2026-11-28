import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { HttpError, safeResolve, getStateDir, audit, truncateTail } from './config.mjs';
import { getGitFeedback, killProcessTree } from './tools-shell.mjs';

const tasks = new Map();
const MAX_TASKS = 50;

let cachedCodexExe = null;

function resolveCodexBinary(cfg) {
  const configured = cfg.agents?.codex?.executable;
  if (configured && fs.existsSync(configured)) return configured;
  if (cachedCodexExe && fs.existsSync(cachedCodexExe)) return cachedCodexExe;

  if (process.platform === 'win32') {
    const where = spawnSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true });
    if (where.status === 0 && where.stdout) {
      const first = where.stdout.split(/\r?\n/).find((l) => l.trim());
      if (first && fs.existsSync(first.trim())) {
        cachedCodexExe = first.trim();
        return cachedCodexExe;
      }
    }
    // WindowsApps blocks readdirSync (EPERM), so resolve via Appx package metadata.
    const ps = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    const installDir = (ps.stdout || '').trim();
    if (installDir) {
      const candidate = path.join(installDir, 'app', 'resources', 'codex.exe');
      if (fs.existsSync(candidate)) {
        cachedCodexExe = candidate;
        return cachedCodexExe;
      }
    }
  } else {
    const which = spawnSync('which', ['codex'], { encoding: 'utf8' });
    if (which.status === 0 && which.stdout.trim()) {
      cachedCodexExe = which.stdout.trim();
      return cachedCodexExe;
    }
  }
  return null;
}

/** Read only non-sensitive display metadata from ~/.codex/config.toml. */
function readCodexSafeSummary() {
  const cfgPath = path.join(os.homedir(), '.codex', 'config.toml');
  try {
    const text = fs.readFileSync(cfgPath, 'utf8');
    const pick = (key) => {
      const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, 'm').exec(text);
      return m ? m[1] : null;
    };
    return {
      configPath: cfgPath,
      model: pick('model'),
      model_provider: pick('model_provider'),
      model_reasoning_effort: pick('model_reasoning_effort'),
    };
  } catch {
    return { configPath: cfgPath, present: false };
  }
}

/** Capture lightweight file mtime snapshot for non-git workspaces (capped at 3000 files). */
async function snapshotMtimes(dir, cfg) {
  const map = new Map();
  let count = 0;
  async function walk(cur, depth) {
    if (depth > 8 || count >= 3000) return;
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (count >= 3000) break;
      const low = e.name.toLowerCase();
      if ((cfg.denySegments || []).some((s) => s.toLowerCase() === low)) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = await fsp.stat(full);
          map.set(path.relative(dir, full).split(path.sep).join('/'), st.mtimeMs);
          count++;
        } catch { /* ignore */ }
      }
    }
  }
  await walk(dir, 0);
  return map;
}

async function diffMtimeSnapshots(before, dir, cfg) {
  if (!before) return null;
  const after = await snapshotMtimes(dir, cfg);
  const created = [];
  const modified = [];
  const deleted = [];
  for (const [rel, mtime] of after) {
    if (!before.has(rel)) created.push(rel);
    else if (before.get(rel) !== mtime) modified.push(rel);
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) deleted.push(rel);
  }
  return { created, modified, deleted };
}

function parseCodexEvent(line, task) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }

  if (ev.type === 'thread.started' && ev.thread_id) {
    task.sessionId = ev.thread_id;
    return;
  }
  if (ev.session_id && !task.sessionId) {
    task.sessionId = ev.session_id;
  }
  if (ev.type === 'error' && ev.message) {
    task.events.push(`[error] ${ev.message}`);
    return;
  }
  if (ev.type === 'turn.failed' && ev.error?.message) {
    task.events.push(`[turn.failed] ${ev.error.message}`);
    return;
  }
  if (ev.type === 'item.completed' && ev.item) {
    const it = ev.item;
    if (it.type === 'agent_message' && it.text) {
      task.lastMessage = it.text;
      task.events.push(`[message] ${it.text.slice(0, 400)}`);
    } else if (it.type === 'command_execution') {
      const cmd = it.command || '';
      const code = it.exit_code ?? '';
      task.events.push(`[cmd exit=${code}] ${cmd.slice(0, 200)}`);
    } else if (it.type === 'file_change' && Array.isArray(it.changes)) {
      for (const c of it.changes) {
        task.events.push(`[file ${c.kind || 'edit'}] ${c.path}`);
      }
    }
  }
}

const ADAPTERS = {
  codex: {
    name: 'codex',
    description: 'Local OpenAI Codex CLI (uses existing ~/.codex/config.toml & cc-switch provider).',
    inspect(cfg) {
      const exe = resolveCodexBinary(cfg);
      const summary = readCodexSafeSummary();
      return {
        name: 'codex',
        enabled: cfg.agents?.codex?.enabled !== false,
        available: Boolean(exe),
        executable: exe,
        defaultSandbox: cfg.agents?.codex?.defaultSandbox || 'workspace-write',
        configSummary: summary,
      };
    },
    buildCommand({ cfg, workspace, sandbox, model, sessionId, lastMsgFile }) {
      const exe = resolveCodexBinary(cfg);
      if (!exe) {
        throw new HttpError(503, 'codex executable not found; install @openai/codex or set agents.codex.executable in config.json');
      }
      const args = ['exec'];
      if (sessionId) {
        args.push('resume', '--json', '--skip-git-repo-check', '-o', lastMsgFile);
        if (model) args.push('-m', model);
        args.push(sessionId, '-');
      } else {
        args.push(
          '--json',
          '-s', sandbox || cfg.agents?.codex?.defaultSandbox || 'workspace-write',
          '-C', workspace,
          '--skip-git-repo-check',
          '-o', lastMsgFile,
        );
        if (model) args.push('-m', model);
        args.push('-');
      }
      return { exe, args };
    },
  },
};

function pruneTasks() {
  if (tasks.size <= MAX_TASKS) return;
  const finished = [...tasks.values()]
    .filter((t) => t.status !== 'running')
    .sort((a, b) => a.startedAt - b.startedAt);
  while (tasks.size > MAX_TASKS && finished.length) {
    tasks.delete(finished.shift().id);
  }
}

async function launchAgentTask({ agentName, workspace, prompt, sandbox, model, sessionId, waitMs, cfg }) {
  const adapter = ADAPTERS[agentName];
  if (!adapter) {
    throw new HttpError(400, `unknown agent "${agentName}". Available: ${Object.keys(ADAPTERS).join(', ')}`);
  }
  const { real: dir } = safeResolve(workspace, cfg);
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw new HttpError(400, `workspace is not a directory: ${dir}`);

  pruneTasks();
  const id = `${agentName}-${crypto.randomBytes(5).toString('hex')}`;
  const taskDir = path.join(getStateDir(cfg), 'tasks');
  await fsp.mkdir(taskDir, { recursive: true });
  const lastMsgFile = path.join(taskDir, `${id}.last.txt`);

  const { exe, args } = adapter.buildCommand({
    cfg, workspace: dir, sandbox, model, sessionId, lastMsgFile,
  });

  // Track changes even if workspace is not yet a git repository.
  const gitCheck = getGitFeedback(dir, { includeDiff: false });
  const beforeMtimes = gitCheck.isGitRepo ? null : await snapshotMtimes(dir, cfg);

  const task = {
    id,
    agent: agentName,
    workspace: dir,
    promptPreview: prompt.slice(0, 200),
    sandbox: sandbox || cfg.agents?.[agentName]?.defaultSandbox || 'workspace-write',
    sessionId: sessionId || null,
    status: 'running',
    exitCode: null,
    startedAt: Date.now(),
    finishedAt: null,
    lastMessage: '',
    events: [],
    stderr: '',
    lastMsgFile,
    beforeMtimes,
    isGitRepo: gitCheck.isGitRepo,
    child: null,
  };
  tasks.set(id, task);

  const child = spawn(exe, args, {
    cwd: dir,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  task.child = child;
  child.stdin.write(prompt, 'utf8');
  child.stdin.end();

  let stdoutBuf = '';
  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line) parseCodexEvent(line, task);
    }
  });
  child.stderr.on('data', (chunk) => {
    task.stderr = (task.stderr + chunk.toString('utf8')).slice(-cfg.maxOutputBytes);
  });

  const donePromise = new Promise((resolve) => {
    child.on('exit', async (code) => {
      if (stdoutBuf.trim()) parseCodexEvent(stdoutBuf.trim(), task);
      try {
        const msg = await fsp.readFile(lastMsgFile, 'utf8');
        if (msg.trim()) task.lastMessage = msg.trim();
      } catch { /* last message file optional */ }
      if (task.status === 'running') {
        task.status = code === 0 ? 'completed' : 'failed';
      }
      task.exitCode = code;
      task.finishedAt = Date.now();
      resolve();
    });
    child.on('error', (err) => {
      task.status = 'failed';
      task.stderr += `\n${err.message}`;
      task.finishedAt = Date.now();
      resolve();
    });
  });

  audit(cfg, {
    event: sessionId ? 'agent_resume' : 'agent_run',
    agent: agentName, taskId: id, workspace: dir, sandbox: task.sandbox, sessionId: sessionId || null,
  });

  const effectiveWait = Math.min(Math.max(0, waitMs ?? cfg.syncWaitMs ?? 15000), 45000);
  if (effectiveWait > 0) {
    await Promise.race([donePromise, new Promise((r) => setTimeout(r, effectiveWait))]);
  }
  return formatTaskFeedback(task, cfg, { includeDiff: true });
}

async function formatTaskFeedback(task, cfg, { includeDiff = true } = {}) {
  const out = {
    task_id: task.id,
    agent: task.agent,
    workspace: task.workspace,
    status: task.status,
    session_id: task.sessionId,
    exit_code: task.exitCode,
    elapsed_ms: (task.finishedAt || Date.now()) - task.startedAt,
    last_message: task.lastMessage || null,
    recent_events: task.events.slice(-30),
    stderr: task.stderr ? truncateTail(task.stderr, 8192) : '',
  };

  if (task.status !== 'running') {
    if (task.isGitRepo) {
      out.git = getGitFeedback(task.workspace, { includeDiff });
    } else if (task.beforeMtimes) {
      out.file_changes = await diffMtimeSnapshots(task.beforeMtimes, task.workspace, cfg);
    }
  } else {
    out.hint = 'Task is still running in the background. Call agent_status with this task_id to get progress and diff feedback.';
  }
  return out;
}

export function getAgentTools() {
  return [
    {
      name: 'agent_list',
      description: 'List local coding agents available through gemini-bridge (e.g. codex) and their active non-secret config.',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, cfg) => ({
        agents: Object.values(ADAPTERS).map((a) => a.inspect(cfg)),
      }),
    },
    {
      name: 'agent_run',
      description: 'Dispatch a coding or heavy implementation task to a local agent (default: codex) in an allowed workspace. IMPORTANT: Always explore the codebase first (fs_list/fs_read/git_status) and align requirements with the user before calling agent_run, unless the user explicitly asks to execute immediately. Waits briefly and returns task_id or completed diff feedback.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent adapter name (default: codex).' },
          workspace: { type: 'string', description: 'Local project directory inside allowedRoots.' },
          prompt: { type: 'string', description: 'Clear task prompt/spec for the agent.' },
          sandbox: {
            type: 'string',
            enum: ['workspace-write', 'read-only', 'danger-full-access'],
            description: 'Sandbox policy (default: workspace-write).',
          },
          model: { type: 'string', description: 'Optional model override; omit to use cc-switch / ~/.codex/config.toml default.' },
          wait_ms: { type: 'integer', description: 'Sync wait ms before returning task_id (default 15000, 0 = immediate async).' },
        },
        required: ['workspace', 'prompt'],
      },
      handler: async (args, cfg) => launchAgentTask({
        agentName: args.agent || 'codex',
        workspace: args.workspace,
        prompt: args.prompt,
        sandbox: args.sandbox,
        model: args.model,
        waitMs: args.wait_ms,
        cfg,
      }),
    },
    {
      name: 'agent_status',
      description: 'Poll an agent task until completed and collect full feedback: status, session_id (for agent_resume), last_message summary, recent events, and git diff / file_changes. Always review this output and summarize it clearly for the user.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          include_diff: { type: 'boolean', description: 'Include git diff in completed feedback (default true).' },
        },
        required: ['task_id'],
      },
      handler: async (args, cfg) => {
        const task = tasks.get(args.task_id);
        if (!task) throw new HttpError(404, `unknown task_id: ${args.task_id}`);
        return formatTaskFeedback(task, cfg, { includeDiff: args.include_diff !== false });
      },
    },
    {
      name: 'agent_resume',
      description: 'Continue an existing agent session_id with follow-up instructions or fixes.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent adapter name (default: codex).' },
          session_id: { type: 'string', description: 'session_id returned by a previous agent_run/agent_status call.' },
          workspace: { type: 'string', description: 'Same workspace directory.' },
          prompt: { type: 'string', description: 'Follow-up prompt or correction instructions.' },
          wait_ms: { type: 'integer' },
        },
        required: ['session_id', 'workspace', 'prompt'],
      },
      handler: async (args, cfg) => launchAgentTask({
        agentName: args.agent || 'codex',
        workspace: args.workspace,
        prompt: args.prompt,
        sessionId: args.session_id,
        waitMs: args.wait_ms,
        cfg,
      }),
    },
    {
      name: 'agent_stop',
      description: 'Stop a running agent task and terminate its process tree.',
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
      },
      handler: async (args, cfg) => {
        const task = tasks.get(args.task_id);
        if (!task) throw new HttpError(404, `unknown task_id: ${args.task_id}`);
        if (task.status === 'running' && task.child?.pid) {
          task.status = 'stopped';
          killProcessTree(task.child.pid);
          audit(cfg, { event: 'agent_stop', taskId: task.id, agent: task.agent });
        }
        return formatTaskFeedback(task, cfg, { includeDiff: false });
      },
    },
  ];
}
