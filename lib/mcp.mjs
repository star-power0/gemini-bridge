import { HttpError } from './config.mjs';
import { getFsTools } from './tools-fs.mjs';
import { getShellTools } from './tools-shell.mjs';
import { getAgentTools } from './agents.mjs';

const SERVER_INFO = { name: 'gemini-bridge', version: '0.1.1' };
const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INSTRUCTIONS = [
  'You are connected to gemini-bridge, a local Windows workspace & multi-agent orchestrator.',
  'Follow this 3-phase workflow automatically without asking the user which tool names to call:',
  '1) Understand first (read-only): When the user shares a local project path or asks about a codebase, proactively inspect structure, docs, and key source files with fs_list, fs_glob, fs_search, fs_read, and git_status, then discuss and clarify requirements with the user before delegating implementation.',
  '2) Delegate implementation: Use fs_write/fs_edit for small doc/config fixes; after requirements are agreed, call agent_run (default agent: "codex") with a clear spec, constraints, and acceptance criteria.',
  '3) Verify & report back: If agent_run returns status="running", poll agent_status until completed. Always review last_message, git.diff / file_changes, and run shell_run tests when appropriate before summarizing results to the user. Use agent_resume with session_id for follow-up fixes.',
].join('\n');

export function buildToolRegistry() {
  const all = [...getFsTools(), ...getShellTools(), ...getAgentTools()];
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
