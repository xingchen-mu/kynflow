import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtAgentId, ExtAgentModelList, ExtAgentModelOption } from '../../../shared/types.ts';
import { config } from '../../config.ts';
import { findCliBinary } from '../extensions.ts';

const EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const CLAUDE_MODELS: ExtAgentModelOption[] = [
  { id: 'sonnet', label: 'Sonnet', group: 'Claude', efforts: CLAUDE_EFFORTS },
  { id: 'opus', label: 'Opus', group: 'Claude', efforts: CLAUDE_EFFORTS },
  { id: 'fable', label: 'Fable', group: 'Claude', efforts: CLAUDE_EFFORTS },
  { id: 'haiku', label: 'Haiku', group: 'Claude', efforts: CLAUDE_EFFORTS },
];

const CACHE_TTL = 10 * 60_000;

interface CachedAgy {
  at: number;
  models: ExtAgentModelOption[];
}

function sortEfforts(levels: string[]): string[] {
  return [...new Set(levels)].sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a);
    const ib = EFFORT_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
}

function modelGroupOf(label: string): string | undefined {
  if (/^claude/i.test(label)) return 'Claude';
  if (/^orchestrator/i.test(label)) return 'Orchestrator';
  if (/^gemini/i.test(label)) return 'Gemini';
  return undefined;
}

/** Groups agy's per-effort variants (e.g. `Gemini Neon (High)`) into family entries with real effort switching. */
export function parseAgyModels(output: string): ExtAgentModelOption[] {
  const seen = new Set<string>();
  const raw: { id: string; label: string }[] = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    const tab = line.indexOf('\t');
    const id = (tab >= 0 ? line.slice(0, tab) : line.split(/\s+/)[0] ?? '').trim();
    const label = (tab >= 0 ? line.slice(tab + 1) : id).trim() || id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    raw.push({ id, label });
  }

  const order: string[] = [];
  const families = new Map<
    string,
    { id: string; label: string; group?: string; efforts: string[]; variants: Record<string, string> }
  >();

  for (const item of raw) {
    const match = item.label.match(/^(.+?)\s*\((none|low|medium|high|xhigh|max|ultra|persistent)\)$/i);
    if (!match) {
      const key = `single:${item.id}`;
      order.push(key);
      families.set(key, {
        id: item.id,
        label: item.label,
        group: modelGroupOf(item.label),
        efforts: [],
        variants: {},
      });
      continue;
    }
    const baseLabel = match[1].trim();
    const effort = match[2].toLowerCase();
    const key = `family:${baseLabel.toLowerCase()}`;
    let fam = families.get(key);
    if (!fam) {
      const baseId = item.id.replace(new RegExp(`-${effort}$`, 'i'), '');
      fam = {
        id: baseId,
        label: baseLabel,
        group: modelGroupOf(baseLabel),
        efforts: [],
        variants: {},
      };
      families.set(key, fam);
      order.push(key);
    }
    fam.efforts.push(effort);
    fam.variants[effort] = item.id;
  }

  return order.map((key) => {
    const fam = families.get(key)!;
    if (!fam.efforts.length) {
      return {
        id: fam.id,
        label: fam.label,
        ...(fam.group ? { group: fam.group } : {}),
      };
    }
    const efforts = sortEfforts(fam.efforts);
    const defaultEffort = efforts.includes('medium') ? 'medium' : efforts.includes('high') ? 'high' : efforts[0];
    return {
      id: fam.variants[defaultEffort] ?? fam.id,
      label: fam.label,
      ...(fam.group ? { group: fam.group } : {}),
      efforts,
      defaultEffort,
      effortVariants: fam.variants,
    };
  });
}

export function readCodexModels(cacheFile = join(homedir(), '.codex', 'models_cache.json')): ExtAgentModelOption[] {
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) as {
      models?: {
        slug?: string;
        display_name?: string;
        name?: string;
        visibility?: string;
        default_reasoning_level?: string;
        supported_reasoning_levels?: (string | { effort?: string; level?: string })[];
      }[];
    };
    const rows = Array.isArray(parsed.models) ? parsed.models : [];
    const listed = rows.filter((m) => m.slug && m.visibility !== 'hide');
    const source = listed.length ? listed : rows.filter((m) => m.slug);
    const seen = new Set<string>();
    const out: ExtAgentModelOption[] = [];
    for (const m of source) {
      const id = String(m.slug).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const rawLevels = Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels
            .map((l) => (typeof l === 'string' ? l : l?.effort ?? l?.level ?? ''))
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
        : [];
      const efforts = rawLevels.length ? sortEfforts(rawLevels) : undefined;
      const defaultEffort = typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level.trim().toLowerCase() : undefined;
      out.push({
        id,
        label: String(m.display_name || m.name || id).trim(),
        ...(efforts ? { efforts } : {}),
        ...(defaultEffort ? { defaultEffort } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function cliEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extra = [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ''].filter(Boolean).join(':') };
}

function runAgyModels(bin: string, timeoutMs = 25_000): Promise<ExtAgentModelOption[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['models'], { env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* exited */
      }
      reject(new Error('agy models timed out'));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const parsed = parseAgyModels(stdout);
      if (parsed.length) resolve(parsed);
      else reject(new Error(stderr.trim() || `agy models exited with code ${code ?? 'unknown'}`));
    });
  });
}

let agyCache: CachedAgy | null = null;
let agyInflight: Promise<ExtAgentModelOption[]> | null = null;

function cachePath() {
  return join(config.dataDir, 'ext-agents', 'agy-models-v2.json');
}

async function loadAgyCache(): Promise<CachedAgy | null> {
  if (agyCache) return agyCache;
  try {
    const raw = JSON.parse(await readFile(cachePath(), 'utf8')) as CachedAgy;
    if (raw && Array.isArray(raw.models) && raw.models.length) {
      agyCache = raw;
      return raw;
    }
  } catch {
    /* no cache yet */
  }
  return null;
}

async function saveAgyCache(models: ExtAgentModelOption[]) {
  agyCache = { at: Date.now(), models };
  await mkdir(join(config.dataDir, 'ext-agents'), { recursive: true });
  await writeFile(cachePath(), JSON.stringify(agyCache, null, 2)).catch(() => {});
}

export async function listExtAgentModels(agentId: ExtAgentId, refresh = false): Promise<ExtAgentModelList> {
  if (agentId === 'claude') {
    return { agentId, models: CLAUDE_MODELS, source: 'builtin' };
  }
  if (agentId === 'codex') {
    const models = readCodexModels();
    return { agentId, models, source: models.length ? 'live' : 'builtin' };
  }

  const cached = await loadAgyCache();
  if (!refresh && cached && Date.now() - cached.at < CACHE_TTL) {
    return { agentId, models: cached.models, source: 'cache' };
  }
  const bin = findCliBinary('agy');
  if (!bin) {
    return { agentId, models: cached?.models ?? [], source: cached ? 'cache' : 'builtin', error: 'agy CLI not installed' };
  }
  try {
    if (!agyInflight) {
      agyInflight = runAgyModels(bin).finally(() => {
        agyInflight = null;
      });
    }
    const models = await agyInflight;
    await saveAgyCache(models);
    return { agentId, models, source: 'live' };
  } catch (err) {
    return {
      agentId,
      models: cached?.models ?? [],
      source: cached ? 'cache' : 'builtin',
      error: (err as Error).message,
    };
  }
}
