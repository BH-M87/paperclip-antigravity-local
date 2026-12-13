export function parseStdoutLine(line, ts) {
  if (!line.trim()) return [];
  let entry;
  try { entry = JSON.parse(line); } catch { return [{ kind: 'stdout', ts, text: line }]; }
  if (entry.event === 'status') return [{ kind: 'system', ts, text: entry.message }];
  if (entry.event !== 'result') return [];
  const usage = entry.usage ?? {};
  return [{
    kind: 'result', ts, text: entry.text, subtype: entry.ok ? 'success' : 'error',
    isError: !entry.ok, errors: entry.ok ? [] : [entry.text],
    inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0,
    cachedTokens: usage.cachedInputTokens ?? 0,
  }];
}
