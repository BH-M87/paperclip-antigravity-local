import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildRuntimeMountedSkillSnapshot, isPaperclipSkillSourceMissing, readInstalledSkillTargets,
  readPaperclipRuntimeSkillEntries, resolvePaperclipDesiredSkillNames,
  PAPERCLIP_FEEDBACK_SKILL_KEYS, PAPERCLIP_OPERATIONAL_SKILL_KEY,
} from '@paperclipai/adapter-utils/server-utils';
import { type } from './models.js';

const location = '~/.agents/skills';
const ignored = new Set(['.git', 'node_modules', '.DS_Store', '__pycache__']);
const maxBytes = 16 * 1024 * 1024;
const legacyKeys = [PAPERCLIP_OPERATIONAL_SKILL_KEY, ...PAPERCLIP_FEEDBACK_SKILL_KEYS];
const sha256 = data => createHash('sha256').update(data).digest('hex');

async function buildAntigravitySkillSnapshot(config) {
  const skillsHome = path.join(os.homedir(), '.agents', 'skills');
  const availableEntries = await readPaperclipRuntimeSkillEntries(config, import.meta.dirname);
  return buildRuntimeMountedSkillSnapshot({
    adapterType: type, mode: 'ephemeral', supported: true,
    availableEntries, desiredSkills: resolvePaperclipDesiredSkillNames(config, availableEntries),
    configuredDetail: 'Copied into a private agy workspace for each run.',
    skillsHome, externalInstalled: await readInstalledSkillTargets(skillsHome), externalLocationLabel: location,
  });
}

export function listSkills(ctx) {
  return buildAntigravitySkillSnapshot(ctx.config);
}

export function syncSkills(ctx, _desiredSkills) {
  return buildAntigravitySkillSnapshot(ctx.config);
}

// agy skips symlink directories. Follow links inside the resolved bundle, never
// pull unrelated host files into the workspace. Track ancestors so aliases survive.
async function copySkill(root, target, signal) {
  const ancestors = new Set();
  const empty = new Set();
  const files = [];
  let bytes = 0;
  async function visit(dir, relative) {
    if (ancestors.has(dir) || empty.has(dir)) return;
    ancestors.add(dir);
    const start = files.length;
    await mkdir(path.join(target, relative), { mode: 0o700 });
    for (const name of (await readdir(dir)).sort()) {
      signal?.throwIfAborted();
      if (ignored.has(name)) continue;
      let resolved;
      try {
        resolved = await realpath(path.join(dir, name));
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) continue;
        throw error;
      }
      const parts = path.relative(root, resolved).split(path.sep);
      if (parts[0] === '..' || parts.some(part => ignored.has(part))) continue;
      const file = path.join(relative, name);
      const info = await stat(resolved);
      if (info.isDirectory()) {
        await visit(resolved, file);
      } else if (info.isFile()) {
        if (files.length >= 200 || bytes + info.size > maxBytes) {
          throw new Error('A skill exceeds 200 files or 16 MiB.');
        }
        const data = await readFile(resolved, { signal, flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
        bytes += data.length;
        if (bytes > maxBytes) throw new Error('A skill exceeds 16 MiB.');
        const mode = info.mode & 0o111 ? 0o700 : 0o600;
        await writeFile(path.join(target, file), data, { flag: 'wx', mode });
        files.push([file, mode, sha256(data)]);
      }
    }
    ancestors.delete(dir);
    // Repeated aliases of an empty subtree would otherwise bypass the file limit.
    if (files.length === start) empty.add(dir);
  }
  await visit(root, '');
  if (!files.some(([name]) => name === 'SKILL.md')) throw new Error('SKILL.md must resolve inside its skill.');
  return files;
}

export async function materializeRuntimeSkills(config, { agentConfig, skillTestKey, signal } = {}) {
  const available = await readPaperclipRuntimeSkillEntries(config, import.meta.dirname);
  const desired = new Set(resolvePaperclipDesiredSkillNames(config, available));
  // Paperclip 2026.1207.0 adds legacy defaults to non-Runner execution configs.
  // Check only those defaults against the saved assignment, preserving other run-scoped skills.
  if (agentConfig) {
    const explicit = resolvePaperclipDesiredSkillNames(agentConfig, available);
    for (const key of desired) {
      if (legacyKeys.includes(key.toLowerCase()) && key !== skillTestKey && !explicit.includes(key)) desired.delete(key);
    }
  }
  const selected = available.filter(entry => desired.has(entry.key) && !isPaperclipSkillSourceMissing(entry));
  if (!selected.length) return null;
  const tempDir = os.tmpdir();
  const temp = await realpath(tempDir);
  const bundles = [];
  for (const { key, runtimeName, versionId = null, source } of selected) {
    signal?.throwIfAborted();
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(runtimeName) || runtimeName === '.' || runtimeName === '..') {
      throw new Error('Invalid Paperclip skill runtimeName.');
    }
    const root = await realpath(source);
    if (path.relative(root, temp).split(path.sep)[0] !== '..') throw new Error('Skill source contains the temporary directory.');
    const skillMd = await stat(path.join(root, 'SKILL.md')).catch(() => null);
    if (!skillMd?.isFile()) throw new Error('A skill requires a regular SKILL.md file.');
    bundles.push({ key, runtimeName, versionId, root });
  }
  const dir = await mkdtemp(path.join(tempDir, 'paperclip-agy-skills-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const skills = path.join(dir, '.agents', 'skills');
    await mkdir(skills, { recursive: true, mode: 0o700 });
    const entries = [], manifest = [];
    bundles.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    for (const { key, runtimeName, versionId, root } of bundles) {
      const target = path.join(skills, runtimeName);
      const files = await copySkill(root, target, signal);
      entries.push({ key, runtimeName, versionId, skillMdPath: path.join(target, 'SKILL.md') });
      manifest.push([key, runtimeName, versionId, files]);
    }
    return { dir, entries, digest: sha256(JSON.stringify(manifest)), cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}
