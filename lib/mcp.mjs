import { HttpError } from './config.mjs';
import { getFsTools } from './tools-fs.mjs';
import { getShellTools } from './tools-shell.mjs';
import { getAgentTools, recordDirectFileChange, recordDirectCommand } from './agents.mjs';

const SERVER_INFO = { name: 'gemini-bridge', version: '0.2.0' };
const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INSTRUCTIONS = [
  'You are connected to gemini-bridge, a local Windows workspace & multi-agent orchestrator.',
  'Follow this 3-phase workflow automatically without asking the user which tool names to call:',
  '1) Understand first (read-only): Explore structure, docs, and key source files with fs_list/fs_glob/fs_search/fs_read/git_status, then align requirements with the user before writing code.',
  '2) Delegate with crystal-clear specs: After agreement, use fs_write/fs_edit for tiny doc/config fixes, or agent_run (default agent: "codex") for implementation. Always structure agent_run prompts cleanly: Goal, Target Files, Constraints, and Verification steps.',
  '3) Concise verification & drill-down: Poll agent_status until completed. Default output gives concise essence (last_message, commands_summary with exit codes & failure tails, files_touched, key_steps, diffStat) to save your quota. Whenever the user asks for deeper details, reasoning, command logs, or exact diffs, call agent_status(task_id, include_details=true, include_diff=true) or git_diff/fs_read.',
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
