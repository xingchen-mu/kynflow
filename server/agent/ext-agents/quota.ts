import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtAgentId, ExtAgentQuota, ExtAgentQuotaBucket } from '../../../shared/types.ts';
import { config } from '../../config.ts';
import { findCliBinary } from '../extensions.ts';

const AGY_QUOTA_TTL = 2 * 60_000;

function cliEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extra = [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  return { ...process.env, PATH: [...extra, process.env.PATH ?? ''].filter(Boolean).join(':') };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function parseAgyQuota(rawJson: string): ExtAgentQuotaBucket[] {
  const parsed = JSON.parse(rawJson) as {
    command?: {
      data?: {
        groups?: {
          name?: string;
          buckets?: { id?: string; window?: string; remaining_fraction?: number; reset_time?: string }[];
        }[];
      };
    };
  };
  const groups = parsed.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const out: ExtAgentQuotaBucket[] = [];
  for (const g of groups) {
    const group = String(g.name ?? '').trim() || 'Default';
    for (const b of g.buckets ?? []) {
      const win = b.window === '5h' || b.window === 'weekly' ? b.window : null;
      if (!win || typeof b.remaining_fraction !== 'number') continue;
      const resetMs = b.reset_time ? Date.parse(b.reset_time) : NaN;
      out.push({
        id: String(b.id ?? `${group}-${win}`),
        group,
        window: win,
        remainingFraction: clamp01(b.remaining_fraction),
        ...(Number.isFinite(resetMs) ? { resetAt: resetMs } : {}),
      });
    }
  }
  return out;
}

function collectJsonlFiles(dir: string, out: { path: string; mtime: number }[] = []): { path: string; mtime: number }[] {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) collectJsonlFiles(full, out);
      else if (entry.name.endsWith('.jsonl')) {
        try {
          out.push({ path: full, mtime: statSync(full).mtimeMs });
        } catch {
          /* removed */
        }
      }
    }
  } catch {
    /* missing dir */
  }
  return out;
}

export function readCodexQuota(sessionsDir = join(homedir(), '.codex', 'sessions')): ExtAgentQuota {
  const files = collectJsonlFiles(sessionsDir).sort((a, b) => b.mtime - a.mtime).slice(0, 8);
  for (const file of files) {
    try {
      const text = readFileSync(file.path, 'utf8');
      const lines = text.trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"rate_limits"')) continue;
        const parsed = JSON.parse(lines[i]) as {
          timestamp?: string;
          payload?: {
            rate_limits?: {
              plan_type?: string;
              primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
              secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
            };
          };
          rate_limits?: {
            plan_type?: string;
            primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
            secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
          };
        };
        const rl = parsed.payload?.rate_limits ?? parsed.rate_limits;
        if (!rl) continue;
        const buckets: ExtAgentQuotaBucket[] = [];
        for (const [key, item] of [
          ['primary', rl.primary],
          ['secondary', rl.secondary],
        ] as const) {
          if (!item || typeof item.used_percent !== 'number') continue;
          const mins = item.window_minutes ?? (key === 'primary' ? 300 : 10080);
          const window: '5h' | 'weekly' = mins <= 600 ? '5h' : 'weekly';
          const resetAt = typeof item.resets_at === 'number' ? item.resets_at * 1000 : undefined;
          buckets.push({
            id: `codex-${window}`,
            group: 'Codex',
            window,
            remainingFraction: clamp01(1 - item.used_percent / 100),
            ...(resetAt && Number.isFinite(resetAt) ? { resetAt } : {}),
          });
        }
        if (buckets.length) {
          const ts = parsed.timestamp ? Date.parse(parsed.timestamp) : NaN;
          return {
            agentId: 'codex',
            buckets,
            ...(rl.plan_type ? { plan: rl.plan_type } : {}),
            source: 'session',
            updatedAt: Number.isFinite(ts) ? ts : file.mtime,
          };
        }
      }
    } catch {
      /* skip unreadable session file */
    }
  }
  return { agentId: 'codex', buckets: [], source: 'unavailable', note: '暂无 Codex 会话额度记录' };
}

function runAgyUsage(bin: string, timeoutMs = 20_000): Promise<ExtAgentQuotaBucket[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, ['usage', '--json'], { env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* exited */
      }
      reject(new Error('agy usage timed out'));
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
      try {
        const buckets = parseAgyQuota(stdout);
        if (buckets.length) resolve(buckets);
        else reject(new Error(stderr.trim() || `agy usage exited with code ${code ?? 'unknown'}`));
      } catch (err) {
        reject(new Error(stderr.trim() || (err as Error).message));
      }
    });
  });
}

let agyQuotaCache: { at: number; buckets: ExtAgentQuotaBucket[] } | null = null;
let agyQuotaInflight: Promise<ExtAgentQuotaBucket[]> | null = null;

function agyCachePath() {
  return join(config.dataDir, 'ext-agents', 'agy-quota.json');
}

async function loadAgyQuotaCache() {
  if (agyQuotaCache) return agyQuotaCache;
  try {
    const raw = JSON.parse(await readFile(agyCachePath(), 'utf8')) as { at: number; buckets: ExtAgentQuotaBucket[] };
    if (raw && Array.isArray(raw.buckets) && raw.buckets.length) {
      agyQuotaCache = raw;
      return raw;
    }
  } catch {
    /* missing cache */
  }
  return null;
}

async function saveAgyQuotaCache(buckets: ExtAgentQuotaBucket[]) {
  agyQuotaCache = { at: Date.now(), buckets };
  await mkdir(join(config.dataDir, 'ext-agents'), { recursive: true });
  await writeFile(agyCachePath(), JSON.stringify(agyQuotaCache, null, 2)).catch(() => {});
}

export async function getExtAgentQuota(agentId: ExtAgentId, refresh = false): Promise<ExtAgentQuota> {
  if (agentId === 'codex') return readCodexQuota();
  if (agentId === 'claude') {
    return {
      agentId: 'claude',
      buckets: [],
      source: 'unavailable',
      note: 'Claude Code CLI 暂未提供本地 5h / 周限额接口',
    };
  }

  const cached = await loadAgyQuotaCache();
  if (!refresh && cached && Date.now() - cached.at < AGY_QUOTA_TTL) {
    return { agentId: 'agy', buckets: cached.buckets, source: 'cache', updatedAt: cached.at };
  }
  const bin = findCliBinary('agy');
  if (!bin) {
    return {
      agentId: 'agy',
      buckets: cached?.buckets ?? [],
      source: cached ? 'cache' : 'unavailable',
      ...(cached ? { updatedAt: cached.at } : {}),
      error: 'agy CLI not installed',
    };
  }
  try {
    if (!agyQuotaInflight) {
      agyQuotaInflight = runAgyUsage(bin).finally(() => {
        agyQuotaInflight = null;
      });
    }
    const buckets = await agyQuotaInflight;
    await saveAgyQuotaCache(buckets);
    return { agentId: 'agy', buckets, source: 'live', updatedAt: Date.now() };
  } catch (err) {
    return {
      agentId: 'agy',
      buckets: cached?.buckets ?? [],
      source: cached ? 'cache' : 'unavailable',
      ...(cached ? { updatedAt: cached.at } : {}),
      error: (err as Error).message,
    };
  }
}
