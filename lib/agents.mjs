import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { HttpError, safeResolve, realResolve, isInside, getStateDir, audit, truncateTail, unifiedFileDiff } from './config.mjs';
import { getGitFeedback, killProcessTree } from './tools-shell.mjs';

const tasks = new Map();
const MAX_TASKS = 50;
const subscribers = new Set();
export const DEFAULT_MODEL = 'gpt-6.1-sol';
let uiDefaults = { model: DEFAULT_MODEL, reasoningEffort: null };

function taskRecordPath(taskId, cfg) {
  return path.join(getStateDir(cfg), 'tasks', `${taskId}.json`);
}

function taskActivityTime(task) {
  return task.updatedAt || task.finishedAt || task.startedAt;
}

function persistTask(task, cfg) {
  try {
    const dir = path.join(getStateDir(cfg), 'tasks');
    fs.mkdirSync(dir, { recursive: true });
    const data = {
      id: task.id,
      agent: task.agent,
      ...(task.source ? { source: task.source } : {}),
      workspace: task.workspace,
      prompt: task.prompt,
      promptPreview: task.promptPreview,
      sandbox: task.sandbox,
      model: task.model,
      reasoningEffort: task.reasoningEffort,
      sessionId: task.sessionId,
      status: task.status,
      exitCode: task.exitCode,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      updatedAt: task.updatedAt,
      lastMessage: task.lastMessage,
      events: task.events,
      timeline: task.timeline,
      commandsCount: task.commandsCount,
      failedCommandsCount: task.failedCommandsCount,
      filesTouched: [...task.filesTouched],
      usage: task.usage,
      stderr: task.stderr,
      isGitRepo: task.isGitRepo,
      completedGit: task.completedGit,
      completedFileChanges: task.completedFileChanges,
      ...(task.directDiffs ? { directDiffs: task.directDiffs } : {}),
      ...(task.directKinds ? { directKinds: task.directKinds } : {}),
    };
    fs.writeFileSync(taskRecordPath(task.id, cfg), JSON.stringify(data));
  } catch { /* persistence must never break execution */ }
}

/** Restore recent task records from disk so follow-up inspection survives restarts. */
export function loadPersistedTasks(cfg) {
  const dir = path.join(getStateDir(cfg), 'tasks');
  let files = [];
  try {
    files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => path.join(dir, f));
  } catch {
    return;
  }
  const loaded = [];
  for (const file of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw?.id) continue;
      if (raw.status === 'running') raw.status = 'interrupted';
      raw.filesTouched = new Set(Array.isArray(raw.filesTouched) ? raw.filesTouched : []);
      raw.timeline ||= [];
      if (!raw.updatedAt) {
        raw.updatedAt = raw.timeline.reduce((latest, item) => {
          const numeric = Number(item?.ts);
          const ts = Number.isFinite(numeric) ? numeric : Date.parse(item?.ts) || 0;
          return Math.max(latest, ts);
        }, Math.max(raw.startedAt || 0, raw.finishedAt || 0));
      }
      raw.events ||= [];
      raw.directDiffs ||= {};
      raw.directKinds ||= {};
      raw.child = null;
      loaded.push(raw);
    } catch { /* skip corrupt record */ }
  }
  const recent = loaded.sort((a, b) => taskActivityTime(b) - taskActivityTime(a)).slice(0, MAX_TASKS);
  for (const t of recent.sort((a, b) => a.startedAt - b.startedAt)) {
    tasks.set(t.id, t);
  }
}

export function subscribeAgentEvents(fn) {
  subscribers.add(fn);
  return () => subscribers.delete(fn);
}

function publishTaskEvent(type, task, cfg, item = null) {
  task.updatedAt = Date.now();
  const ts = new Date(task.updatedAt).toISOString();
  if (item) item.ts = ts;
  persistTask(task, cfg);
  if (subscribers.size === 0) return;
  const payload = {
    type,
    ts,
    task: serializeTaskSummary(task),
    ...(item ? { item } : {}),
  };
  for (const fn of subscribers) {
    try { fn(payload); } catch { /* ignore broken client */ }
  }
}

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

/** Read selectable model slugs and reasoning effort tiers from cc-switch/Codex catalog. */
function readCodexCatalog() {
  const catalogPath = path.join(os.homedir(), '.codex', 'cc-switch-model-catalog.json');
  try {
    const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    return (raw.models || []).map((m) => ({
      id: m.slug,
      display_name: m.display_name || m.slug,
      default_reasoning_effort: m.default_reasoning_level || null,
      supported_reasoning_efforts: (m.supported_reasoning_levels || []).map((r) => (typeof r === 'string' ? r : r.effort)).filter(Boolean),
    }));
  } catch {
    return [];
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

function upsertTimelineItem(task, item) {
  const idx = item.itemId ? task.timeline.findIndex((x) => x.itemId === item.itemId) : -1;
  if (idx >= 0) {
    task.timeline[idx] = { ...task.timeline[idx], ...item };
    return task.timeline[idx];
  }
  task.timeline.push(item);
  if (task.timeline.length > 200) task.timeline.shift();
  return item;
}

function parseCodexEvent(line, task, cfg) {
  let ev;
  try { ev = JSON.parse(line); } catch { return; }

  if (ev.type === 'thread.started' && ev.thread_id) {
    task.sessionId = ev.thread_id;
    publishTaskEvent('task.updated', task, cfg);
    return;
  }
  if (ev.session_id && !task.sessionId) {
    task.sessionId = ev.session_id;
  }
  if (ev.type === 'turn.completed' && ev.usage) {
    task.usage = {
      input_tokens: (task.usage?.input_tokens || 0) + (ev.usage.input_tokens || 0),
      cached_input_tokens: (task.usage?.cached_input_tokens || 0) + (ev.usage.cached_input_tokens || 0),
      output_tokens: (task.usage?.output_tokens || 0) + (ev.usage.output_tokens || 0),
    };
    publishTaskEvent('task.updated', task, cfg);
    return;
  }
  if (ev.type === 'error' && ev.message) {
    task.events.push(`[error] ${ev.message.slice(0, 200)}`);
    const entry = upsertTimelineItem(task, {
      id: `err-${task.timeline.length + 1}`,
      kind: 'error',
      text: ev.message,
      status: 'failed',
    });
    publishTaskEvent('task.item', task, cfg, entry);
    return;
  }
  if (ev.type === 'turn.failed' && ev.error?.message) {
    task.events.push(`[turn.failed] ${ev.error.message.slice(0, 200)}`);
    const entry = upsertTimelineItem(task, {
      id: `fail-${task.timeline.length + 1}`,
      kind: 'error',
      text: ev.error.message,
      status: 'failed',
    });
    publishTaskEvent('task.item', task, cfg, entry);
    return;
  }

  if ((ev.type === 'item.started' || ev.type === 'item.updated' || ev.type === 'item.completed') && ev.item) {
    const it = ev.item;
    const done = ev.type === 'item.completed';
    const itemId = it.id || `${it.type}-${task.timeline.length + 1}`;

    if (it.type === 'agent_message' && it.text) {
      if (done) {
        task.lastMessage = it.text;
        task.events.push(`[message] ${it.text.replace(/\s+/g, ' ').slice(0, 180)}`);
      }
      const entry = upsertTimelineItem(task, {
        itemId,
        kind: 'message',
        status: done ? 'completed' : 'running',
        text: it.text,
      });
      publishTaskEvent('task.item', task, cfg, entry);
    } else if (it.type === 'reasoning' && it.text) {
      const entry = upsertTimelineItem(task, {
        itemId,
        kind: 'reasoning',
        status: done ? 'completed' : 'running',
        text: it.text,
      });
      publishTaskEvent('task.item', task, cfg, entry);
    } else if (it.type === 'command_execution') {
      const cmd = it.command || '';
      const code = it.exit_code ?? null;
      const output = it.aggregated_output || it.output || '';
      if (done) {
        task.commandsCount += 1;
        if (code !== null && code !== 0) task.failedCommandsCount += 1;
        task.events.push(`[cmd exit=${code}] ${cmd.slice(0, 140)}`);
      }
      const entry = upsertTimelineItem(task, {
        itemId,
        kind: 'command',
        status: done ? (code === 0 || code === null ? 'completed' : 'failed') : 'running',
        command: cmd,
        exitCode: code,
        output: truncateTail(String(output), 32 * 1024),
      });
      publishTaskEvent('task.item', task, cfg, entry);
    } else if (it.type === 'file_change' && Array.isArray(it.changes)) {
      if (done) {
        for (const c of it.changes) {
          if (c.path) task.filesTouched.add(c.path);
          task.events.push(`[file ${c.kind || 'edit'}] ${c.path}`);
        }
      }
      const entry = upsertTimelineItem(task, {
        itemId,
        kind: 'file_change',
        status: done ? 'completed' : 'running',
        changes: it.changes,
      });
      publishTaskEvent('task.item', task, cfg, entry);
    } else if (it.type === 'mcp_tool_call') {
      const toolLabel = [it.server, it.tool].filter(Boolean).join('.');
      if (done) task.events.push(`[mcp] ${toolLabel}`);
      const entry = upsertTimelineItem(task, {
        itemId,
        kind: 'mcp_tool',
        status: done ? 'completed' : 'running',
        title: toolLabel || 'mcp_tool_call',
        text: it.arguments ? JSON.stringify(it.arguments) : '',
        output: it.result ? JSON.stringify(it.result).slice(0, 4000) : '',
      });
      publishTaskEvent('task.item', task, cfg, entry);
    }
  }
}

const VALID_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function getUiDefaults() {
  return { model: uiDefaults.model, reasoning_effort: uiDefaults.reasoningEffort };
}

function uiDefaultsPath(cfg) {
  return path.join(getStateDir(cfg), 'ui-defaults.json');
}

export function loadUiDefaults(cfg) {
  const next = { model: DEFAULT_MODEL, reasoningEffort: null };
  try {
    const raw = JSON.parse(fs.readFileSync(uiDefaultsPath(cfg), 'utf8'));
    if (typeof raw?.model === 'string' && raw.model.trim()) next.model = raw.model.trim();
    if (raw?.reasoningEffort === null || raw?.reasoningEffort === '') {
      next.reasoningEffort = null;
    } else if (typeof raw?.reasoningEffort === 'string' && VALID_REASONING_EFFORTS.includes(raw.reasoningEffort)) {
      next.reasoningEffort = raw.reasoningEffort;
    }
  } catch { /* missing or corrupt file falls back to defaults */ }
  uiDefaults = next;
  return getUiDefaults();
}

export function updateUiDefaults(patch, cfg) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new HttpError(400, 'JSON object required');
  }
  const next = { ...uiDefaults };
  if (patch.model !== undefined) {
    if (typeof patch.model !== 'string' || !patch.model.trim()) {
      throw new HttpError(400, 'model must be a non-empty string');
    }
    next.model = patch.model.trim();
  }
  if (patch.reasoning_effort !== undefined) {
    if (patch.reasoning_effort === null || (typeof patch.reasoning_effort === 'string' && !patch.reasoning_effort.trim())) {
      next.reasoningEffort = null;
    } else if (typeof patch.reasoning_effort === 'string' && VALID_REASONING_EFFORTS.includes(patch.reasoning_effort)) {
      next.reasoningEffort = patch.reasoning_effort;
    } else {
      throw new HttpError(400, `invalid reasoning_effort "${patch.reasoning_effort}". Allowed: ${VALID_REASONING_EFFORTS.join(', ')} or null`);
    }
  }
  uiDefaults = next;
  const file = uiDefaultsPath(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(uiDefaults, null, 2));
  return getUiDefaults();
}

export function getCodexModelOptions() {
  return {
    models: readCodexCatalog(),
    reasoning_efforts: [...VALID_REASONING_EFFORTS],
    defaults: getUiDefaults(),
  };
}

export function buildCodexArgs({ workspace, sandbox, model, reasoningEffort, sessionId, lastMsgFile, defaultSandbox }) {
  const args = ['exec'];
  const effectiveSandbox = sandbox || defaultSandbox || 'workspace-write';
  if (sessionId) {
    args.push('resume', '--json', '--skip-git-repo-check', '-o', lastMsgFile);
    if (effectiveSandbox === 'danger-full-access') args.push('--dangerously-bypass-approvals-and-sandbox');
    if (model) args.push('-m', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push(sessionId, '-');
  } else {
    args.push(
      '--json',
      ...(effectiveSandbox === 'danger-full-access'
        ? ['--dangerously-bypass-approvals-and-sandbox']
        : ['-s', effectiveSandbox]),
      '-C', workspace,
      '--skip-git-repo-check',
      '-o', lastMsgFile,
    );
    if (model) args.push('-m', model);
    if (reasoningEffort) args.push('-c', `model_reasoning_effort="${reasoningEffort}"`);
    args.push('-');
  }
  return args;
}

const ADAPTERS = {
  codex: {
    name: 'codex',
    description: 'Local OpenAI Codex CLI (uses existing ~/.codex/config.toml & cc-switch provider).',
    inspect(cfg) {
      const exe = resolveCodexBinary(cfg);
      const summary = readCodexSafeSummary();
      const models = readCodexCatalog();
      return {
        name: 'codex',
        enabled: cfg.agents?.codex?.enabled !== false,
        available: Boolean(exe),
        executable: exe,
        defaultSandbox: cfg.agents?.codex?.defaultSandbox || 'workspace-write',
        configSummary: summary,
        availableModels: models,
        supportedReasoningEfforts: VALID_REASONING_EFFORTS,
      };
    },
    buildCommand({ cfg, workspace, sandbox, model, reasoningEffort, sessionId, lastMsgFile }) {
      const exe = resolveCodexBinary(cfg);
      if (!exe) {
        throw new HttpError(503, 'codex executable not found; install @openai/codex or set agents.codex.executable in config.json');
      }
      const args = buildCodexArgs({
        workspace,
        sandbox,
        model,
        reasoningEffort,
        sessionId,
        lastMsgFile,
        defaultSandbox: cfg.agents?.codex?.defaultSandbox,
      });
      return { exe, args };
    },
  },
};

function pruneTasks() {
  if (tasks.size <= MAX_TASKS) return;
  const finished = [...tasks.values()]
    .filter((t) => t.status !== 'running')
    .sort((a, b) => taskActivityTime(a) - taskActivityTime(b));
  while (tasks.size > MAX_TASKS && finished.length) {
    tasks.delete(finished.shift().id);
  }
}

async function launchAgentTask({ agentName, workspace, prompt, sandbox, model, reasoningEffort, sessionId, waitMs, source = null, cfg, onTaskCreated }) {
  const adapter = ADAPTERS[agentName];
  if (!adapter) {
    throw new HttpError(400, `unknown agent "${agentName}". Available: ${Object.keys(ADAPTERS).join(', ')}`);
  }
  const effectiveModel = model || uiDefaults.model;
  const effectiveReasoning = reasoningEffort || uiDefaults.reasoningEffort;
  if (effectiveReasoning && !VALID_REASONING_EFFORTS.includes(effectiveReasoning)) {
    throw new HttpError(400, `invalid reasoning_effort "${effectiveReasoning}". Allowed: ${VALID_REASONING_EFFORTS.join(', ')}`);
  }
  const { real: dir } = safeResolve(workspace, cfg);
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) throw new HttpError(400, `workspace is not a directory: ${dir}`);

  const previousTask = sessionId
    ? [...tasks.values()].reverse().find((t) => t.agent === agentName && t.sessionId === sessionId && t.workspace === dir)
    : null;
  sandbox = sandbox || previousTask?.sandbox || cfg.agents?.[agentName]?.defaultSandbox || 'workspace-write';

  pruneTasks();
  const id = `${agentName}-${crypto.randomBytes(5).toString('hex')}`;
  const taskDir = path.join(getStateDir(cfg), 'tasks');
  await fsp.mkdir(taskDir, { recursive: true });
  const lastMsgFile = path.join(taskDir, `${id}.last.txt`);

  const { exe, args } = adapter.buildCommand({
    cfg, workspace: dir, sandbox, model: effectiveModel, reasoningEffort: effectiveReasoning, sessionId, lastMsgFile,
  });

  // Track changes even if workspace is not yet a git repository.
  const gitCheck = getGitFeedback(dir, { includeDiff: false });
  const beforeMtimes = gitCheck.isGitRepo ? null : await snapshotMtimes(dir, cfg);

  const task = {
    id,
    agent: agentName,
    source,
    workspace: dir,
    prompt,
    promptPreview: prompt.slice(0, 200),
    sandbox,
    model: effectiveModel,
    reasoningEffort: effectiveReasoning || null,
    sessionId: sessionId || null,
    status: 'running',
    exitCode: null,
    startedAt: Date.now(),
    finishedAt: null,
    lastMessage: '',
    events: [],
    timeline: [],
    commandsCount: 0,
    failedCommandsCount: 0,
    filesTouched: new Set(),
    usage: null,
    stderr: '',
    lastMsgFile,
    beforeMtimes,
    isGitRepo: gitCheck.isGitRepo,
    completedGit: null,
    completedFileChanges: null,
    child: null,
  };
  tasks.set(id, task);
  publishTaskEvent('task.created', task, cfg);
  try { onTaskCreated?.(task); } catch { /* UI telemetry must never break agent launch */ }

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
      if (line) parseCodexEvent(line, task, cfg);
    }
  });
  child.stderr.on('data', (chunk) => {
    task.stderr = (task.stderr + chunk.toString('utf8')).slice(-cfg.maxOutputBytes);
    publishTaskEvent('task.updated', task, cfg);
  });

  const donePromise = new Promise((resolve) => {
    child.on('exit', async (code) => {
      if (stdoutBuf.trim()) parseCodexEvent(stdoutBuf.trim(), task, cfg);
      try {
        const msg = await fsp.readFile(lastMsgFile, 'utf8');
        if (msg.trim()) task.lastMessage = msg.trim();
      } catch { /* last message file optional */ }
      if (task.status === 'running') {
        task.status = code === 0 ? 'completed' : 'failed';
      }
      task.exitCode = code;
      task.finishedAt = Date.now();
      if (task.isGitRepo) {
        task.completedGit = getGitFeedback(task.workspace, { includeDiff: true, maxDiffBytes: 64 * 1024 });
      } else if (task.beforeMtimes) {
        task.completedFileChanges = await diffMtimeSnapshots(task.beforeMtimes, task.workspace, cfg);
      }
      publishTaskEvent('task.updated', task, cfg);
      resolve();
    });
    child.on('error', (err) => {
      task.status = 'failed';
      task.stderr += `\n${err.message}`;
      task.finishedAt = Date.now();
      publishTaskEvent('task.updated', task, cfg);
      resolve();
    });
  });
  task.donePromise = donePromise;

  audit(cfg, {
    event: sessionId ? 'agent_resume' : 'agent_run',
    agent: agentName,
    taskId: id,
    workspace: dir,
    sandbox: task.sandbox,
    model: task.model,
    reasoningEffort: task.reasoningEffort,
    sessionId: sessionId || null,
  });

  const effectiveWait = Math.min(Math.max(0, waitMs ?? cfg.syncWaitMs ?? 15000), 45000);
  if (effectiveWait > 0) {
    await Promise.race([donePromise, new Promise((r) => setTimeout(r, effectiveWait))]);
  }
  return formatTaskFeedback(task, cfg, { includeDiff: false });
}

function promptHead(prompt) {
  const text = String(prompt || '').replace(/\r\n?/g, '\n').trim();
  let end = text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || '。！？；'.includes(ch)) {
      end = i;
      break;
    }
    if ('.!?;'.includes(ch) && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      end = i;
      break;
    }
  }
  const chars = Array.from(text.slice(0, end).trim());
  return chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : chars.join('');
}

function serializeTaskSummary(task) {
  return {
    task_id: task.id,
    agent: task.agent,
    ...(task.source ? { source: task.source } : {}),
    origin: task.source === 'panel' ? 'panel' : 'gemini',
    workspace: task.workspace,
    prompt_preview: task.promptPreview,
    promptHead: promptHead(task.prompt),
    sandbox: task.sandbox,
    status: task.status,
    session_id: task.sessionId,
    model: task.model,
    reasoning_effort: task.reasoningEffort,
    exit_code: task.exitCode,
    started_at: task.startedAt,
    finished_at: task.finishedAt,
    updated_at: taskActivityTime(task),
    elapsed_ms: (task.finishedAt || Date.now()) - task.startedAt,
    summary: {
      total_events: task.timeline.length,
      commands_run: task.commandsCount,
      failed_commands: task.failedCommandsCount,
      files_touched: [...task.filesTouched],
      usage: task.usage,
    },
  };
}

export function getTasksForUi() {
  return [...tasks.values()]
    .sort((a, b) => taskActivityTime(b) - taskActivityTime(a))
    .map((t) => ({
      ...serializeTaskSummary(t),
      prompt: t.prompt,
      last_message: t.lastMessage || null,
      timeline: t.timeline,
      stderr: t.stderr || '',
      git: t.completedGit,
      file_changes: t.completedFileChanges,
    }));
}

export function getTaskForUi(taskId) {
  const t = tasks.get(taskId);
  if (!t) return null;
  return {
    ...serializeTaskSummary(t),
    prompt: t.prompt,
    last_message: t.lastMessage || null,
    timeline: t.timeline,
    stderr: t.stderr || '',
    git: t.completedGit,
    file_changes: t.completedFileChanges,
  };
}

function capMessageForModel(msg, maxChars = 4000) {
  if (!msg || msg.length <= maxChars) return msg || null;
  return `${msg.slice(0, 1900)}\n...[truncated ${msg.length - maxChars} chars; call agent_status(include_details=true) for full text]...\n${msg.slice(-1900)}`;
}

function buildCommandsSummary(timeline = []) {
  return timeline
    .filter((it) => it.kind === 'command')
    .map((it) => {
      const row = {
        command: String(it.command || '').slice(0, 180),
        status: it.status,
        exit_code: it.exitCode,
      };
      if (it.status === 'failed' || (it.exitCode !== null && it.exitCode !== 0)) {
        row.error_tail = truncateTail(String(it.output || ''), 400);
      }
      return row;
    });
}

async function formatTaskFeedback(task, cfg, { includeDiff = false, includeDetails = false } = {}) {
  const out = {
    task_id: task.id,
    agent: task.agent,
    workspace: task.workspace,
    status: task.status,
    session_id: task.sessionId,
    model: task.model,
    reasoning_effort: task.reasoningEffort,
    exit_code: task.exitCode,
    elapsed_ms: (task.finishedAt || Date.now()) - task.startedAt,
    summary: {
      commands_run: task.commandsCount,
      failed_commands: task.failedCommandsCount,
      files_touched: [...task.filesTouched],
      usage: task.usage,
    },
    commands_summary: buildCommandsSummary(task.timeline),
    last_message: capMessageForModel(task.lastMessage),
    key_steps: task.events.slice(-15),
    stderr: task.stderr ? truncateTail(task.stderr, 2048) : '',
    ui_url: `http://127.0.0.1:${cfg.port || 8788}/ui?task=${task.id}`,
    drill_down_hint: 'Full reasoning, command outputs, and raw diff are stored. Call agent_status(task_id, include_details=true, include_diff=true) or git_diff(workspace, path) when the user asks for deeper details.',
  };

  if (includeDetails) {
    out.timeline = (task.timeline || []).map((it) => (
      it.kind === 'command' && it.output
        ? { ...it, output: truncateTail(it.output, 4096) }
        : it
    ));
  }

  if (task.status !== 'running') {
    if (task.isGitRepo) {
      const fullGit = task.completedGit || getGitFeedback(task.workspace, { includeDiff });
      out.git = includeDiff
        ? fullGit
        : { isGitRepo: fullGit.isGitRepo, status: fullGit.status, diffStat: fullGit.diffStat };
    } else if (task.beforeMtimes) {
      out.file_changes = task.completedFileChanges || await diffMtimeSnapshots(task.beforeMtimes, task.workspace, cfg);
    }
  } else {
    out.hint = 'Still running. Call agent_status(task_id) again (waits up to 45s) until completed; do NOT stop mid-way to ask the user. Only summarize in clear natural language once finished.';
  }
  return out;
}

export function checkWorkspace(workspace, cfg) {
  if (typeof workspace !== 'string' || !workspace.trim()) {
    return { ok: false, error: '请输入工作目录' };
  }
  try {
    const { real } = safeResolve(workspace, cfg);
    let st;
    try {
      st = fs.statSync(real);
    } catch {
      return { ok: false, error: `工作目录不存在：${real}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, error: `路径不是文件夹：${real}` };
    }
    return { ok: true, workspace: real };
  } catch {
    return { ok: false, error: '路径不在允许的工作区内' };
  }
}

export function getDefaultWorkspace(cfg) {
  const latest = [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
  if (latest?.workspace) {
    const checked = checkWorkspace(latest.workspace, cfg);
    if (checked.ok) return checked.workspace;
  }
  return cfg.allowedRoots?.[0] || null;
}

export function listWorkspaceChildren(workspace, cfg) {
  const checked = checkWorkspace(workspace, cfg);
  if (!checked.ok) throw new HttpError(400, checked.error);
  let entries;
  try {
    entries = fs.readdirSync(checked.workspace, { withFileTypes: true });
  } catch {
    throw new HttpError(400, `无法读取工作目录：${checked.workspace}`);
  }
  return {
    path: checked.workspace,
    children: entries
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, path: path.join(checked.workspace, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function findDirectWorkspace(targetPath, cfg) {
  const real = realResolve(path.resolve(targetPath));
  const roots = (cfg.allowedRoots || []).map((r) => realResolve(path.resolve(r)));
  const root = roots.find((r) => isInside(real, r)) || path.dirname(real);
  let targetIsDir = false;
  try {
    targetIsDir = fs.existsSync(real) && fs.statSync(real).isDirectory();
  } catch { /* ignore */ }
  let cur = targetIsDir ? real : path.dirname(real);
  while (isInside(cur, root)) {
    if (fs.existsSync(path.join(cur, '.git'))) {
      return { workspace: cur, isGitRepo: true };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const rel = path.relative(root, real);
  const segs = rel.split(/[\\/]+/).filter(Boolean);
  const workspace = (segs.length > 1 || (targetIsDir && segs.length === 1))
    ? path.join(root, segs[0])
    : root;
  return { workspace, isGitRepo: false };
}

function sameWorkspace(a, b) {
  return process.platform === 'win32'
    ? String(a || '').toLowerCase() === String(b || '').toLowerCase()
    : a === b;
}

function getOrCreateDirectTask(workspace, isGitRepo, initialTitle, cfg) {
  const now = Date.now();
  const recent = [...tasks.values()]
    .filter((t) => t.agent === 'gemini-direct' && sameWorkspace(t.workspace, workspace))
    .sort((a, b) => (b.finishedAt || b.startedAt) - (a.finishedAt || a.startedAt))[0];

  if (recent) {
    return { task: recent, created: false };
  }

  const task = {
    id: `gemini-${crypto.randomBytes(5).toString('hex')}`,
    agent: 'gemini-direct',
    workspace,
    prompt: initialTitle,
    promptPreview: initialTitle.slice(0, 200),
    sandbox: null,
    model: 'Gemini Web',
    reasoningEffort: null,
    sessionId: `direct-${crypto.randomBytes(4).toString('hex')}`,
    status: 'completed',
    exitCode: 0,
    startedAt: now,
    finishedAt: now,
    updatedAt: now,
    lastMessage: '',
    events: [],
    timeline: [],
    commandsCount: 0,
    failedCommandsCount: 0,
    filesTouched: new Set(),
    usage: null,
    stderr: '',
    isGitRepo,
    completedGit: null,
    completedFileChanges: null,
    directDiffs: {},
    directKinds: {},
    child: null,
  };
  tasks.set(task.id, task);
  return { task, created: true };
}

function refreshDirectTaskChanges(task) {
  task.directDiffs ||= {};
  task.directKinds ||= {};
  if (task.isGitRepo) {
    const git = getGitFeedback(task.workspace, { includeDiff: true, maxDiffBytes: 64 * 1024 });
    let combinedDiff = git.diff || '';
    for (const [relPath, diffChunk] of Object.entries(task.directDiffs)) {
      if (!diffChunk) continue;
      if (!combinedDiff.includes(`diff --git a/${relPath} b/${relPath}`)) {
        combinedDiff = combinedDiff ? `${combinedDiff.trimEnd()}\n${diffChunk}` : diffChunk;
      }
    }
    git.diff = combinedDiff;
    task.completedGit = git;
    return;
  }

  const created = [];
  const modified = [];
  const deleted = [];
  for (const [relPath, kind] of Object.entries(task.directKinds)) {
    if (kind === 'A') created.push(relPath);
    else if (kind === 'D') deleted.push(relPath);
    else modified.push(relPath);
  }
  task.completedFileChanges = {
    created,
    modified,
    deleted,
    diff: Object.values(task.directDiffs).filter(Boolean).join('\n'),
  };
}

function latestAgentTask() {
  return [...tasks.values()]
    .filter((t) => t.agent !== 'gemini-direct')
    .sort((a, b) => b.startedAt - a.startedAt)[0] || null;
}

function findToolEventTask(tool, args) {
  if (tool === 'agent_status') {
    return args?.task_id ? tasks.get(args.task_id) || null : latestAgentTask();
  }
  if (tool === 'agent_stop' || tool === 'agent_resume') {
    if (args?.task_id) return tasks.get(args.task_id) || null;
    if (args?.session_id) {
      return [...tasks.values()]
        .filter((t) => t.agent !== 'gemini-direct'
          && t.sessionId === args.session_id
          && (!args.workspace || sameWorkspace(t.workspace, args.workspace)))
        .sort((a, b) => b.startedAt - a.startedAt)[0] || null;
    }
  }
  if ((tool === 'shell_status' || tool === 'shell_stop') && args?.job_id) {
    return [...tasks.values()].find((t) => t.timeline?.some((it) => it.itemId === args.job_id)) || null;
  }
  return null;
}

function workspaceForToolEvent(tool, args, cfg) {
  const target = args?.workspace ?? args?.cwd ?? args?.path ?? args?.src ?? args?.dst;
  if (typeof target === 'string' && target.trim()) {
    try {
      const { real } = safeResolve(target, cfg);
      return findDirectWorkspace(real, cfg);
    } catch { /* fall back to a known workspace below */ }
  }
  if (tool === 'agent_list') {
    const latest = [...tasks.values()]
      .sort((a, b) => (b.finishedAt || b.startedAt) - (a.finishedAt || a.startedAt))[0];
    if (latest?.workspace) {
      return { workspace: latest.workspace, isGitRepo: Boolean(latest.isGitRepo) };
    }
  }
  const root = (cfg.allowedRoots || [])[0];
  return root ? findDirectWorkspace(realResolve(path.resolve(root)), cfg) : null;
}

/** Publish a normalized MCP tool lifecycle event as a task.item timeline entry. */
export function recordToolEvent({
  taskId = null,
  callId,
  itemId,
  kind,
  tool,
  title,
  args = {},
  status,
  durationMs = 0,
  stream = null,
  chunk = null,
  error = null,
  exitCode = null,
}, cfg) {
  try {
    let task = taskId ? tasks.get(taskId) : null;
    if (!task) task = findToolEventTask(tool, args);
    if (!task) {
      const location = workspaceForToolEvent(tool, args, cfg);
      if (!location?.workspace) return false;
      const label = args?.command ? `${title || tool} ${args.command}` : (title || tool);
      ({ task } = getOrCreateDirectTask(location.workspace, location.isGitRepo, label, cfg));
    }

    const item = {
      itemId,
      callId,
      kind,
      tool,
      title,
      args,
      status,
      duration_ms: Math.max(0, Math.round(durationMs)),
    };
    if (stream) item.stream = stream;
    if (chunk !== null) item.chunk = chunk;
    if (error) item.error = String(error);
    if (exitCode !== null && exitCode !== undefined) item.exit_code = exitCode;

    task.timeline.push(item);
    if (task.timeline.length > 200) task.timeline.shift();
    if (kind !== 'tool.progress' && task.agent === 'gemini-direct') task.finishedAt = Date.now();
    publishTaskEvent('task.item', task, cfg, item);
    return true;
  } catch {
    return false;
  }
}

/** Record a direct MCP file mutation (fs_write/fs_edit/fs_move/fs_delete) into the live UI stream. */
export function recordDirectFileChange({ action, path: targetPath, dst = null, kind = 'M', oldText = '', newText = '', backup = null, trash = null }, cfg) {
  try {
    const { workspace, isGitRepo } = findDirectWorkspace(targetPath, cfg);
    const relPath = path.relative(workspace, targetPath).split(path.sep).join('/');
    const relDst = dst ? path.relative(workspace, dst).split(path.sep).join('/') : null;
    const keyPath = relDst || relPath;
    const label = relDst ? `${action} ${relPath} -> ${relDst}` : `${action} ${relPath}`;

    const { task, created } = getOrCreateDirectTask(workspace, isGitRepo, label, cfg);
    task.filesTouched.add(keyPath);
    task.directKinds[keyPath] = kind;
    if (action !== 'fs_move') {
      const diffChunk = unifiedFileDiff(keyPath, oldText, newText, kind);
      if (diffChunk) task.directDiffs[keyPath] = diffChunk;
    }

    const changeKind = kind === 'A' ? 'add' : kind === 'D' ? 'delete' : kind === 'R' ? 'move' : 'edit';
    const item = upsertTimelineItem(task, {
      itemId: `direct-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      kind: 'file_change',
      title: action,
      changes: [{ kind: changeKind, path: relDst ? `${relPath} -> ${relDst}` : relPath }],
      backup,
      trash,
      status: 'completed',
    });

    task.finishedAt = Date.now();
    refreshDirectTaskChanges(task);
    publishTaskEvent(created ? 'task.created' : 'task.updated', task, cfg, item);
  } catch { /* UI telemetry must never break fs tools */ }
}

/** Record a direct shell_run execution into the live UI stream. */
export function recordDirectCommand({ phase, jobId, cwd, command, status = 'running', exitCode = null, output = '' }, cfg) {
  try {
    let task = [...tasks.values()].find((t) => t.agent === 'gemini-direct' && t.timeline.some((it) => it.itemId === jobId));
    let created = false;
    if (!task) {
      const { workspace, isGitRepo } = findDirectWorkspace(cwd, cfg);
      ({ task, created } = getOrCreateDirectTask(workspace, isGitRepo, `命令 ${command}`, cfg));
    }

    if (phase === 'start') {
      task.commandsCount += 1;
      task.status = 'running';
      const item = upsertTimelineItem(task, {
        itemId: jobId,
        kind: 'command',
        command,
        status: 'running',
        exitCode: null,
        output: '',
      });
      publishTaskEvent(created ? 'task.created' : 'task.item', task, cfg, item);
      return;
    }

    const item = upsertTimelineItem(task, {
      itemId: jobId,
      kind: 'command',
      command,
      status,
      exitCode,
      output: truncateTail(output || '', 16384),
    });
    if (status === 'failed' || status === 'timed_out' || (exitCode !== null && exitCode !== 0)) {
      task.failedCommandsCount += 1;
    }
    const stillRunning = task.timeline.some((it) => it.kind === 'command' && it.status === 'running');
    if (!stillRunning) {
      task.status = (status === 'completed' || exitCode === 0) ? 'completed' : status;
      task.exitCode = exitCode;
      task.finishedAt = Date.now();
    }
    refreshDirectTaskChanges(task);
    publishTaskEvent('task.updated', task, cfg, item);
  } catch { /* UI telemetry must never break shell tools */ }
}

export function getAgentTools() {
  const readOnlyAnnotations = Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  const agentWriteAnnotations = Object.freeze({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  return [
    {
      name: 'agent_list',
      title: 'List agents',
      description: 'List local coding agents (e.g. codex), selectable model IDs, supported reasoning_effort levels, and recent task IDs for follow-up or drill-down.',
      annotations: readOnlyAnnotations,
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, cfg) => ({
        agents: Object.values(ADAPTERS).map((a) => a.inspect(cfg)),
        recentTasks: [...tasks.values()]
          .filter((t) => t.agent !== 'gemini-direct')
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, 5)
          .map((t) => serializeTaskSummary(t)),
        allowedRoots: cfg.allowedRoots || [],
      }),
    },
    {
      name: 'agent_run',
      title: 'Run agent',
      description: 'Dispatch a coding or heavy implementation task to a local agent (default: codex). First explore the codebase (fs_list/fs_read/git_status) and align requirements with the user. Write a clear, unambiguous prompt (Goal / Target Files / Constraints / Verification). Returns compact summary to save context; full live logs render in the local UI.',
      annotations: agentWriteAnnotations,
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent adapter name (default: codex).' },
          workspace: { type: 'string', description: 'Local project directory inside allowedRoots.' },
          prompt: { type: 'string', description: 'Structured, unambiguous task specification (Goal, Files, Constraints, Verification).' },
          sandbox: {
            type: 'string',
            enum: ['workspace-write', 'read-only', 'danger-full-access'],
            description: 'Sandbox policy (default: agents.codex.defaultSandbox, falling back to workspace-write).',
          },
          model: { type: 'string', description: 'Optional model ID (see agent_list availableModels); omit to use cc-switch / ~/.codex/config.toml default.' },
          reasoning_effort: {
            type: 'string',
            enum: VALID_REASONING_EFFORTS,
            description: 'Optional reasoning effort override (low, medium, high, xhigh, max, ultra); omit to use default.',
          },
          wait_ms: { type: 'integer', description: 'Sync wait ms before returning task_id (default 15000, 0 = immediate async).' },
        },
        required: ['workspace', 'prompt'],
      },
      handler: async (args, cfg, ctx) => launchAgentTask({
        agentName: args.agent || 'codex',
        workspace: args.workspace,
        prompt: args.prompt,
        sandbox: args.sandbox,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        waitMs: args.wait_ms,
        source: ctx?.source,
        cfg,
        onTaskCreated: ctx?.onTaskCreated,
      }),
    },
    {
      name: 'agent_status',
      title: 'Agent status',
      description: 'Wait for or inspect an agent task. While running, long-polls up to wait_ms (default 45000, max 45000) and returns immediately upon completion so you can summarize automatically without asking the user. Set include_details=true / include_diff=true on drill-down.',
      annotations: readOnlyAnnotations,
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Task ID (omit to inspect the most recent coding-agent task).' },
          wait_ms: { type: 'integer', description: 'Long-poll wait ms while running (default 45000, max 45000, 0 = immediate snapshot).' },
          include_diff: { type: 'boolean', description: 'Include raw git diff text (default false; set true when reviewing exact code changes).' },
          include_details: { type: 'boolean', description: 'Include full timeline with reasoning and per-command outputs (default false; set true when user asks for more detail).' },
        },
      },
      handler: async (args, cfg) => {
        const task = args.task_id
          ? tasks.get(args.task_id)
          : [...tasks.values()].filter((t) => t.agent !== 'gemini-direct').sort((a, b) => b.startedAt - a.startedAt)[0];
        if (!task) throw new HttpError(404, args.task_id ? `unknown task_id: ${args.task_id}` : 'no agent tasks recorded yet');
        if (task.status === 'running' && task.donePromise) {
          const waitMs = Math.min(Math.max(0, args.wait_ms ?? 45000), 45000);
          if (waitMs > 0) {
            await Promise.race([task.donePromise, new Promise((r) => setTimeout(r, waitMs))]);
          }
        }
        return formatTaskFeedback(task, cfg, {
          includeDiff: args.include_diff === true,
          includeDetails: args.include_details === true,
        });
      },
    },
    {
      name: 'agent_resume',
      title: 'Resume agent',
      description: 'Continue an existing agent session_id with follow-up instructions or fixes, optionally switching model or reasoning_effort. Always prefer this over agent_run while a task is still in progress.',
      annotations: agentWriteAnnotations,
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', description: 'Agent adapter name (default: codex).' },
          session_id: { type: 'string', description: 'session_id returned by a previous agent_run/agent_status call.' },
          workspace: { type: 'string', description: 'Same workspace directory.' },
          prompt: { type: 'string', description: 'Follow-up prompt or correction instructions.' },
          sandbox: {
            type: 'string',
            enum: ['workspace-write', 'read-only', 'danger-full-access'],
            description: 'Optional sandbox override; otherwise inherit the latest task in this session or use the configured default.',
          },
          model: { type: 'string', description: 'Optional model override for this follow-up turn.' },
          reasoning_effort: {
            type: 'string',
            enum: VALID_REASONING_EFFORTS,
            description: 'Optional reasoning effort override for this follow-up turn.',
          },
          wait_ms: { type: 'integer' },
        },
        required: ['session_id', 'workspace', 'prompt'],
      },
      handler: async (args, cfg, ctx) => launchAgentTask({
        agentName: args.agent || 'codex',
        workspace: args.workspace,
        prompt: args.prompt,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        sessionId: args.session_id,
        sandbox: args.sandbox,
        waitMs: args.wait_ms,
        source: ctx?.source,
        cfg,
        onTaskCreated: ctx?.onTaskCreated,
      }),
    },
    {
      name: 'agent_stop',
      title: 'Stop agent',
      description: 'Stop a running agent task and terminate its process tree.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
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
          publishTaskEvent('task.updated', task, cfg);
        }
        return formatTaskFeedback(task, cfg, { includeDiff: false });
      },
    },
  ];
}
