import fsp from 'node:fs/promises';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { HttpError, safeResolve, audit, truncateTail } from './config.mjs';

const shellJobs = new Map();
const MAX_JOBS = 50;

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const SHELL_WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
});

export function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch { /* process already gone */ }
}

/** Run git safely in a directory; returns { isGitRepo, stdout, stderr, exitCode }. */
export function runGitSync(cwd, gitArgs, maxBytes = 64 * 1024) {
  const res = spawnSync('git', gitArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const stderr = res.stderr || '';
  const notRepo = res.status !== 0 && /not a git repository/i.test(stderr);
  return {
    isGitRepo: !notRepo,
    exitCode: res.status,
    stdout: truncateTail(res.stdout || '', maxBytes),
    stderr: truncateTail(stderr, 8192),
  };
}

export function getGitFeedback(cwd, { includeDiff = true, maxDiffBytes = 24 * 1024 } = {}) {
  const status = runGitSync(cwd, ['status', '--short', '--branch']);
  if (!status.isGitRepo) {
    return { isGitRepo: false, note: 'workspace is not a git repository' };
  }
  const stat = runGitSync(cwd, ['diff', '--stat']);
  const out = {
    isGitRepo: true,
    status: status.stdout.trim(),
    diffStat: stat.stdout.trim(),
  };
  if (includeDiff) {
    const diff = runGitSync(cwd, ['diff'], maxDiffBytes);
    out.diff = diff.stdout;
  }
  return out;
}

function pickShell() {
  if (process.platform !== 'win32') return { bin: 'sh', args: ['-lc'] };
  return { bin: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command'] };
}

function summarizeJob(job, cfg) {
  return {
    job_id: job.id,
    command: job.command,
    cwd: job.cwd,
    status: job.status,
    exit_code: job.exitCode,
    started_at: new Date(job.startedAt).toISOString(),
    finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    duration_ms: (job.finishedAt || Date.now()) - job.startedAt,
    stdout: truncateTail(job.stdout, cfg.maxOutputBytes),
    stderr: truncateTail(job.stderr, cfg.maxOutputBytes),
  };
}

function pruneJobs() {
  if (shellJobs.size <= MAX_JOBS) return;
  const finished = [...shellJobs.values()]
    .filter((j) => j.status !== 'running')
    .sort((a, b) => a.startedAt - b.startedAt);
  while (shellJobs.size > MAX_JOBS && finished.length) {
    shellJobs.delete(finished.shift().id);
  }
}

export function getShellTools({ onDirectCommand } = {}) {
  return [
    {
      name: 'git_status',
      title: 'Git status',
      description: 'Inspect git branch, changed/untracked files, and diff stats for a local workspace.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: { workspace: { type: 'string' } },
        required: ['workspace'],
      },
      handler: async (args, cfg) => {
        const { real } = safeResolve(args.workspace, cfg);
        const st = await fsp.stat(real).catch(() => null);
        if (!st || !st.isDirectory()) throw new HttpError(400, `not a directory: ${real}`);
        return { workspace: real, ...getGitFeedback(real, { includeDiff: false }) };
      },
    },
    {
      name: 'git_diff',
      title: 'Git diff',
      description: 'Inspect unstaged or staged git diff in a local workspace.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          workspace: { type: 'string' },
          staged: { type: 'boolean' },
          stat_only: { type: 'boolean' },
          path: { type: 'string', description: 'Optional relative path inside workspace.' },
        },
        required: ['workspace'],
      },
      handler: async (args, cfg) => {
        const { real } = safeResolve(args.workspace, cfg);
        const gitArgs = ['diff'];
        if (args.staged) gitArgs.push('--cached');
        if (args.stat_only) gitArgs.push('--stat');
        if (args.path) gitArgs.push('--', args.path);
        const res = runGitSync(real, gitArgs, cfg.maxOutputBytes);
        return { workspace: real, ...res };
      },
    },
    {
      name: 'shell_run',
      title: 'Run shell command',
      description: 'Run a shell command in an allowed workspace. Waits briefly (default 15s) and promotes long commands to background job_id.',
      annotations: SHELL_WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string', description: 'Working directory inside allowedRoots.' },
          wait_ms: { type: 'integer', description: 'Sync wait ms before returning job_id (default 15000, 0 = immediate background).' },
        },
        required: ['command', 'cwd'],
      },
      handler: async (args, cfg, ctx) => {
        const { real: cwd } = safeResolve(args.cwd, cfg);
        const st = await fsp.stat(cwd).catch(() => null);
        if (!st || !st.isDirectory()) throw new HttpError(400, `cwd is not a directory: ${cwd}`);

        pruneJobs();
        const shell = pickShell();
        const job = {
          id: 'sh-' + crypto.randomBytes(5).toString('hex'),
          command: args.command,
          cwd,
          status: 'running',
          exitCode: null,
          startedAt: Date.now(),
          finishedAt: null,
          stdout: '',
          stderr: '',
          child: null,
        };

        const child = spawn(shell.bin, [...shell.args, args.command], {
          cwd,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        job.child = child;
        shellJobs.set(job.id, job);
        onDirectCommand?.({ phase: 'start', jobId: job.id, cwd, command: args.command }, cfg);

        const cap = cfg.maxOutputBytes * 2;
        child.stdout.on('data', (d) => {
          const chunk = d.toString('utf8');
          job.stdout = (job.stdout + chunk).slice(-cap);
          if (chunk) ctx?.onProgress?.({ stream: 'stdout', chunk });
        });
        child.stderr.on('data', (d) => {
          const chunk = d.toString('utf8');
          job.stderr = (job.stderr + chunk).slice(-cap);
          if (chunk) ctx?.onProgress?.({ stream: 'stderr', chunk });
        });

        const emitFinish = () => {
          const combined = [job.stdout, job.stderr ? (job.stdout ? `\n[stderr]\n${job.stderr}` : job.stderr) : ''].join('');
          onDirectCommand?.({
            phase: 'finish',
            jobId: job.id,
            cwd,
            command: args.command,
            status: job.status,
            exitCode: job.exitCode,
            output: combined,
          }, cfg);
        };

        const donePromise = new Promise((resolve) => {
          child.on('close', (code) => {
            if (job.status === 'running') {
              job.status = code === 0 ? 'completed' : 'failed';
            }
            job.exitCode = code;
            job.finishedAt = Date.now();
            emitFinish();
            resolve();
          });
          child.on('error', (err) => {
            job.status = 'failed';
            job.stderr += `\n${err.message}`;
            job.finishedAt = Date.now();
            emitFinish();
            resolve();
          });
        });

        // Hard safety timeout for runaway shell commands.
        const maxMs = cfg.shellTimeoutMs || 120000;
        const timer = setTimeout(() => {
          if (job.status === 'running') {
            job.status = 'timed_out';
            killProcessTree(child.pid);
          }
        }, maxMs);
        donePromise.finally(() => clearTimeout(timer));
        ctx?.deferCompletion?.(donePromise.then(() => {
          if (job.status === 'completed' && job.exitCode === 0) {
            return { ok: true, exitCode: 0 };
          }
          const error = job.status === 'timed_out'
            ? 'shell command timed out'
            : job.status === 'stopped'
              ? 'shell command stopped'
              : `shell command exited with code ${job.exitCode}`;
          return { ok: false, exitCode: job.exitCode, error };
        }));

        audit(cfg, { event: 'shell_run', jobId: job.id, cwd, command: args.command });

        const waitMs = Math.min(Math.max(0, args.wait_ms ?? cfg.syncWaitMs ?? 15000), 45000);
        if (waitMs > 0) {
          await Promise.race([donePromise, new Promise((r) => setTimeout(r, waitMs))]);
        }
        return summarizeJob(job, cfg);
      },
    },
    {
      name: 'shell_status',
      title: 'Command status',
      description: 'Poll status and output tail of a background shell_run job.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
      },
      handler: async (args, cfg) => {
        const job = shellJobs.get(args.job_id);
        if (!job) throw new HttpError(404, `unknown job_id: ${args.job_id}`);
        return summarizeJob(job, cfg);
      },
    },
    {
      name: 'shell_stop',
      title: 'Stop command',
      description: 'Terminate a running shell_run background job and its child process tree.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
      },
      handler: async (args, cfg) => {
        const job = shellJobs.get(args.job_id);
        if (!job) throw new HttpError(404, `unknown job_id: ${args.job_id}`);
        if (job.status === 'running' && job.child?.pid) {
          job.status = 'stopped';
          killProcessTree(job.child.pid);
          audit(cfg, { event: 'shell_stop', jobId: job.id });
        }
        return summarizeJob(job, cfg);
      },
    },
  ];
}
