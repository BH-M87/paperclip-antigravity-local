import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerAdapter } from '../index.js';

const adapter = createServerAdapter();
const key = 'fixture/team/probe';
process.env.PATH = fileURLToPath(new URL('./bin', import.meta.url)) + ':' + process.env.PATH;
process.env.PAPERCLIP_API_URL = 'http://127.0.0.1:3100';

function mockGateway(t) {
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const { id, method } = JSON.parse(body);
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = method === 'initialize' ? { capabilities: { tools: {} } } :
      { tools: [{ name: 'mcp.fixture:probe', inputSchema: { type: 'object' } }] };
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  return { getServers: () => [{ name: 'paperclip-assigned', connectionId: 'assignment:test',
    url: process.env.PAPERCLIP_API_URL + '/mcp/gateways/test', token: 'fake-gateway-token' }] };
}

async function fixture(t, assignedMcp = false) {
  const root = await mkdtemp(join(tmpdir(), 'agy-execute-test-'));
  const cwd = join(root, 'workspace');
  const temp = join(root, 'tmp');
  const source = join(root, 'source');
  const refs = join(source, 'assets');
  const previousTmp = process.env.TMPDIR;
  t.after(async () => {
    if (previousTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmp;
    await rm(root, { recursive: true, force: true });
  });
  for (const dir of [cwd, temp, source, refs]) await mkdir(dir);
  process.env.TMPDIR = temp;
  await writeFile(join(source, 'SKILL.md'), '---\nname: probe\n---\nprivate skill body');
  const note = join(source, 'note.txt');
  await writeFile(note, 'first');
  await symlink(note, join(refs, 'note.txt'));
  await symlink(refs, join(source, 'refs'));
  const skill = { key, runtimeName: 'probe', source: join(root, 'link'), versionId: 'v1' };
  await symlink(source, skill.source);
  const defaults = ['paperclip', 'complain', 'suggestion-box'].map(runtimeName =>
    ({ key: 'paperclipai/paperclip/' + runtimeName, runtimeName, source }));
  const config = { cwd, timeoutSec: 5, graceSec: 1, assignedMcp,
    paperclipRuntimeSkills: [skill, ...defaults],
    paperclipSkillSync: { desiredSkills: [key] } };
  const runtimeMcp = assignedMcp ? mockGateway(t) : undefined;
  async function run({ previous, message = '', controller, adapterConfig, skillSelectionSnapshot } = {}) {
    let args, promptChars;
    let spawned = false;
    const log = [];
    const result = await adapter.execute({
      runId: randomUUID(), authToken: 'fake-run-secret', config, runtimeMcp,
      agent: { id: 'employee', companyId: 'company', name: 'Employee', adapterType: adapter.type, adapterConfig },
      runtime: { taskKey: 'task', sessionParams: previous?.sessionParams },
      context: { issueId: 'task', skillSelectionSnapshot, paperclipTaskMarkdown: 'private task verify fixture mount ' + message },
      onMeta: async data => { args = data.commandArgs; promptChars = data.promptMetrics.promptChars; log.push(data); },
      onLog: async (_, line) => log.push(line),
      onEvent: async event => log.push(event),
      signal: controller?.signal,
      onSpawn: async () => { spawned = true; controller?.abort(); },
    });
    assert.doesNotMatch(JSON.stringify([log, result]), /fake-run-secret|fake-gateway-token|private skill body/);
    assert.deepEqual(await readdir(cwd), [], 'the project must stay untouched');
    assert.deepEqual(await readdir(temp), [], 'cleanup must also cover setup failures');
    const index = args?.indexOf('--add-dir') ?? -1;
    const mount = index >= 0 ? args[index + 1] : null;
    if (mount) await assert.rejects(readdir(mount), { code: 'ENOENT' });
    return { ...result, args, mount, promptChars, spawned };
  }
  return { config, defaults, skill, note, run };
}

for (const acp of [false, true]) {
  test((acp ? 'ACP' : 'stream-json') + ' receives real skill files and a prompt index only for explicit assignments', async t => {
    const { config, run } = await fixture(t, acp);
    const mounted = await run();
    assert.equal(mounted.exitCode, 0, mounted.errorMessage);
    assert.equal(mounted.args[0] === 'acp', acp);
    assert.ok(mounted.mount);
    assert.match(mounted.summary, /^MOUNTED /);
    if (acp) {
      const resumed = await run({ previous: mounted });
      assert.equal(resumed.sessionId, mounted.sessionId);
      assert.equal(resumed.resultJson.resumed, true);
      assert.notEqual(resumed.mount, mounted.mount);
    }
    delete config.paperclipSkillSync;
    const empty = await run({ previous: mounted });
    assert.equal(empty.exitCode, 0, empty.errorMessage);
    assert.ok(!empty.args.includes('--add-dir'));
    assert.doesNotMatch(empty.summary, /^MOUNTED /);
    assert.equal(empty.resultJson.resumed, false);
    assert.notEqual(empty.sessionParams.scope, mounted.sessionParams.scope);
  });
}

test('assigned MCP ignores server-injected operational and feedback skills but keeps explicit bindings', async t => {
  const { config, defaults, run } = await fixture(t, true);
  config.paperclipSkillSync.desiredSkills = defaults.map(entry => entry.key);
  const result = await run({ adapterConfig: {}, skillSelectionSnapshot: true });
  assert.equal(result.exitCode, 0, result.errorMessage);
  assert.ok(!result.args.includes('--add-dir'));
  config.paperclipSkillSync.desiredSkills.push(key);
  const adapterConfig = { paperclipSkillSync: { desiredSkills: [key] } };
  const explicit = await run({ adapterConfig, skillSelectionSnapshot: true });
  assert.equal(explicit.exitCode, 0, explicit.errorMessage);
  assert.match(explicit.summary, /^MOUNTED /);
});

test('session reuse is independent of the ephemeral path and resets on skill addition, upgrade and file changes', async t => {
  const { config, skill, note, run } = await fixture(t);
  config.paperclipSkillSync.desiredSkills = [];
  const empty = await run();
  assert.equal(empty.exitCode, 0);
  assert.ok(!empty.args.includes('--add-dir'));
  config.paperclipSkillSync.desiredSkills.push(key);
  const first = await run({ previous: empty });
  assert.equal(first.resultJson.resumed, false);
  const same = await run({ previous: first });
  assert.notEqual(first.mount, same.mount);
  assert.equal(same.resultJson.resumed, true);
  assert.equal(same.sessionId, first.sessionId);
  skill.versionId = 'v2';
  const upgraded = await run({ previous: same });
  await writeFile(note, 'updated');
  const edited = await run({ previous: upgraded });
  for (const [before, after] of [[empty, first], [same, upgraded], [upgraded, edited]]) {
    assert.equal(after.exitCode, 0, after.errorMessage);
    assert.equal(after.resultJson.resumed, false);
    assert.notEqual(after.sessionParams.scope, before.sessionParams.scope);
    assert.notEqual(after.sessionId, before.sessionId);
  }
});

test('a failed or cancelled child leaves no mount or exposed credential', async t => {
  const { run } = await fixture(t);
  const quota = await run({ message: 'simulate quota' });
  assert.ok(quota.mount);
  assert.equal(quota.errorCode, 'antigravity_quota');
  const cancelled = await run({ message: 'simulate hang', controller: new AbortController() });
  assert.ok(cancelled.mount);
  assert.equal(cancelled.errorCode, 'antigravity_cancelled');
});

test('ACP counts tool guidance in the prompt cap and cleans up on rejection and cancellation', async t => {
  const { run } = await fixture(t, true);
  const cancelled = await run({ controller: new AbortController() });
  assert.ok(cancelled.mount && cancelled.spawned);
  assert.equal(cancelled.errorCode, 'antigravity_cancelled');
  // Keep the base prompt just under the cap. Adding ACP tool guidance must reject it before spawn.
  const oversized = await run({ message: 'x'.repeat(512 * 1024 - cancelled.promptChars - 100) });
  assert.ok(oversized.mount);
  assert.equal(oversized.spawned, false);
  assert.equal(oversized.errorCode, 'antigravity_setup');
  assert.match(oversized.errorMessage, /512 KiB/);
});

test('traversal and missing SKILL.md fail before dispatch without leaking credentials or partial mounts', async t => {
  const { config, skill, run } = await fixture(t);
  const invalid = { ...skill, key: 'fixture/team/z-bad' };
  config.paperclipRuntimeSkills.push(invalid);
  config.paperclipSkillSync.desiredSkills.push(invalid.key);
  for (const runtimeName of ['../fake-run-secret', '.', '..', 'x'.repeat(129), 'probe', 'bad']) {
    invalid.runtimeName = runtimeName;
    if (runtimeName === 'bad') invalid.source = config.cwd;
    const result = await run();
    assert.equal(result.errorCode, 'antigravity_setup', runtimeName);
    assert.equal(result.args, undefined);
  }
});
