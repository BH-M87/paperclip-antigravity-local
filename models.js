import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

export const type = 'antigravity_local';
export const defaultModel = 'gemini-4-carbon';
const exec = promisify(execFile);
const efforts = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const suffix = /-(none|low|medium|high|xhigh|max)$/;
const labels = { none: 'None', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };

export function parseModels(output) {
  const groups = new Map();
  for (const line of output.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-z0-9][a-z0-9._-]*)\s+(.+)$/);
    if (!match || !match[1].includes('-')) continue;
    const [, id, name] = match;
    const family = id.replace(suffix, '');
    const effort = id.match(suffix)?.[1] || 'auto';
    const label = name.replace(/\s+\((none|low|medium|high|xhigh|max)\)$/i, '');
    if (!groups.has(family)) groups.set(family, { id: family, label, variants: new Map() });
    groups.get(family).variants.set(effort, id);
  }
  if (!groups.size) throw new Error('agy models returned no usable models. Check agy login for the Paperclip host user.');
  return [...groups.values()];
}

export function selectModel(groups, config) {
  const requested = config.model?.trim() || defaultModel;
  const family = groups.find(group => group.id === requested || [...group.variants.values()].includes(requested));
  if (!family) throw new Error('Unavailable Antigravity model. Refresh the local model list.');
  const encoded = requested === family.id ? null : requested.match(suffix)?.[1];
  const chosen = config.modelReasoningEffort || encoded || 'auto';
  if (encoded && chosen !== 'auto' && chosen !== encoded) throw new Error('Model ID and thinking level disagree.');
  const effort = chosen === 'auto' ? encoded || (family.variants.has('auto') ? 'auto' :
    family.variants.has('high') ? 'high' : family.variants.keys().next().value) : chosen;
  const id = family.variants.get(effort);
  if (!id) throw new Error(`${family.label} supports: ${[...family.variants.keys()].join(', ')}. Choose a supported level.`);
  return { id, effort };
}

export function cliEnvironment() {
  const allowed = ['HOME', 'USER', 'LOGNAME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'];
  return {
    ...Object.fromEntries(allowed.filter(key => process.env[key]).map(key => [key, process.env[key]])),
    NO_COLOR: '1', TERM: 'dumb',
  };
}

export async function inspectCli(args) {
  const { stdout } = await exec('agy', args, {
    cwd: process.env.HOME, env: cliEnvironment(), timeout: 25000, maxBuffer: 512 * 1024,
  }).catch(error => {
    if (error.code === 'ENOENT') throw new Error('Install agy on the Paperclip host and check PATH.');
    throw new Error('Antigravity CLI unavailable. Check agy login and agy models in the host terminal.');
  });
  return stdout.trim();
}

let cached, loading;
export async function catalog(refresh = false) {
  if (refresh) cached = null;
  if (!refresh && cached && cached.expires > Date.now()) return cached.groups;
  if (!loading) {
    loading = inspectCli(['models']).then(parseModels).then(groups => {
      cached = { groups, expires: Date.now() + 300000 };
      return groups;
    }).finally(() => { loading = null; });
  }
  return loading;
}

export async function listModels(refresh = false) {
  return (await catalog(refresh)).map(({ id, label }) => ({ id, label }));
}

export async function getConfigSchema() {
  const groups = await catalog();
  const supported = efforts.filter(level => groups.some(group => group.variants.has(level)));
  return { fields: [
    { key: 'model', type: 'select', label: 'Antigravity model', default: defaultModel, required: true,
      options: groups.map(({ id, label }) => ({ value: id, label })) },
    { key: 'modelReasoningEffort', type: 'select', label: 'Thinking level', default: 'high',
      options: [{ value: 'auto', label: 'Model default' }, ...supported.map(value => ({ value, label: labels[value] }))],
      hint: groups.filter(group => !group.variants.has('auto')).map(group =>
        group.label + ': ' + [...group.variants.keys()].join('/')).join(' · ') },
    { key: 'cwd', type: 'text', label: 'Default work directory', hint: 'Absolute local folder. A selected project workspace takes precedence.' },
    { key: 'timeoutSec', type: 'number', label: 'Timeout (seconds)', default: 600 },
    { key: 'graceSec', type: 'number', label: 'Stop grace period (seconds)', default: 10 },
  ] };
}
