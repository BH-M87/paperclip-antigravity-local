import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

function aliases(tools) {
  const catalog = new Map();
  for (const tool of tools) {
    const match = /^(?:mcp|app)\.[a-z0-9-]+:([a-z0-9-]+)$/.exec(tool.name);
    if (!match || tool.inputSchema?.type !== 'object') continue;
    const alias = match[1].replaceAll('-', '_');
    if (catalog.has(alias)) throw new Error('Ambiguous assigned tool name.');
    catalog.set(alias, tool);
  }
  if (!catalog.size) throw new Error('No supported assigned tools.');
  return catalog;
}

function failure(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function readRequest(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) throw new Error('Oversized MCP request.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function openGateway(server, signal, status) {
  const controller = new AbortController();
  let sequence = 0;
  const upstream = async (method, params) => {
    const id = method === 'notifications/initialized' ? undefined : ++sequence;
    const response = await fetch(server.url, {
      method: 'POST', redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + server.token },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (id === undefined && response.ok) return;
    const reply = await response.json();
    if (reply.jsonrpc !== '2.0' || reply.id !== id) throw new Error('Invalid gateway reply.');
    if (!response.ok || reply.error) {
      if (method === 'tools/call' && ['approval_required', 'formal_approval_required'].includes(reply.error?.data?.reasonCode)) {
        await status('Waiting for Paperclip approval');
        return failure('Paperclip approval required. Stop and wait for the user. Do not retry.');
      }
      throw new Error('Paperclip gateway refused the request.');
    }
    return reply.result;
  };
  const init = await upstream('initialize', { protocolVersion: '2025-03-26', capabilities: {},
    clientInfo: { name: 'paperclip-antigravity-local', version: '0.2.1' } });
  if (!init?.capabilities?.tools) throw new Error('Tool discovery unavailable.');
  await upstream('notifications/initialized', {});
  const catalog = aliases((await upstream('tools/list', {})).tools);
  const offered = Array.from(catalog, ([name, tool]) => ({
    name, description: tool.description, inputSchema: tool.inputSchema,
  }));
  const token = randomBytes(32).toString('hex');
  const tickets = new Map();
  const granted = new Set();
  const used = [];
  let blocked = false;
  let active = 0;
  let completed = 0;
  let browserOnly = true;
  let browserOpened = false;
  let browserClosed = false;
  const authorize = (params, sessionId) => {
    const call = params?.toolCall;
    const raw = call?.rawInput;
    const option = params?.options?.find(entry => entry.kind === 'allow_once');
    if (!sessionId || params?.sessionId !== sessionId || blocked || call?.name !== 'call_mcp_tool' ||
        call.kind !== 'execute' || call.status !== 'pending' || !call.toolCallId || granted.has(call.toolCallId) ||
        raw?.ServerName !== 'paperclip-assigned' || !catalog.has(raw.ToolName) ||
        call.title !== 'MCP Tool ' + raw.ToolName || !isDeepStrictEqual(raw, call.args) ||
        typeof option?.optionId !== 'string' || !option.optionId) return null;
    const args = raw.Arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args) || used.length >= 32 ||
        used.some(item => item.name === raw.ToolName && isDeepStrictEqual(item.args, args))) return null;
    const ticket = { name: raw.ToolName, args };
    used.push(ticket);
    granted.add(call.toolCallId);
    tickets.set(call.toolCallId, ticket);
    return option.optionId;
  };
  async function invoke(params) {
    const ticket = [...tickets].find(([, item]) => item.name === params?.name &&
      isDeepStrictEqual(item.args, params.arguments ?? {}));
    if (blocked || !ticket || signal?.aborted || active) {
      blocked = true;
      return failure('No matching one-time request or another call is pending. Stop.');
    }
    tickets.delete(ticket[0]);
    active++;
    const name = catalog.get(params.name).name;
    try {
      const result = await upstream('tools/call', { name, arguments: ticket[1].args });
      if (params.name.startsWith('ego_')) {
        let receipt = result.structuredContent?.structuredContent ?? result.structuredContent;
        if (receipt == null) {
          try { receipt = JSON.parse(result.content?.[0]?.text); } catch { receipt = null; }
        }
        if (receipt?.ok !== true || receipt.handedOff || result.isError) browserOnly = false;
        if (params.name === 'ego_open') browserOpened = receipt?.ok === true;
        browserClosed = params.name === 'ego_finish' && receipt?.closed === true;
      } else {
        browserOnly = false;
      }
      if (result.isError) blocked = true;
      else completed++;
      await status('Paperclip tool · ' + params.name + (result.isError ? ' · stopped' : ' · completed'));
      return { content: result.content, isError: Boolean(result.isError) };
    } catch {
      blocked = true;
      await status('Paperclip tool · failed or unverified');
      return failure('Paperclip refused the request or the result is unknown. Stop. Do not retry.');
    } finally {
      active--;
    }
  }
  const relay = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + token || request.url !== '/mcp' || request.headers.origin) {
      response.writeHead(403).end();
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    try {
      const { jsonrpc, id, method, params } = await readRequest(request);
      if (jsonrpc !== '2.0') throw new Error();
      if (id == null) {
        response.writeHead(202).end();
        return;
      }
      const reply = { jsonrpc, id };
      if (method === 'initialize') reply.result = { protocolVersion: '2025-06-18', capabilities: { tools: {} },
        serverInfo: { name: 'paperclip-assigned', version: '1.0.0' } };
      else if (method === 'tools/list') reply.result = { tools: offered };
      else if (method === 'tools/call') reply.result = await invoke(params);
      else if (method === 'ping') reply.result = {};
      else reply.error = { code: -32601, message: 'Unsupported method' };
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply).replaceAll(server.token, '[redacted]'));
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: 'http://127.0.0.1:' + relay.address().port + '/mcp', token, names: [...catalog.keys()], authorize,
    get confirmed() { return !blocked && !active && completed > 0 && completed === used.length; },
    get browserClosed() { return this.confirmed && browserOnly && browserOpened && browserClosed; },
    close() {
      blocked = true;
      controller.abort();
      tickets.clear();
      relay.close();
      relay.closeAllConnections();
    },
  };
}
