import { validSessionId } from './context.js';

const metrics = ['inputTokens', 'outputTokens', 'cachedInputTokens'];

function counts(usage) {
  if (!usage) return null;
  const values = { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cachedInputTokens: usage.cache_read_tokens ?? 0 };
  return metrics.every(key => Number.isSafeInteger(values[key]) && values[key] >= 0) ? values : null;
}

function classify(message) {
  if (/conversation.*(?:not found|does not exist|unknown|cannot be loaded)|unknown conversation/i.test(message)) {
    return ['antigravity_session_missing', 'Conversation unavailable. Start a fresh turn after checking prior effects.'];
  }
  if (/authenticat|not logged in|login required|agy login|sign in|unauthorized|\b401\b/i.test(message)) {
    return ['antigravity_auth_required', 'Sign in with agy login on the Paperclip host.'];
  }
  if (/quota|rate limit|RESOURCE_EXHAUSTED|\b429\b/i.test(message)) {
    return ['antigravity_quota', 'Google usage limit reached. Check the local subscription.'];
  }
  if (/permission|approval|denied/i.test(message)) {
    return ['antigravity_permission', 'Antigravity requires permission. Review the task before retrying.'];
  }
  return ['antigravity_failed', 'Antigravity did not return a successful result.'];
}

function sanitize(text, secrets) {
  let safe = String(text ?? '');
  for (const value of secrets) if (value) safe = safe.replaceAll(value, '[redacted]');
  return safe.replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b((?:PAPERCLIP_API_KEY|PAPERCLIP_RUNTIME_TOOLS_TOKEN|GEMINI_API_KEY|GOOGLE_API_KEY)\s*[:=]\s*)[^\s]+/gi, '$1[redacted]');
}

export class Turn {
  constructor(ctx, model, previous) {
    this.ctx = ctx;
    this.model = model;
    this.previous = previous;
    this.steps = new Map();
    this.lastStep = '';
    this.errorHint = '';
    this.sessionId = null;
    this.result = null;
    this.output = '';
  }

  async status(message) {
    await this.ctx.onLog('stdout', JSON.stringify({ event: 'status', message }) + '\n');
    await this.ctx.onEvent?.({ eventType: 'antigravity.progress', stream: 'system', message });
  }

  async accept(line) {
    if (!line.trim()) return;
    let item;
    try { item = JSON.parse(line); } catch {
      this.errorHint = (this.errorHint + line.slice(0, 256)).slice(-1024);
      return;
    }
    if (this.result) throw new Error('Duplicate or late agy event.');
    if (item.event === 'init') {
      if (this.sessionId || !validSessionId(item.conversation_id) ||
          (this.previous && item.conversation_id !== this.previous.sessionId)) {
        throw new Error('Unexpected conversation ID.');
      }
      if (item.init?.model !== this.model.id) throw new Error('Unexpected model.');
      this.sessionId = item.conversation_id;
      await this.status(`${this.previous ? 'Resumed' : 'Started'} · ${this.model.id}`);
    }
    if (item.event === 'step_update') {
      const step = item.step_update;
      if (!this.sessionId || step?.conversation_id !== this.sessionId) throw new Error('Unexpected step identity.');
      const type = step.step_type;
      if (type === 'agent_response' && typeof step.text_delta === 'string') {
        this.output = (this.output + step.text_delta).slice(-512000);
      }
      if (step.state === 'DONE' && counts(step.usage)) this.steps.set(step.step_index, counts(step.usage));
      if (['user_input', 'system_message', 'thinking', 'reasoning'].includes(type)) return;
      const category = type === 'agent_response' ? 'Generating response' : 'Tool activity';
      const message = `${category} · step ${Number(step.step_index)} · ${step.state === 'DONE' ? 'done' : 'active'}`;
      if (this.lastStep !== message) await this.status(message);
      this.lastStep = message;
    }
    if (item.event === 'result') {
      if (item.result?.conversation_id && this.sessionId && item.result.conversation_id !== this.sessionId) {
        throw new Error('Unexpected result identity.');
      }
      this.result = item.result;
    }
  }

  usage(totals) {
    if (this.ctx.config.assignedMcp) return totals ?? undefined;
    if (totals && !this.previous) return totals;
    if (totals && this.previous?.totals && metrics.every(key => totals[key] >= this.previous.totals[key])) {
      return Object.fromEntries(metrics.map(key => [key, totals[key] - this.previous.totals[key]]));
    }
    if (!this.steps.size) return undefined;
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    for (const step of this.steps.values()) for (const key of metrics) usage[key] += step[key];
    return usage;
  }

  async finish(processResult, scope, cwd) {
    const { exitCode, signal, timedOut, cancelled, stderr, invalid } = processResult;
    let failure;
    if (cancelled) failure = ['antigravity_cancelled', 'Stopped by operator. Verify any actions already taken.'];
    else if (timedOut) failure = ['antigravity_timeout', 'Antigravity timed out. Check for partial work.'];
    else if (invalid) failure = ['antigravity_invalid_stream', 'Inconsistent or oversized Antigravity stream.'];
    else if (exitCode !== 0 || signal || this.result?.status !== 'SUCCESS' || !this.sessionId) {
      failure = classify([this.result?.error, stderr, this.errorHint].join(' '));
    }
    const totals = counts(this.result?.usage);
    const usage = this.usage(totals);
    const summary = sanitize(this.result?.response || this.output,
      [this.ctx.authToken, this.ctx.runtimeTools?.bearerToken, this.ctx.agentIdentity?.privateKeyPem]).trim();
    if (!failure && !summary) failure = ['antigravity_empty', 'No assistant response received.'];
    const code = failure?.[0];
    const text = failure ? failure[1] : summary;
    const receipt = {
      provider: 'google', biller: 'google', model: this.model.id, billingType: 'subscription',
      usage, usageBasis: 'per_run', costStatus: 'unpriced',
    };
    if (usage) await this.ctx.onUsage?.({ ...receipt, complete: Boolean(totals) });
    await this.ctx.onLog('stdout', JSON.stringify({ event: 'result', ok: !failure, text, usage }) + '\n');
    const session = !failure && scope ? { scope, cwd, sessionId: this.sessionId, totals } : null;
    return {
      ...receipt, exitCode: failure ? exitCode || 1 : 0, signal, timedOut,
      usageComplete: Boolean(usage && totals), errorCode: code, errorMessage: failure?.[1],
      errorFamily: code === 'antigravity_quota' ? 'provider_quota' : undefined,
      clearSession: code === 'antigravity_session_missing',
      ...(session ? { sessionParams: session, sessionDisplayId: this.sessionId, sessionId: this.sessionId } : {}),
      summary: text, resultJson: { result: text, model: this.model.id, effort: this.model.effort,
        resumed: Boolean(this.previous), status: failure ? 'error' : 'success' },
    };
  }
}
