import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createServerAdapter, instructionContext } from '../index.js';
import { realpath } from 'node:fs/promises';
import { parseModels, selectModel } from '../models.js';
import { parseStdoutLine } from '../ui-parser.js';
import { runningProcesses } from '@paperclipai/adapter-utils/server-utils';

const adapter = createServerAdapter();
const cwd = fileURLToPath(new URL('../', import.meta.url));
process.env.PATH = fileURLToPath(new URL('./bin', import.meta.url)) + ':' + process.env.PATH;
process.env.GEMINI_API_KEY = 'must-not-inherit';

function context(note = '') {
  const events = [], log = [], progress = [], meta = [], usage = [];
  return {
    runId: randomUUID(), authToken: 'fake-run-secret',
    agent: { companyId:'company', id:'employee', name:'Employee', adapterType:adapter.type },
    config: { cwd, model:'gemini-4-carbon', modelReasoningEffort:'high', timeoutSec:5, graceSec:1 },
    runtime: { taskKey:'alpha' },
    context: { issueId:'alpha', paperclipTaskMarkdown:'private task ' + note, paperclipWorkspace:{cwd, workspaceId:'work'} },
    getFreshSessionHandoff: async () => 'Earlier checkpoint',
    events, log, progress, meta, usage,
    onEvent: async data => events.push(data),
    onRuntimeProgress: async data => progress.push(data),
    onMeta: async data => meta.push(data),
    onLog: async (stream,line) => log.push(line),
    onUsage: async data => usage.push(data),
  };
}

test('registered adapter advertises model, effort and session capabilities', async () => {
  assert.equal(adapter.type,'antigravity_local');
  assert.equal(adapter.sessionManagement.supportsSessionResume,true);
  const checked = await adapter.testEnvironment(context());
  assert.equal(checked.status,'pass',JSON.stringify(checked));
  const schema = await adapter.getConfigSchema();
  assert.deepEqual(schema.fields.map(field=>field.key), ['model','modelReasoningEffort','cwd','timeoutSec','graceSec','assignedMcp']);
  assert.deepEqual(await adapter.listModels(),[{id:'gemini-4-carbon',label:'Gemini 4 Carbon'}]);
});

test('unsupported effort and wrong family never silently fall back', () => {
  const groups = parseModels('gemini-4-carbon-high\tGemini 4 Carbon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)');
  assert.throws(()=>selectModel(groups,{model:'cabin'}),/Unavailable/);
  assert.throws(()=>selectModel(groups,{model:'gemini-4-carbon',modelReasoningEffort:'xhigh'}),/supports/);
  assert.equal(selectModel(groups,{model:'gemini-4-neon',modelReasoningEffort:'xhigh'}).id,'gemini-4-neon-xhigh');
});

test('accept only the Paperclip-owned per-run copy or the original instruction root', async () => {
  const ctx=context();
  const copy=await realpath(cwd + '/tests');
  Object.assign(ctx.config,{ instructionsBundleMode:'managed', instructionsRootPath:copy+'/bin',
    instructionsFilePath:copy+'/role.md',instructionsEntryFile:'role.md' });
  ctx.context.paperclipWorkspace.agentHome=copy;
  assert.equal(await instructionContext(ctx,cwd),ctx);
  assert.equal((await adapter.execute(ctx)).errorCode,'antigravity_setup');
  ctx.context.paperclipWorkspace.agentHomeForPermissions=cwd;
  assert.equal((await instructionContext(ctx,cwd)).config.instructionsRootPath,copy);
  assert.match((await adapter.execute(ctx)).summary,/ROLE FRESH/);
  assert.equal(ctx.config.instructionsRootPath,copy+'/bin');
});

test('task, employee instructions, progress, UI parser and handoff all survive a real child process', async () => {
  const ctx = context();
  ctx.config.instructionsFilePath = fileURLToPath(new URL('./role.md',import.meta.url));
  ctx.config.env = { PAPERCLIP_WORKSPACE_CWD: cwd, UNRELATED_HOST_VARIABLE: 'must-not-inherit' };
  const result = await adapter.execute(ctx);
  assert.equal(result.exitCode,0);
  assert.equal(result.summary,'ROLE FRESH alpha [redacted]');
  assert.deepEqual(ctx.progress.map(update=>update.phase),['adapter_startup','finalize']);
  assert.equal(ctx.usage.length,1);
  assert.ok(ctx.events.length >= 2);
  const entries = ctx.log.flatMap(line=>parseStdoutLine(line,'now'));
  assert.equal(entries.at(-1).kind,'result');
  assert.equal(entries.at(-1).text,result.summary);
  assert.doesNotMatch(JSON.stringify([ctx.log,ctx.events,ctx.meta,result]),/fake-run-secret|private task|private tool|private thoughts/);
});

test('resume only the right task; subtract cumulative usage; no latest-session fallback',async () => {
  const first = await adapter.execute(context());
  const prior = adapter.sessionCodec.serialize(first.sessionParams);
  assert.ok(prior);
  const next = context();
  next.runtime.sessionParams = adapter.sessionCodec.deserialize(prior);
  const second = await adapter.execute(next);
  assert.equal(second.sessionId,first.sessionId);
  assert.equal(second.resultJson.resumed,true);
  assert.equal(second.summary,'alpha [redacted]');
  assert.deepEqual(second.usage,{inputTokens:3,outputTokens:2,cachedInputTokens:20});
  for (const change of [
    ctx=>ctx.agent.id='other', ctx=>ctx.agent.companyId='other', ctx=>ctx.context.issueId='other',
    ctx=>ctx.runtime.taskKey='other', ctx=>ctx.context.paperclipWorkspace.workspaceId='other',
    ctx=>ctx.context.paperclipWorkspace.cwd=process.cwd()+'/tests',
  ]) {
    const other = context();
    other.runtime.sessionParams = prior;
    other.runtime.sessionId = first.sessionId;
    change(other);
    const result = await adapter.execute(other);
    assert.equal(result.resultJson.resumed,false);
    assert.notEqual(result.sessionId,first.sessionId);
  }
});

test('reject remote execution, inherited keys, missing directories and mismatched session data',async () => {
  const ctx = context();
  assert.equal((await adapter.testEnvironment({...ctx,executionTarget:{kind:'remote'}})).status,'fail');
  ctx.config.env={ GOOGLE_API_KEY:'not-allowed' };
  assert.equal((await adapter.execute(ctx)).errorCode,'antigravity_setup');
  delete ctx.config.env;
  ctx.context.paperclipWorkspace.cwd='/nonexistent/antigravity-test-folder';
  assert.equal((await adapter.execute(ctx)).errorCode,'antigravity_setup');
  assert.equal(adapter.sessionCodec.deserialize({sessionId:'latest'}),null);
});

test('truncated output and quota errors are not successes or silently retried',async () => {
  const partial = await adapter.execute(context('simulate partial'));
  assert.notEqual(partial.exitCode,0);
  const ctx = context('simulate quota');
  const quota = await adapter.execute(ctx);
  assert.equal(quota.errorFamily,'provider_quota');
  assert.doesNotMatch(JSON.stringify([quota,ctx.log]),/fake-run-secret/);
});

test('operator abort and hard deadline both stop the child and free the run',async () => {
  const controller = new AbortController();
  const ctx = context('simulate hang');
  ctx.signal=controller.signal;
  ctx.onSpawn=async()=>controller.abort();
  const cancelled=await adapter.execute(ctx);
  assert.equal(cancelled.errorCode,'antigravity_cancelled');
  assert.equal(runningProcesses.has(ctx.runId),false);
  const slow=context('simulate hang');
  slow.config.timeoutSec=1;
  const result=await adapter.execute(slow);
  assert.equal(result.timedOut,true);
  assert.equal(runningProcesses.has(slow.runId),false);
});
