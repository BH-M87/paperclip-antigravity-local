import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { openGateway } from '../gateway.js';
import { assignedServer, finishAssignedTask } from '../assigned-mcp.js';

const sessionId = randomUUID();
const args = { domain: 'fixture' };
const input = { ToolName: 'fixture_count', ServerName: 'paperclip-assigned', Arguments: args };
function permission(changes = {}) {
  return { sessionId, options: [{ kind: 'allow_once', optionId: 'one' }, { kind: 'allow_always', optionId: 'all' }],
    toolCall: { name: 'call_mcp_tool', rawInput: input, args: input, toolCallId: randomUUID(),
      kind: 'execute', title: 'MCP Tool fixture_count', status: 'pending', ...changes } };
}

async function fixture(context, approval = false, browser = false) {
  const calls = [];
  const logs = [];
  const token = randomUUID();
  const upstream = createServer(async (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer ' + token);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(chunks));
    if (!id) return response.writeHead(202).end();
    const reply = { id, jsonrpc: '2.0' };
    if (method === 'initialize') reply.result = { capabilities: { tools: {} } };
    if (method === 'tools/list') reply.result = { tools: [
      { name: 'mcp.example-12345678:fixture-count', inputSchema: { type: 'object' } },
      ...(browser ? ['ego-open','ego-finish','ego-snapshot'].map(name => ({
        name: 'mcp.example-12345678:' + name, inputSchema: { type: 'object' },
      })) : []),
      { name: 'paperclip_get_prompt', inputSchema: { type: 'object' } },
    ] };
    if (method === 'tools/call') {
      calls.push(params);
      if (approval) reply.error = { code: -32000, data: { reasonCode: 'approval_required' } };
      else if (browser) {
        const data = { ok: !params.arguments.fail, closed: params.name.endsWith('ego-finish') };
        reply.result = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { structuredContent: data } };
      }
      else reply.result = { content: [{ type: 'text', text: '42' }] };
    }
    response.writeHead(reply.error ? 409 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  context.after(() => upstream.close());
  const server = { url: 'http://127.0.0.1:' + upstream.address().port + '/mcp/gateways/example', token };
  const relay = await openGateway(server, undefined, async message => logs.push(message));
  context.after(() => relay.close());
  const post = async (method, params, credential = relay.token) => fetch(relay.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const invoke = async values => (await (await post('tools/call', { name: 'fixture_count', arguments: values })).json()).result;
  return { relay, calls, logs, token, post, invoke };
}

test('only the exact active-session MCP request may pass once to Paperclip', async context => {
  const { relay, calls, post, invoke, token, logs } = await fixture(context);
  assert.notEqual(relay.token, token);
  assert.equal((await post('tools/list', {}, token)).status, 403);
  const catalog = (await (await post('tools/list')).json()).result.tools;
  assert.deepEqual(catalog.map(row => row.name), ['fixture_count']);
  assert.equal(relay.confirmed, false);
  const other = { ...input, ServerName: 'different' };
  const spoof = { ...input, ToolName: 'another_tool' };
  for (const changes of [{ kind: 'other' }, { name: 'run_command' }, { rawInput: other, args: other },
      { rawInput: spoof, args: spoof }, { args: {} }, { title: 'shell' }, { status: 'completed' }]) {
    assert.equal(relay.authorize(permission(changes), sessionId), null);
  }
  assert.equal(relay.authorize(permission(), randomUUID()), null);
  assert.equal(relay.authorize({ ...permission(), options: [{ kind: 'allow_always', optionId: 'all' }] }, sessionId), null);
  const request = permission();
  assert.equal(relay.authorize(request, sessionId), 'one');
  assert.equal(relay.authorize(request, sessionId), null);
  assert.equal((await invoke(args)).content[0].text, '42');
  assert.equal(relay.confirmed, true);
  assert.equal(relay.authorize(permission(), sessionId), null);
  assert.equal((await invoke(args)).isError, true);
  assert.deepEqual(calls, [{ name: 'mcp.example-12345678:fixture-count', arguments: args }]);
  assert(!JSON.stringify(logs).includes(token));
});

test('changed arguments cannot consume a one-time request', async context => {
  const { relay, calls, invoke } = await fixture(context);
  assert.equal(relay.authorize(permission(), sessionId), 'one');
  assert.equal((await invoke({ domain: 'different' })).isError, true);
  assert.equal(calls.length, 0);
  assert.equal(relay.confirmed, false);
});

test('approval waits remain pending and cannot trigger another tool call', async context => {
  const { relay, calls, invoke } = await fixture(context, true);
  assert.equal(relay.authorize(permission(), sessionId), 'one');
  const result = await invoke(args);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /approval required/);
  assert.equal(relay.confirmed, false);
  assert.equal(relay.authorize(permission(), sessionId), null);
  assert.equal(calls.length, 1);
});

test('only a confirmed browser-only run with open and close receipts is reviewable', async context => {
  for (const scenario of ['verified', 'missing-open', 'mixed', 'negative-receipt']) {
    const { relay, post } = await fixture(context, false, true);
    async function call(name, values = {}) {
      const args = { ServerName: 'paperclip-assigned', ToolName: name, Arguments: values };
      assert.equal(relay.authorize(permission({ rawInput: args, args, title: 'MCP Tool ' + name }), sessionId), 'one');
      const response = await post('tools/call', { name, arguments: values });
      assert.equal((await response.json()).result.isError, false);
    }
    if (scenario !== 'missing-open') await call('ego_open');
    assert.equal(relay.browserClosed, false);
    if (scenario === 'mixed') await call('fixture_count');
    if (scenario === 'negative-receipt') await call('ego_snapshot', {fail: true});
    await call('ego_finish');
    assert.equal(relay.browserClosed, scenario === 'verified');
  }
});

test('a checked-out Standard browser result can only be submitted for review', async context => {
  const issueId = randomUUID(), runId = randomUUID();
  const ctx = { runId, authToken: randomUUID(), agent: { id: 'agent', companyId: 'company' },
    context: { issueId, paperclipIssue: { id: issueId, workMode: 'standard' }, paperclipHarnessCheckedOut: true,
      wakeReason: 'issue_assigned' } };
  const issue = { id: issueId, workMode: 'standard', assigneeAgentId: 'agent', companyId: 'company',
    checkoutRunId: runId, executionRunId: runId, status: 'in_progress', executionPolicy: { stages: [] } };
  const writes = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!options.method) return Response.json(issue);
    writes.push(JSON.parse(options.body));
    return Response.json({status:'in_review',assigneeUserId:'requester'});
  });
  const finish = browserReview => finishAssignedTask(ctx, { url: 'http://localhost:3100/mcp/gateways/test' },
    { browserReview, status: async () => {} }, {exitCode:0, summary:'Checked'});
  await finish(true);
  issue.executionPolicy = null;
  await finish(true);
  issue.createdByUserId = 'requester';
  await finish(false);
  assert.equal(writes.length,0);
  await finish(true);
  assert.deepEqual(writes,[{ status:'in_review', comment:'Checked', assigneeAgentId:null, assigneeUserId:'requester' }]);
});

test('a disposition repair cannot replay tools and only an owned Ask can be completed', async context => {
  const issueId = randomUUID();
  const runId = randomUUID();
  const ctx = { config: { assignedMcp: true }, runId, authToken: randomUUID(), agent: { id: 'agent', companyId: 'company' },
    context: { issueId, paperclipIssue: { id: issueId, workMode: 'ask' }, paperclipHarnessCheckedOut: true,
      wakeReason: 'issue_disposition_repair' } };
  assert.throws(() => assignedServer(ctx), /replay/);
  ctx.context.wakeReason = 'issue_assigned';
  const issue = { id: issueId, workMode: 'ask', assigneeAgentId: 'agent', companyId: 'company',
    checkoutRunId: runId, executionRunId: randomUUID(), status: 'in_progress' };
  const methods = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    methods.push(options.method ?? 'GET');
    assert.equal(url.pathname, '/api/issues/' + issueId);
    assert.equal(options.headers['X-Paperclip-Run-Id'], runId);
    assert.equal(options.redirect, 'error');
    if (options.method === 'PATCH') {
      assert.deepEqual(JSON.parse(options.body), { status: 'done', comment: '42' });
      return Response.json({ status: 'done' });
    }
    return Response.json(issue);
  });
  const finish = completedAsk => finishAssignedTask(ctx, { url: 'http://localhost:3100/mcp/gateways/test' },
    { completedAsk, status: async () => {} }, { exitCode: 0, summary: '42' });
  await finish(false);
  await finish(true);
  assert.deepEqual(methods, ['GET']);
  issue.executionRunId = runId;
  await finish(true);
  assert.deepEqual(methods, ['GET', 'GET', 'PATCH']);
});
