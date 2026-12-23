import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  CanvasItem,
  ExtAgentEffort,
  ExtAgentEntry,
  ExtAgentEventData,
  ExtAgentId,
  ExtAgentInfo,
  ExtAgentMode,
  ExtAgentSessionInfo,
  ExtAgentView,
  Task,
} from '../../../shared/types.ts';
import { config } from '../../config.ts';
import { findCliBinary, hasKynflowMcp, MCP_URL } from '../extensions.ts';
import { EXT_AGENT_SPECS, type ParsedChunk, buildCliCommand, detectExtAgents, listOtherCodexMcpServers, parseStreamLine } from './providers.ts';
import { PersistentWorkerPool, WorkerStartupUnsupportedError } from './workers.ts';
import { listExtAgentModels } from './models.ts';

interface StoredSession {
  id: string;
  agentId: ExtAgentId;
  title: string;
  cliSessionId?: string;
  entries: ExtAgentEntry[];
  createdAt: number;
  updatedAt: number;
}

interface StoreFile {
  current: string;
  sessions: StoredSession[];
}

export interface ExtAgentSendInput {
  text: string;
  selection?: string[];
  mode?: ExtAgentMode;
  effort?: ExtAgentEffort;
  model?: string;
}

import type { CanvasDeps } from '../board.ts';
import { describeItem, readBoard } from '../board.ts';

export async function formatBoardContext(deps: CanvasDeps, projectId: string, selection: string[]): Promise<string> {
  const board = await readBoard(deps, projectId);
  const picked = selection.map((id) => board.items.find((i) => i.id === id)).filter((i) => i !== undefined);
  return [
    `当前画布：「${board.name}」（board_id: ${projectId}），共 ${board.items.length} 个节点。`,
    picked.length
      ? `用户当前选中了 ${picked.length} 个节点：\n${picked.map((i) => `- ${describeItem(deps, i, 240)}`).join('\n')}`
      : '用户当前没有选中节点。',
    '如需读取详情或操作画布，请使用 kynflow MCP 工具。',
  ].join('\n');
}

export interface TaskSource {
  on(event: 'task', fn: (t: Task) => void): unknown;
  off(event: 'task', fn: (t: Task) => void): unknown;
  list(ids?: string[]): Task[];
}

interface ExtTaskWatch {
  projectId: string;
  agentId: ExtAgentId;
  sessionId: string;
  what: string;
  mode: ExtAgentMode;
  effort: ExtAgentEffort;
  model?: string;
  items: { id: string; name?: string; taskId: string }[];
}

interface PendingWake {
  sessionId: string;
  prompt: string;
  eventText: string;
  mode: ExtAgentMode;
  effort: ExtAgentEffort;
  model?: string;
}

const MAX_AUTO_WAKES = 20;

function withExtQuery(urlStr: string, agentId: ExtAgentId): string {
  try {
    const url = new URL(urlStr);
    url.searchParams.set('ext', agentId);
    return url.toString();
  } catch {
    return urlStr;
  }
}

export interface ExtAgentHubOptions {
  dataDir?: string;
  mcpUrl?: string;
  cwd?: string;
  codexConfigPath?: string;
  persistent?: boolean;
  acpTurnIdleTimeoutMs?: number;
  tasks?: TaskSource;
  watchDelayMs?: number;
  resolveBin?: (bin: string) => string | null;
  checkMcp?: (agentId: ExtAgentId) => boolean;
  describeBoard?: (projectId: string, selection: string[]) => Promise<string>;
}

const VALID_MODES = new Set<ExtAgentMode>(['auto', 'acceptEdits', 'plan', 'bypass']);
const VALID_EFFORT_RE = /^[a-z0-9_-]{1,24}$/i;

export function isTransientAgyStartupError(msg: string): boolean {
  return /Eligibility check failed.*EOF|invalid model selection.*not recognized as a known model/i.test(msg);
}

function safeKey(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function makeTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '新对话';
  return clean.length > 28 ? `${clean.slice(0, 28)}…` : clean;
}

function cliEnv(): NodeJS.ProcessEnv {
  const home = homedir();
  const extra = [join(home, '.local', 'bin'), join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  const current = process.env.PATH ?? '';
  return {
    ...process.env,
    PATH: [...extra, current].filter(Boolean).join(':'),
  };
}

function toSessionInfo(session: StoredSession, runningId: string | null): ExtAgentSessionInfo {
  return {
    id: session.id,
    agentId: session.agentId,
    title: session.title,
    ...(session.cliSessionId ? { cliSessionId: session.cliSessionId } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...(runningId === session.id ? { running: true } : {}),
  };
}

export class ExtAgentHub {
  private readonly dataDir: string;
  private readonly mcpUrl: string;
  private readonly cwd: string;
  private readonly codexConfigPath: string;
  private readonly persistent: boolean;
  private readonly tasks?: TaskSource;
  private readonly watchDelayMs: number;
  private readonly resolveBin: (bin: string) => string | null;
  private readonly checkMcp: (agentId: ExtAgentId) => boolean;
  private readonly describeBoard?: (projectId: string, selection: string[]) => Promise<string>;
  private readonly stores = new Map<string, StoreFile>();
  private readonly running = new Map<
    string,
    {
      projectId: string;
      agentId: ExtAgentId;
      sessionId: string;
      mode: ExtAgentMode;
      effort: ExtAgentEffort;
      model?: string;
      aborted: boolean;
      abortFn: () => Promise<void>;
    }
  >();
  private readonly pool: PersistentWorkerPool;
  private readonly watches: ExtTaskWatch[] = [];
  private readonly pendingWakes = new Map<string, PendingWake[]>();
  private readonly autoWakeCounts = new Map<string, number>();
  private readonly watchTimers = new Set<NodeJS.Timeout>();
  private readonly onTaskBound = (task: Task) => this.onTask(task);

  constructor(
    private readonly emit: (event: ExtAgentEventData) => void,
    opts: ExtAgentHubOptions = {},
  ) {
    this.dataDir = opts.dataDir ?? join(config.dataDir, 'ext-agents');
    this.mcpUrl = opts.mcpUrl ?? MCP_URL;
    this.cwd = opts.cwd ?? config.appRoot;
    this.codexConfigPath = opts.codexConfigPath ?? EXT_AGENT_SPECS.codex.configs[0];
    this.persistent = opts.persistent ?? !opts.resolveBin;
    this.tasks = opts.tasks;
    this.watchDelayMs = opts.watchDelayMs ?? 500;
    this.resolveBin = opts.resolveBin ?? findCliBinary;
    this.checkMcp = opts.checkMcp ?? ((id) => EXT_AGENT_SPECS[id].configs.some(hasKynflowMcp));
    this.describeBoard = opts.describeBoard;
    this.pool = new PersistentWorkerPool({ acpTurnIdleTimeoutMs: opts.acpTurnIdleTimeoutMs });
    this.tasks?.on('task', this.onTaskBound);
  }

  private hostedMcpUrl(agentId: ExtAgentId): string {
    return this.tasks ? withExtQuery(this.mcpUrl, agentId) : this.mcpUrl;
  }

  private clearWatchesFor(projectId: string, agentId: ExtAgentId): void {
    const k = this.key(projectId, agentId);
    this.pendingWakes.delete(k);
    for (let i = this.watches.length - 1; i >= 0; i--) {
      const w = this.watches[i];
      if (w.projectId === projectId && w.agentId === agentId) this.watches.splice(i, 1);
    }
  }

  watchFromMcp(agentId: ExtAgentId, boardProjectId: string, what: string, items: CanvasItem[]): boolean {
    if (!this.tasks) return false;
    let run = this.running.get(this.key(boardProjectId, agentId));
    if (!run) {
      const activeForAgent = [...this.running.values()].filter((r) => r.agentId === agentId && !r.aborted);
      if (activeForAgent.length === 1) run = activeForAgent[0];
    }
    if (!run || run.aborted) return false;
    const tracked = items.filter((i) => i.taskId).map((i) => ({ id: i.id, ...(i.name ? { name: i.name } : {}), taskId: i.taskId! }));
    if (!tracked.length) return false;
    this.watches.push({
      projectId: run.projectId,
      agentId,
      sessionId: run.sessionId,
      what,
      mode: run.mode,
      effort: run.effort,
      model: run.model,
      items: tracked,
    });
    return true;
  }

  seenFromMcp(agentId: ExtAgentId, boardProjectId: string, itemIds: string[]): void {
    if (!itemIds.length) return;
    const known = new Set(itemIds);
    const activeRun = this.running.get(this.key(boardProjectId, agentId));
    for (let i = this.watches.length - 1; i >= 0; i--) {
      const w = this.watches[i];
      if (w.agentId !== agentId) continue;
      if (w.projectId !== boardProjectId && (!activeRun || w.sessionId !== activeRun.sessionId)) continue;
      w.items = w.items.filter((item) => !known.has(item.id));
      if (!w.items.length) this.watches.splice(i, 1);
    }
  }

  private onTask(task: Task): void {
    if (task.status === 'queued' || task.status === 'running') return;
    const timer = setTimeout(() => {
      this.watchTimers.delete(timer);
      this.checkWatches(task.id);
    }, this.watchDelayMs);
    timer.unref?.();
    this.watchTimers.add(timer);
  }

  private checkWatches(taskId?: string): void {
    if (!this.tasks) return;
    for (const w of [...this.watches]) {
      if (taskId && !w.items.some((i) => i.taskId === taskId)) continue;
      const list = this.tasks.list(w.items.map((i) => i.taskId));
      if (list.some((t) => t.status === 'queued' || t.status === 'running')) continue;
      const idx = this.watches.indexOf(w);
      if (idx >= 0) this.watches.splice(idx, 1);
      const byId = new Map(list.map((t) => [t.id, t]));
      const label = (i: ExtTaskWatch['items'][number]) => `${i.name ? `${i.name} ` : ''}\`${i.id}\``;
      const ok = w.items.filter((i) => byId.get(i.taskId)?.status === 'done');
      const bad = w.items.filter((i) => byId.get(i.taskId)?.status !== 'done');
      const eventText = bad.length
        ? `${w.what}已全部结束（${ok.length} 完成，${bad.length} 失败或取消），自动继续…`
        : `${w.what}已全部完成（${ok.length} 完成），自动继续…`;
      const promptLines = [
        `[宿主异步通知] ${bad.length ? `${w.what}都结束了：${ok.length} 个完成，${bad.length} 个失败或取消。` : `${w.what}都结束了：${ok.length} 个完成。`}`,
        ...bad.map((i) => {
          const task = byId.get(i.taskId);
          return `- ${label(i)}: ${task ? (task.status === 'cancelled' ? '已取消' : (task.error ?? '失败')) : '任务记录丢失'}`;
        }),
        ok.length ? `完成的节点：${ok.map(label).join(', ')}` : '',
        '接着做下一步（如查看结果、质检或继续生成）；需要用户决定的事就停下来问。',
      ];
      void this.triggerWake(w, promptLines.filter(Boolean).join('\n'), eventText);
    }
  }

  private async triggerWake(watch: ExtTaskWatch, prompt: string, eventText: string): Promise<void> {
    if (!this.tasks) return;
    const store = await this.loadStore(watch.projectId, watch.agentId);
    if (this.currentSession(store).id !== watch.sessionId) return;
    const count = this.autoWakeCounts.get(watch.sessionId) ?? 0;
    if (count >= MAX_AUTO_WAKES) return;
    const k = this.key(watch.projectId, watch.agentId);
    if (this.running.has(k)) {
      const queue = this.pendingWakes.get(k) ?? [];
      queue.push({
        sessionId: watch.sessionId,
        prompt,
        eventText,
        mode: watch.mode,
        effort: watch.effort,
        model: watch.model,
      });
      this.pendingWakes.set(k, queue);
      return;
    }
    this.autoWakeCounts.set(watch.sessionId, count + 1);
    await this.send(
      watch.projectId,
      watch.agentId,
      { text: prompt, mode: watch.mode, effort: watch.effort, model: watch.model },
      { autoWake: true, eventText },
    ).catch((err) => console.error('ext-agent: auto-wake failed', err));
  }

  warm(agentId: ExtAgentId): void {
    if (!this.persistent || (agentId !== 'codex' && agentId !== 'agy')) return;
    const spec = EXT_AGENT_SPECS[agentId];
    const bin = this.resolveBin(spec.bin);
    if (!bin) return;
    this.pool.warm(agentId, {
      bin,
      cwd: this.cwd,
      env: cliEnv(),
      mcpUrl: this.hostedMcpUrl(agentId),
      mcpConfigured: this.checkMcp(agentId),
      ...(agentId === 'codex' ? { disabledCodexMcpServers: listOtherCodexMcpServers(this.codexConfigPath) } : {}),
    });
  }

  dispose(): void {
    this.tasks?.off('task', this.onTaskBound);
    for (const timer of this.watchTimers) clearTimeout(timer);
    this.watchTimers.clear();
    this.watches.length = 0;
    this.pendingWakes.clear();
    for (const run of this.running.values()) {
      run.aborted = true;
      void run.abortFn().catch(() => {});
    }
    this.pool.dispose();
  }

  private key(projectId: string, agentId: ExtAgentId): string {
    return `${projectId}::${agentId}`;
  }

  private filePath(projectId: string, agentId: ExtAgentId): string {
    return join(this.dataDir, `${safeKey(projectId)}__${agentId}.json`);
  }

  listAgents(): ExtAgentInfo[] {
    return detectExtAgents(this.mcpUrl).map((info) => ({
      ...info,
      installed: Boolean(this.resolveBin(info.bin)),
      mcpConfigured: this.checkMcp(info.id),
    }));
  }

  async connectMcp(agentId: ExtAgentId): Promise<{ ok: boolean; output: string; info: ExtAgentInfo }> {
    const spec = EXT_AGENT_SPECS[agentId];
    const bin = this.resolveBin(spec.bin);
    if (!bin) throw new Error(`${spec.name} CLI 未安装`);
    const args = spec.connectArgs(this.mcpUrl);
    const result = await new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(bin, args, { cwd: this.cwd, env: cliEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => (out += String(d)));
      child.on('error', (err) => resolve({ code: 1, output: err.message }));
      child.on('close', (code) => resolve({ code, output: out.trim() }));
    });
    const info = this.listAgents().find((a) => a.id === agentId)!;
    const alreadyExists = /already exists/i.test(result.output);
    return { ok: result.code === 0 || alreadyExists, output: result.output, info };
  }

  private async loadStore(projectId: string, agentId: ExtAgentId): Promise<StoreFile> {
    const k = this.key(projectId, agentId);
    const cached = this.stores.get(k);
    if (cached) return cached;
    let store: StoreFile | null = null;
    try {
      const raw = JSON.parse(await readFile(this.filePath(projectId, agentId), 'utf8')) as StoreFile;
      if (raw && Array.isArray(raw.sessions) && raw.sessions.length) store = raw;
    } catch {
      /* first run */
    }
    if (!store) {
      const now = Date.now();
      const first: StoredSession = { id: randomUUID(), agentId, title: '新对话', entries: [], createdAt: now, updatedAt: now };
      store = { current: first.id, sessions: [first] };
    } else if (!this.running.has(k)) {
      for (const s of store.sessions) {
        s.entries = s.entries.filter((e) => !(e.kind === 'assistant' && !e.text && !e.error));
      }
    }
    if (!store.sessions.some((s) => s.id === store!.current)) store.current = store.sessions[0].id;
    this.stores.set(k, store);
    return store;
  }

  private async saveStore(projectId: string, agentId: ExtAgentId, store: StoreFile): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.filePath(projectId, agentId), JSON.stringify(store, null, 2));
  }

  private currentSession(store: StoreFile): StoredSession {
    return store.sessions.find((s) => s.id === store.current) ?? store.sessions[0];
  }

  private listInfos(store: StoreFile, projectId: string, agentId: ExtAgentId): ExtAgentSessionInfo[] {
    const runningId = this.running.get(this.key(projectId, agentId))?.sessionId ?? null;
    return [...store.sessions].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => toSessionInfo(s, runningId));
  }

  async view(projectId: string, agentId: ExtAgentId): Promise<ExtAgentView> {
    if (this.persistent && (agentId === 'codex' || agentId === 'agy')) this.warm(agentId);
    const store = await this.loadStore(projectId, agentId);
    const session = this.currentSession(store);
    const run = this.running.get(this.key(projectId, agentId));
    return {
      projectId,
      agentId,
      sessionId: session.id,
      ...(session.cliSessionId ? { cliSessionId: session.cliSessionId } : {}),
      entries: session.entries,
      running: Boolean(run && run.sessionId === session.id),
      sessions: this.listInfos(store, projectId, agentId),
    };
  }

  async newSession(projectId: string, agentId: ExtAgentId): Promise<ExtAgentView> {
    const k = this.key(projectId, agentId);
    if (this.running.has(k)) throw new Error('当前对话正在运行，请先停止');
    this.clearWatchesFor(projectId, agentId);
    const store = await this.loadStore(projectId, agentId);
    const now = Date.now();
    const session: StoredSession = { id: randomUUID(), agentId, title: '新对话', entries: [], createdAt: now, updatedAt: now };
    store.sessions.unshift(session);
    store.current = session.id;
    await this.saveStore(projectId, agentId, store);
    this.emit({ projectId, agentId, sessionId: session.id, running: false, reset: true, sessions: this.listInfos(store, projectId, agentId) });
    return this.view(projectId, agentId);
  }

  async openSession(projectId: string, agentId: ExtAgentId, sessionId: string): Promise<ExtAgentView> {
    const k = this.key(projectId, agentId);
    if (this.running.has(k)) throw new Error('当前对话正在运行，请先停止');
    this.clearWatchesFor(projectId, agentId);
    const store = await this.loadStore(projectId, agentId);
    const target = store.sessions.find((s) => s.id === sessionId);
    if (!target) throw new Error('对话不存在');
    store.current = target.id;
    await this.saveStore(projectId, agentId, store);
    this.emit({ projectId, agentId, sessionId: target.id, running: false, reset: true, sessions: this.listInfos(store, projectId, agentId) });
    return this.view(projectId, agentId);
  }

  async deleteSession(projectId: string, agentId: ExtAgentId, sessionId: string): Promise<ExtAgentView> {
    const k = this.key(projectId, agentId);
    const run = this.running.get(k);
    if (run && run.sessionId === sessionId) await this.abort(projectId, agentId);
    this.clearWatchesFor(projectId, agentId);
    const store = await this.loadStore(projectId, agentId);
    store.sessions = store.sessions.filter((s) => s.id !== sessionId);
    if (!store.sessions.length) {
      const now = Date.now();
      store.sessions.push({ id: randomUUID(), agentId, title: '新对话', entries: [], createdAt: now, updatedAt: now });
    }
    if (!store.sessions.some((s) => s.id === store.current)) store.current = store.sessions[0].id;
    await this.saveStore(projectId, agentId, store);
    const session = this.currentSession(store);
    this.emit({ projectId, agentId, sessionId: session.id, running: false, reset: true, sessions: this.listInfos(store, projectId, agentId) });
    return this.view(projectId, agentId);
  }

  async abort(projectId: string, agentId: ExtAgentId): Promise<void> {
    this.clearWatchesFor(projectId, agentId);
    const k = this.key(projectId, agentId);
    const run = this.running.get(k);
    if (!run) return;
    run.aborted = true;
    await run.abortFn();
  }

  async send(
    projectId: string,
    agentId: ExtAgentId,
    input: ExtAgentSendInput,
    internal?: { autoWake?: boolean; eventText?: string },
  ): Promise<void> {
    const text = input.text.trim();
    if (!text) throw new Error('消息不能为空');
    const k = this.key(projectId, agentId);
    if (this.running.has(k)) throw new Error('当前对话正在运行，请等待完成或先停止');

    const spec = EXT_AGENT_SPECS[agentId];
    const bin = this.resolveBin(spec.bin);
    if (!bin) throw new Error(`${spec.name} CLI 未安装`);

    const mode: ExtAgentMode = input.mode && VALID_MODES.has(input.mode) ? input.mode : 'auto';
    const rawEffort = typeof input.effort === 'string' ? input.effort.trim().toLowerCase() : 'default';
    const effort: ExtAgentEffort = VALID_EFFORT_RE.test(rawEffort) ? rawEffort : 'default';
    let resolvedModel = input.model?.trim() || undefined;
    if (agentId === 'agy' && resolvedModel && effort !== 'default') {
      const catalog = await listExtAgentModels('agy', false).catch(() => null);
      const fam = catalog?.models.find((m) => m.id === resolvedModel || Object.values(m.effortVariants ?? {}).includes(resolvedModel!));
      if (fam?.effortVariants?.[effort]) resolvedModel = fam.effortVariants[effort];
    }
    const selection = Array.isArray(input.selection) ? input.selection.filter((id) => typeof id === 'string').slice(0, 50) : [];

    const store = await this.loadStore(projectId, agentId);
    const session = this.currentSession(store);
    const now = Date.now();
    const isAutoWake = Boolean(internal?.autoWake);
    if (!isAutoWake) this.autoWakeCounts.set(session.id, 0);
    if (!isAutoWake && session.entries.length === 0) session.title = makeTitle(text);

    const leadEntry: ExtAgentEntry = isAutoWake
      ? {
          id: randomUUID(),
          kind: 'event',
          text: internal?.eventText ?? '后台生成任务已全部完成，自动继续…',
          at: now,
        }
      : {
          id: randomUUID(),
          kind: 'user',
          text,
          ...(selection.length ? { selection } : {}),
          at: now,
        };
    const assistantEntry: ExtAgentEntry = {
      id: randomUUID(),
      kind: 'assistant',
      text: '',
      startedAt: now,
      at: now + 1,
    };
    session.entries.push(leadEntry, assistantEntry);
    session.updatedAt = now;
    await this.saveStore(projectId, agentId, store);

    const boardNote = !isAutoWake && this.describeBoard ? await this.describeBoard(projectId, selection).catch(() => '') : '';
    const planNote = '当前处于只读计划模式：仅读取和分析，严禁修改画布或本地文件。';
    const asyncNote = this.tasks && mode !== 'plan' ? '异步生成任务提交后，宿主会在 GPU 完成后自动唤醒你继续，不必长时间停留在 wait_for_items。' : '';
    const prompt = isAutoWake
      ? text
      : boardNote
        ? `[Kynflow 画布上下文]\n${boardNote}${mode === 'plan' ? `\n${planNote}` : ''}${asyncNote ? `\n${asyncNote}` : ''}\n\n[用户指令]\n${text}`
        : mode === 'plan'
          ? `[模式：只读计划 — 仅读取和分析，严禁修改画布或本地文件]\n\n${text}`
          : asyncNote
            ? `[Kynflow 提示]\n${asyncNote}\n\n[用户指令]\n${text}`
            : text;
    const mcpUrl = this.hostedMcpUrl(agentId);
    const mcpConfigured = this.checkMcp(agentId);
    const disabledCodexMcpServers = agentId === 'codex' ? listOtherCodexMcpServers(this.codexConfigPath) : undefined;
    const built = buildCliCommand({
      agentId,
      prompt,
      cliSessionId: session.cliSessionId,
      mode,
      effort,
      model: resolvedModel,
      mcpUrl,
      mcpConfigured,
      disabledCodexMcpServers,
    });

    const runState = {
      projectId,
      agentId,
      sessionId: session.id,
      mode,
      effort,
      model: resolvedModel,
      aborted: false,
      abortFn: async () => {},
    };
    this.running.set(k, runState);

    this.emit({ projectId, agentId, sessionId: session.id, entry: leadEntry, running: true, sessions: this.listInfos(store, projectId, agentId) });
    this.emit({ projectId, agentId, sessionId: session.id, entry: { ...assistantEntry }, running: true });

    const toolEntries = new Map<string, Extract<ExtAgentEntry, { kind: 'tool' }>>();
    const toolStarts = new Map<string, number>();
    let buffer = '';
    let stderr = '';
    let sawDelta = false;
    let lastError = '';
    let finished = false;

    const upsertEntry = (entry: ExtAgentEntry) => {
      const idx = session.entries.findIndex((e) => e.id === entry.id);
      if (idx >= 0) {
        session.entries[idx] = entry;
      } else if (entry.kind === 'tool' || entry.kind === 'event') {
        const assistantIdx = session.entries.findIndex((e) => e.id === assistantEntry.id);
        if (assistantIdx >= 0 && !assistantEntry.text) session.entries.splice(assistantIdx, 0, entry);
        else session.entries.push(entry);
      } else {
        session.entries.push(entry);
      }
      session.updatedAt = Date.now();
      this.emit({ projectId, agentId, sessionId: session.id, entry: { ...entry }, running: true });
    };

    const applyChunk = (chunk: ParsedChunk): boolean => {
      if (chunk.kind === 'session') {
        if (session.cliSessionId !== chunk.id) {
          session.cliSessionId = chunk.id;
          this.emit({ projectId, agentId, sessionId: session.id, cliSessionId: chunk.id, sessions: this.listInfos(store, projectId, agentId) });
        }
      } else if (chunk.kind === 'text_delta') {
        sawDelta = true;
        assistantEntry.text += chunk.text;
        upsertEntry(assistantEntry);
      } else if (chunk.kind === 'text_full') {
        if (!sawDelta || chunk.text.length >= assistantEntry.text.length) {
          assistantEntry.text = chunk.text;
          upsertEntry(assistantEntry);
        }
      } else if (chunk.kind === 'tool_start') {
        if (!toolStarts.has(chunk.id)) toolStarts.set(chunk.id, Date.now());
        const existing = toolEntries.get(chunk.id);
        const entry: Extract<ExtAgentEntry, { kind: 'tool' }> = existing ?? {
          id: `tool-${chunk.id}`,
          kind: 'tool',
          name: chunk.name,
          status: 'running',
          ...(chunk.input ? { input: chunk.input } : {}),
          at: Date.now(),
        };
        if (chunk.input) entry.input = chunk.input;
        toolEntries.set(chunk.id, entry);
        // Keep assistant text visually after earlier tool cards by inserting right before the empty tail assistant when needed.
        const existingIdx = session.entries.findIndex((e) => e.id === entry.id);
        if (existingIdx < 0) {
          const assistantIdx = session.entries.findIndex((e) => e.id === assistantEntry.id);
          if (assistantIdx >= 0 && !assistantEntry.text) session.entries.splice(assistantIdx, 0, entry);
          else session.entries.push(entry);
        }
        this.emit({ projectId, agentId, sessionId: session.id, entry: { ...entry }, running: true });
      } else if (chunk.kind === 'tool_end') {
        const startedAt = toolStarts.get(chunk.id);
        const entry: Extract<ExtAgentEntry, { kind: 'tool' }> = toolEntries.get(chunk.id) ?? {
          id: `tool-${chunk.id}`,
          kind: 'tool',
          name: chunk.name ?? 'tool',
          status: 'done',
          at: Date.now(),
        };
        entry.status = chunk.isError ? 'error' : 'done';
        if (chunk.output) entry.output = chunk.output;
        if (chunk.exitCode !== undefined) entry.exitCode = chunk.exitCode;
        const dur = chunk.durationMs ?? (startedAt ? Date.now() - startedAt : undefined);
        if (dur !== undefined) entry.durationMs = dur;
        toolEntries.set(chunk.id, entry);
        upsertEntry(entry);
      } else if (chunk.kind === 'error') {
        lastError = chunk.message;
        assistantEntry.error = chunk.message;
        upsertEntry(assistantEntry);
      } else if (chunk.kind === 'event') {
        upsertEntry({ id: randomUUID(), kind: 'event', text: chunk.text, at: Date.now() });
      } else if (chunk.kind === 'turn_done') {
        return true;
      }
      return false;
    };

    const finishRun = async (code: number | null, spawnErr?: Error) => {
      if (finished) return;
      finished = true;
      this.running.delete(k);
      for (const entry of toolEntries.values()) {
        if (entry.status === 'running') {
          entry.status = runState.aborted || Boolean(spawnErr) || (code !== null && code !== 0) ? 'error' : 'done';
          this.emit({ projectId, agentId, sessionId: session.id, entry: { ...entry }, running: false });
        }
      }
      if (spawnErr) {
        assistantEntry.error = spawnErr.message;
      } else if (runState.aborted) {
        if (!assistantEntry.text && !assistantEntry.error) {
          upsertEntry({ id: randomUUID(), kind: 'event', text: '已停止', at: Date.now() });
        }
      } else if (code !== 0 && !lastError) {
        const cleanErr = stderr.trim().split('\n').slice(-6).join('\n') || `进程退出（代码 ${code ?? 'unknown'}）`;
        assistantEntry.error = cleanErr;
      }
      assistantEntry.durationMs = Date.now() - (assistantEntry.startedAt ?? now);
      // Drop empty placeholder assistant message if stopped cleanly with nothing emitted.
      if (!assistantEntry.text && !assistantEntry.error) {
        session.entries = session.entries.filter((e) => e.id !== assistantEntry.id);
      }
      session.updatedAt = Date.now();
      await this.saveStore(projectId, agentId, store).catch(() => {});
      if (assistantEntry.text || assistantEntry.error) {
        this.emit({ projectId, agentId, sessionId: session.id, entry: { ...assistantEntry }, running: false, sessions: this.listInfos(store, projectId, agentId) });
      } else {
        this.emit({ projectId, agentId, sessionId: session.id, running: false, reset: true, sessions: this.listInfos(store, projectId, agentId) });
      }
      if (!runState.aborted) {
        const queue = this.pendingWakes.get(k);
        const next = queue?.shift();
        if (queue && !queue.length) this.pendingWakes.delete(k);
        if (next && this.currentSession(store).id === next.sessionId) {
          const count = this.autoWakeCounts.get(next.sessionId) ?? 0;
          if (count < MAX_AUTO_WAKES) {
            this.autoWakeCounts.set(next.sessionId, count + 1);
            queueMicrotask(() => {
              void this.send(
                projectId,
                agentId,
                { text: next.prompt, mode: next.mode, effort: next.effort, model: next.model },
                { autoWake: true, eventText: next.eventText },
              ).catch((err) => console.error('ext-agent: queued auto-wake failed', err));
            });
          }
        }
      }
    };

    let onTurnDone: (() => void) | null = null;
    const handleLine = (line: string) => {
      const chunks = parseStreamLine(agentId, line);
      let sawTurnDone = false;
      for (const chunk of chunks) {
        if (applyChunk(chunk)) sawTurnDone = true;
      }
      if (sawTurnDone) onTurnDone?.();
    };

    const runOneShot = (attempt: number) => {
      buffer = '';
      stderr = '';
      let settled = false;
      let termTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const clearCleanupTimers = () => {
        if (termTimer) {
          clearTimeout(termTimer);
          termTimer = undefined;
        }
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
      };

      const proc: ChildProcess = spawn(bin, built.args, {
        cwd: this.cwd,
        env: cliEnv(),
        stdio: [built.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
      runState.abortFn = async () => {
        try {
          proc.kill('SIGTERM');
        } catch {
          /* already exited */
        }
        const timer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
              /* already exited */
            }
          }
        }, 2500);
        timer.unref?.();
        proc.once('close', () => clearTimeout(timer));
      };
      this.running.set(k, runState);

      if (built.stdin !== undefined && proc.stdin) {
        proc.stdin.write(built.stdin);
        proc.stdin.end();
      }

      proc.stdout?.on('data', (chunk) => {
        buffer += String(chunk);
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleLine(line);
          nl = buffer.indexOf('\n');
        }
      });
      proc.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
        if (stderr.length > 4000) stderr = stderr.slice(-4000);
      });

      const finalizeAborted = async () => {
        await finishRun(null);
      };

      const finalize = async (code: number | null, spawnErr?: Error) => {
        clearCleanupTimers();
        if (settled) return;
        settled = true;
        if (buffer.trim()) {
          handleLine(buffer);
          buffer = '';
        }
        const rawErr = spawnErr
          ? spawnErr.message
          : lastError || (code !== 0 ? stderr.trim().split('\n').slice(-6).join('\n') || `进程退出（代码 ${code ?? 'unknown'}）` : '');

        if (
          agentId === 'agy' &&
          attempt === 0 &&
          !runState.aborted &&
          !spawnErr &&
          !assistantEntry.text &&
          toolEntries.size === 0 &&
          rawErr &&
          isTransientAgyStartupError(rawErr)
        ) {
          upsertEntry({ id: randomUUID(), kind: 'event', text: '连接波动，正在自动重试…', at: Date.now() });
          assistantEntry.error = undefined;
          lastError = '';
          this.emit({ projectId, agentId, sessionId: session.id, entry: { ...assistantEntry }, running: true });
          const timer = setTimeout(() => {
            if (!runState.aborted) runOneShot(1);
            else void finalizeAborted();
          }, 1200);
          timer.unref?.();
          return;
        }

        await finishRun(code, spawnErr);
      };

      onTurnDone = () => {
        if (settled || runState.aborted) return;
        if (agentId === 'agy' && attempt === 0 && !assistantEntry.text && toolEntries.size === 0 && lastError && isTransientAgyStartupError(lastError)) {
          return;
        }
        settled = true;
        termTimer = setTimeout(() => {
          termTimer = undefined;
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill('SIGTERM');
            } catch {
              /* already exited */
            }
            killTimer = setTimeout(() => {
              killTimer = undefined;
              if (proc.exitCode === null && proc.signalCode === null) {
                try {
                  proc.kill('SIGKILL');
                } catch {
                  /* already exited */
                }
              }
            }, 2500);
            killTimer.unref?.();
          }
        }, 800);
        termTimer.unref?.();
        void finishRun(0);
      };

      proc.on('error', (err) => void finalize(1, err));
      proc.on('close', (code) => void finalize(code));
    };

    if (this.persistent && !this.pool.isDisabled(agentId)) {
      void (async () => {
        try {
          const handle = await this.pool.runTurn(
            {
              agentId,
              projectId,
              sessionId: session.id,
              cliSessionId: session.cliSessionId,
              prompt,
              mode,
              effort,
              model: resolvedModel,
              mcpUrl,
              mcpConfigured,
              cwd: this.cwd,
              bin,
              env: cliEnv(),
              disabledCodexMcpServers,
            },
            { onChunk: (chunk) => void applyChunk(chunk) },
          );
          runState.abortFn = handle.abort;
          if (runState.aborted) {
            await handle.abort();
            await finishRun(null);
            return;
          }
          const result = await handle.done;
          if (result.error) {
            lastError = result.error;
            assistantEntry.error = result.error;
            upsertEntry(assistantEntry);
          }
          await finishRun(result.error ? 1 : 0);
        } catch (err) {
          if (err instanceof WorkerStartupUnsupportedError && !runState.aborted) {
            runOneShot(0);
            return;
          }
          if (runState.aborted) await finishRun(null);
          else await finishRun(1, err as Error);
        }
      })();
      return;
    }

    runOneShot(0);
  }
}
