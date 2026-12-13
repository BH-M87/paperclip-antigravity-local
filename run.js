import { spawn } from 'node:child_process';
import { runningProcesses, signalRunningProcess } from '@paperclipai/adapter-utils/server-utils';

export async function runTurn(ctx, args, cwd, env, prompt, turn, protocol = null) {
  const { runId, signal, config } = ctx;
  if (runningProcesses.has(runId)) throw new Error('Run is already active.');
  const timeout = Number(config.timeoutSec ?? 600);
  const graceSec = Number(config.graceSec ?? 10);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 86400 ||
      !Number.isFinite(graceSec) || graceSec < 1 || graceSec > 60) throw new Error('Invalid timeout.');
  await ctx.onCancellationReady?.();
  signal?.throwIfAborted();
  ctx.onDispatch?.();
  const child = spawn('agy', args, { cwd, env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => {
    child.once('error', () => resolve({ exitCode: 1, signal: null }));
    child.once('close', (exitCode, termSignal) => resolve({ exitCode, signal: termSignal }));
  });
  const running = { child, processGroupId: child.pid ?? null, graceSec };
  runningProcesses.set(runId, running);
  let timer, killTimer, stopped, stderr = '', invalid = false;
  const stop = reason => {
    if (stopped || child.exitCode !== null || child.signalCode !== null) return;
    stopped = reason;
    signalRunningProcess(running, 'SIGTERM');
    killTimer = setTimeout(() => signalRunningProcess(running, 'SIGKILL'), graceSec * 1000);
  };
  const abort = () => stop('cancel');
  signal?.addEventListener('abort', abort, { once: true });
  timer = setTimeout(() => stop('timeout'), timeout * 1000);
  child.stdin.on('error', () => stop('stdin'));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.stdout.setEncoding('utf8');
  try {
    if (child.pid) {
      await ctx.onSpawn?.({ pid: child.pid, processGroupId: child.pid, startedAt: new Date().toISOString() });
      if (signal?.aborted) abort();
      if (!stopped) {
        if (protocol) protocol.start(child.stdin);
        else child.stdin.end(prompt);
      }
    }
    let pending = '';
    for await (const chunk of child.stdout) {
      pending += chunk;
      if (pending.length > 4 * 1024 * 1024) throw new Error('Stream record too large.');
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (stopped) break;
        await (protocol || turn).accept(line, child.stdin);
      }
    }
    if (pending && !stopped) await (protocol || turn).accept(pending, child.stdin);
  } catch {
    invalid = true;
    stop('protocol');
  } finally {
    await closed;
    clearTimeout(timer);
    clearTimeout(killTimer);
    signal?.removeEventListener('abort', abort);
    if (runningProcesses.get(runId) === running) runningProcesses.delete(runId);
  }
  await ctx.onProviderStopped?.();
  return { ...await closed, stderr, timedOut: stopped === 'timeout', cancelled: stopped === 'cancel', invalid };
}
