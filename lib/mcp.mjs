import fs from 'node:fs';
import path from 'node:path';
import { HttpError, ROOT_DIR } from './config.mjs';
import { getFsTools } from './tools-fs.mjs';
import { getShellTools } from './tools-shell.mjs';
import { getAgentTools, recordDirectFileChange, recordDirectCommand } from './agents.mjs';

const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version;
const SERVER_INFO = { name: 'gemini-bridge', version: PKG_VERSION };
const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INSTRUCTIONS = [
  'You are connected to gemini-bridge, a local Windows workspace & multi-agent orchestrator.',
  'Follow these rules automatically without asking the user which tools to call:',
  '1) Route smartly (self vs Codex): Handle Q&A, general web search, reading files (fs_list/fs_glob/fs_search/fs_read/git_status), tiny 1-2 line edits (fs_write/fs_edit), and quick commands (shell_run) yourself. Delegate to agent_run(agent="codex") only for multi-file coding, complex debugging, refactors, test suites, local browser/MCP workflows, or when explicitly requested.',
  '2) Wait to completion automatically: After calling agent_run or agent_resume, if status is "running", keep calling agent_status(task_id) (it long-polls up to 25s) until completed or failed. Never stop mid-run to ask the user whether to read the result; live progress is already shown in the user\'s Side Panel.',
  '3) Report clearly in natural language: Lead with the main conclusion in 1-2 sentences, then list key changes, results, or sources concisely. Speak like a sharp senior engineering partner—plain, accurate, and readable, avoiding raw tool dumps, boilerplate disclaimers, childish slang, or parallel-sentence rhetoric. Use include_details=true / include_diff=true only when deeper evidence is needed.',
].join('\n');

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

/** Handle a single MCP JSON-RPC message over Streamable HTTP POST. */
export async function handleMcpMessage(msg, registry, cfg) {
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
        serverInfo: SERVER_INFO,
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
        tools: registry.list.map(({ name, description, inputSchema }) => ({
          name, description, inputSchema,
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
    try {
      const result = await tool.handler(args, cfg);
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
