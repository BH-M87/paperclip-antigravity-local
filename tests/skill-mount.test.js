import test from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServerAdapter } from '../index.js';
import { materializeRuntimeSkills } from '../skills.js';
import { composePrompt, scopeFor } from '../context.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agy-bundle-test-'));
  const home = process.env.HOME, temp = process.env.TMPDIR;
  t.after(async () => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    if (temp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = temp;
    await rm(root, { recursive: true, force: true });
  });
  process.env.HOME = root;
  process.env.TMPDIR = join(root, 'tmp');
  await mkdir(process.env.TMPDIR);
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'SKILL.md'), 'x');
  const skill = { key: 'team/demo', runtimeName: 'demo', versionId: 'v1', source };
  const config = { paperclipRuntimeSkills: [skill], paperclipSkillSync: { desiredSkills: [skill.key] } };
  return { root, source, skill, config };
}

test('list and sync report ephemeral assignments and read-only host skills without installing files', async t => {
  const { root, config, skill } = await fixture(t);
  const home = join(root, '.agents', 'skills');
  await mkdir(join(home, 'external'), { recursive: true });
  config.paperclipRuntimeSkills.push(
    { key: 'team/missing', runtimeName: 'missing', source: '/absent', sourceStatus: 'missing' },
    { key: 'paperclipai/paperclip/paperclip', runtimeName: 'paperclip', source: '/unmaterialized' },
  );
  config.paperclipSkillSync.desiredSkills = [{ key: '/demo', versionId: 'v1' }, 'team/missing'];
  const adapter = createServerAdapter();
  assert.ok(!adapter.requiresMaterializedRuntimeSkills);
  const snapshot = await adapter.listSkills({ config });
  assert.deepEqual(await adapter.syncSkills({ config }, []), snapshot);
  assert.equal(snapshot.adapterType, adapter.type);
  assert.equal(snapshot.supported, true);
  assert.equal(snapshot.mode, 'ephemeral');
  assert.deepEqual(snapshot.desiredSkills, [skill.key, 'team/missing']);
  const entries = Object.fromEntries(snapshot.entries.map(entry => [entry.runtimeName, entry]));
  assert.equal(entries.demo.state, 'configured');
  assert.equal(entries.demo.versionId, 'v1');
  assert.equal(entries.missing.state, 'missing');
  assert.equal(entries.paperclip.state, 'available');
  assert.equal(entries.external.state, 'external');
  assert.equal(entries.external.readOnly, true);
  assert.equal(entries.external.locationLabel, '~/.agents/skills');
  assert.deepEqual(await readdir(home), ['external']);
  config.paperclipSkillSync.desiredSkills = ['team/missing'];
  assert.equal(await materializeRuntimeSkills(config), null);
  assert.deepEqual(await readdir(tmpdir()), []);
});

test('parallel mounts are private and deterministic across input order and source aliases', async t => {
  const { root, source, skill, config } = await fixture(t);
  const alias = join(root, 'alias');
  await symlink(source, alias);
  const other = { ...skill, key: 'team/other', runtimeName: 'other', source: alias };
  config.paperclipSkillSync.desiredSkills.push(other.key);
  const [a, b] = await Promise.all([[skill, other], [other, skill]].map(paperclipRuntimeSkills =>
    materializeRuntimeSkills({ ...config, paperclipRuntimeSkills })));
  assert.notEqual(a.dir, b.dir);
  assert.equal((await lstat(a.dir)).mode & 0o777, 0o700);
  assert.match(a.digest, /^[a-f0-9]{64}$/);
  assert.equal(a.digest, b.digest);
  assert.deepEqual(a.entries.map(e => e.key), [skill.key, other.key]);
  await a.cleanup();
  assert.equal(await readFile(b.entries[1].skillMdPath, 'utf8'), 'x');
  await b.cleanup();
  assert.deepEqual(await readdir(tmpdir()), []);
});

test('broken links, cycles, host files and ignored directories never enter the bundle or its digest', async t => {
  const { source, config } = await fixture(t);
  await writeFile(join(source, 'script'), 'tool', { mode: 0o755 });
  const before = await materializeRuntimeSkills(config);
  await before.cleanup();
  for (const name of ['.git', 'node_modules', '__pycache__']) {
    await mkdir(join(source, name));
    await writeFile(join(source, name, 'ignored'), 'ignored');
  }
  await writeFile(join(source, '.DS_Store'), 'ignored');
  for (const [name, target] of Object.entries({ loop: '.', self: 'self', broken: 'absent', host: '..', git: '.git/ignored' })) {
    await symlink(target, join(source, name));
  }
  const after = await materializeRuntimeSkills(config);
  assert.equal(after.digest, before.digest);
  const dir = dirname(after.entries[0].skillMdPath);
  assert.deepEqual((await readdir(dir)).sort(), ['SKILL.md', 'script']);
  assert.ok((await lstat(join(dir, 'script'))).mode & 0o100);
  await after.cleanup();
});

test('a bundle cannot contain its own mount or use a directory or external file as SKILL.md', async t => {
  const { root, source, config } = await fixture(t);
  const temp = tmpdir();
  process.env.TMPDIR = source;
  await assert.rejects(materializeRuntimeSkills(config), /temporary directory/);
  assert.deepEqual(await readdir(source), ['SKILL.md']);
  process.env.TMPDIR = temp;
  const file = join(source, 'SKILL.md');
  await rm(file);
  await mkdir(file);
  await assert.rejects(materializeRuntimeSkills(config), /regular SKILL.md/);
  await rm(file, { recursive: true });
  await writeFile(join(root, 'private'), 'not part of the skill');
  await symlink('../private', file);
  await assert.rejects(materializeRuntimeSkills(config), /inside its skill/);
  assert.deepEqual(await readdir(temp), []);
});

test('200 files and 16 MiB are inclusive per-skill limits, failures leave no partial mount', async t => {
  const { source, config } = await fixture(t);
  const file = join(source, 'SKILL.md');
  const max = 16 * 1024 * 1024;
  await truncate(file, max);
  await Promise.all(Array.from({ length: 199 }, (_, i) => writeFile(join(source, String(i)), '')));
  const valid = await materializeRuntimeSkills(config);
  assert.equal((await lstat(valid.entries[0].skillMdPath)).size, max);
  await valid.cleanup();
  await truncate(file, max + 1);
  await assert.rejects(materializeRuntimeSkills(config), /16 MiB/);
  await truncate(file, 1);
  await writeFile(join(source, 'extra'), '');
  await assert.rejects(materializeRuntimeSkills(config), /200 files/);
  assert.deepEqual(await readdir(tmpdir()), []);
});

test('an explicitly selected legacy skill survives server defaults alongside run-scoped skills', async t => {
  const { config, source } = await fixture(t);
  for (const runtimeName of ['paperclip', 'complain', 'suggestion-box']) {
    const key = 'paperclipai/paperclip/' + runtimeName;
    config.paperclipRuntimeSkills.push({ key, runtimeName, source });
    config.paperclipSkillSync.desiredSkills.push(key);
  }
  const agentConfig = { paperclipSkillSync: { desiredSkills: ['paperclip'] } };
  const mount = await materializeRuntimeSkills(config, { agentConfig });
  assert.deepEqual(mount.entries.map(e => e.runtimeName), ['paperclip', 'demo']);
  await mount.cleanup();
});

test('connector-only instructions appear once on fresh and resumed turns, preserving the brief and byte cap', async () => {
  const wake = { connectorSkillInstructions: 'Use the assigned connector.' };
  const ctx = { agent: { companyId: 'co', id: 'id' }, runtime: { taskKey: 'task' }, config: {},
    context: { prompt: 'Run the example.', paperclipWake: wake } };
  const scope = scopeFor(ctx, '/work', 'model');
  for (const resumed of [false, true]) {
    const prompt = await composePrompt(ctx, '/work', resumed);
    assert.match(prompt, /Run the example\.[\s\S]*## Assigned Paperclip Skills/);
    assert.equal(prompt.split('Use the assigned connector.').length, 2);
    assert.equal(wake.connectorSkillInstructions, 'Use the assigned connector.');
  }
  wake.connectorSkillInstructions = '';
  assert.notEqual(scopeFor(ctx, '/work', 'model'), scope);
  const plain = await composePrompt(ctx, '/work', false);
  assert.doesNotMatch(plain, /Assigned Paperclip Skills/);
  ctx.context.prompt += 'x'.repeat(512 * 1024 - Buffer.byteLength(plain));
  assert.equal(Buffer.byteLength(await composePrompt(ctx, '/work', false)), 512 * 1024);
  const mount = { entries: [{ key: 'demo', skillMdPath: '/tmp/demo/SKILL.md' }] };
  await assert.rejects(composePrompt(ctx, '/work', false, mount), /512 KiB/);
  ctx.context.prompt = ctx.context.prompt.slice(0, -2) + '技';
  await assert.rejects(composePrompt(ctx, '/work', false), /512 KiB/);
});
