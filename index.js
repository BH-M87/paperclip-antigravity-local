import { getAdapterSessionManagement } from '@paperclipai/adapter-utils/session-compaction';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { catalog, getConfigSchema, inspectCli, listModels, selectModel, type } from './models.js';
import { composePrompt, executionEnv, scopeFor, sessionCodec, workDirectory } from './context.js';
const revision = new URL(import.meta.url).search;
const { runTurn } = await import('./run.js' + revision);
const { Turn } = await import('./stream.js' + revision);
const { assignedServer, acpTurn, finishAssignedTask } = await import('./assigned-mcp.js' + revision);
const { openGateway } = await import('./gateway.js' + revision);

function assertLocal(ctx) {
  if ((ctx.executionTarget && ctx.executionTarget.kind !== 'local') || ctx.executionTransport?.remoteExecution) {
    throw new Error('Antigravity Local requires a local execution environment.');
  }
  const authOverride = Object.keys(ctx.config.env ?? {}).some(key =>
    /^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|ANTIGRAVITY_API_KEY|AGY_API_KEY)$/i.test(key));
  if (ctx.managedAiCredentialHome || ctx.config.managedAiConnection || authOverride) {
    throw new Error('Use host agy login only. Remove managed credentials and Google API keys.');
  }
}

export async function instructionContext(ctx, cwd) {
  const { config, context, runId } = ctx;
  const file = config.instructionsFilePath;
  if (!file || config.instructionsBundleMode !== 'managed' || !/^[a-zA-Z0-9_-]{1,128}$/.test(runId)) return ctx;
  const workspace = context.paperclipWorkspace ?? {};
  const roots = [path.join(cwd, '.paperclip-runtime', 'instruction-edits-' + runId, 'instructions')];
  if (workspace.agentHome && Object.hasOwn(workspace, 'agentHomeForPermissions')) {
    roots.push(workspace.agentHome);
  }
  const entry = config.instructionsEntryFile || 'AGENTS.md';
  for (const root of roots) {
    if (path.resolve(file) !== path.resolve(root, entry)) continue;
    if (await realpath(root) !== root) throw new Error('Unexpected linked instruction directory.');
    return { ...ctx, config: { ...config, instructionsRootPath: root } };
  }
  return ctx;
}

export async function testEnvironment(ctx) {
  const checks = [];
  try {
    assertLocal(ctx);
    const version = await inspectCli(['--version']);
    if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error('Unexpected agy version.');
    checks.push({ level: 'info', code: 'agy_version', message: 'Antigravity CLI ' + version.split('\n')[0] });
    if (ctx.config.cwd) {
      await workDirectory(ctx.config);
      checks.push({ level: 'info', code: 'agy_workspace', message: 'Local work directory is accessible.' });
    }
    const model = selectModel(await catalog(true), ctx.config);
    checks.push({ level: 'info', code: 'agy_catalog', message: 'Local agy lists ' + model.id + '. No prompt was sent.' });
  } catch (error) {
    checks.push({ level: 'error', code: 'agy_setup', message: error.code ? 'Check the local agy executable and workspace.' : error.message });
  }
  return { adapterType: type, status: checks.some(check => check.level === 'error') ? 'fail' : 'pass',
    testedAt: new Date().toISOString(), checks };
}

export async function execute(ctx) {
  let invoked = false;
  let relay;
  try {
    assertLocal(ctx);
    ctx.signal?.throwIfAborted();
    const cwd = await workDirectory(ctx.config, ctx.context.paperclipWorkspace);
    const model = selectModel(await catalog(), ctx.config);
    const gateway = assignedServer(ctx);
    const scope = scopeFor(ctx, cwd, gateway ? model.id + ':' + gateway.connectionId : model.id);
    const candidate = sessionCodec.deserialize(ctx.runtime.sessionParams);
    const previous = scope && candidate?.scope === scope && candidate.cwd === cwd ? candidate : null;
    const prompt = await composePrompt(await instructionContext(ctx, cwd), cwd, Boolean(previous));
    const args = gateway ? ['acp', '--sandbox', '--disable-telemetry'] :
      ['--sandbox', '--disable-slash-commands', '--output-format', 'stream-json', '--model', model.id];
    if (!gateway && model.effort !== 'auto') args.push('--effort', model.effort);
    if (!gateway && previous) args.push('--conversation', previous.sessionId);
    const turn = new Turn(ctx, model, previous);
    await ctx.onMeta?.({ adapterType: type, command: 'agy', commandArgs: args, cwd,
      promptMetrics: { promptChars: prompt.length },
      commandNotes: ['Signed-in host CLI, sandboxed. Assignment and instructions supplied through stdin.'] });
    await ctx.onRuntimeProgress?.({ phase: 'adapter_startup', message: 'Starting ' + model.id });
    if (ctx.runtime.sessionParams && !previous) await turn.status('Context changed. Starting a new conversation.');
    invoked = true;
    if (gateway) {
      await turn.status('Discovering assigned Paperclip tools');
      relay = await openGateway(gateway, ctx.signal, message => turn.status(message));
      await turn.status('Assigned tool count · ' + relay.names.length);
    }
    const protocol = relay ? acpTurn({ server: relay, cwd, prompt, turn }) : null;
    const result = await runTurn(ctx, args, cwd, executionEnv(ctx, cwd), prompt, turn, protocol);
    await ctx.onRuntimeProgress?.({ phase: 'finalize', message: 'Collecting Antigravity result' });
    const report = await turn.finish(result, scope, cwd);
    if (gateway) await finishAssignedTask(ctx, gateway, turn, report);
    return report;
  } catch (error) {
    const cancelled = ctx.signal?.aborted;
    return { exitCode: 1, signal: null, timedOut: false,
      errorCode: cancelled ? 'antigravity_cancelled' : invoked ? 'antigravity_runtime' : 'antigravity_setup',
      errorMessage: cancelled ? 'Cancelled.' : invoked ? 'Check the run before retrying; completion could not be confirmed.'
        : error.code ? 'Check the local working directory and agent instructions.' : error.message };
  } finally {
    relay?.close();
  }
}

export function createServerAdapter() {
  return {
    type, execute, testEnvironment, sessionCodec,
    async getConfigSchema() {
      const schema = await getConfigSchema();
      schema.fields.push({ key: 'assignedMcp', type: 'toggle', label: 'Use assigned Paperclip tools', default: false,
        hint: 'Use sandboxed agy acp with a run-scoped, local Paperclip gateway. Requires assigned tools.' });
      return schema;
    },
    sessionManagement: getAdapterSessionManagement('gemini_local'),
    supportsInstructionsBundle: true, instructionsPathKey: 'instructionsFilePath',
    supportsLocalAgentJwt: true, supportsToolRefreshOnResume: true, runtimeToolDelivery: 'environment',
    listModels: () => listModels(), refreshModels: () => listModels(true),
    agentConfigurationDoc: [
      'Antigravity Local · agy CLI (macOS local host only). Sign in with agy login on the host.',
      'Choose a model family and a supported modelReasoningEffort. Defaults: gemini-4-carbon / high.',
      'Use a dedicated absolute cwd. Project workspaces take precedence. Never configure a Google API key.',
      'Session reuse is limited to the same company, employee, task, workspace, directory and model.',
      'The environment check reads the model catalog without starting a billable turn.',
    ].join('\n'),
  };
}
