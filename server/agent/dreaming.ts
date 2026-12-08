import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type AgentExperience,
  type AgentMemory,
  type DreamResult,
  ENTITY_KINDS,
  ENTITY_WIKI_CHARS,
  MEMORY_TYPES,
  type MemoryEntityKind,
  type MemoryPromotion,
  type MemoryScope,
  type MemoryType,
  isActiveEntity,
  isActiveMemory,
  memorySimilarity,
} from '../../shared/types.ts';
import { type CanvasDeps, readBoard } from './board.ts';
import type { ExperienceStore } from './experience.ts';
import { type EntityOp, type MemoryOp, type MemoryStore } from './memory.ts';
import type { ModelRuntime } from './runtime/models.ts';
import type { AgentTraceStore } from './trace/store.ts';
import type { AgentRunTrace } from './trace/types.ts';
import { writeJson } from './write.ts';

const DEFAULT_COOLDOWN_MS = 5 * 60_000;
const DEFAULT_DEBOUNCE_MS = 1500;
const DREAM_RESULT_TAG = /<dream_result>([\s\S]*?)<\/dream_result>/i;
const FENCED_JSON = /```(?:json)?\s*([\s\S]*?)```/i;

export const DREAM_PROMPT = `你在做 Kynflow 画布助手的离线记忆复盘（Dreaming）。
你的任务是对照「近期执行记录（Trace + 用户反馈）」、「画布最新状态（含审查结论）」和「现有记忆 / 经验」，整理、纠偏并结构化跨会话记忆。

请严格按以下原则操作，所有修改必须有充分证据支持，没有证据就不要改：
1. 纠错与更新：如果画布最新定稿、用户反馈或最新对话证明某条记忆已过时或被推翻，用 memoryOps 将其 update 或 delete；不要保留互相矛盾的两条。
2. 收拢与 Wiki 化（实体档案）：把散落的细节事实归挂到对应的 entityId，或整合成设定条目的结构化 Markdown 档案（entityOps 的 wiki 字段，≤ ${ENTITY_WIKI_CHARS} 字），可用 [[实体id]] 交叉引用关联实体（如 [[e_abc123]]）；实体 summary 保持一句话（≤ 240 字），把 L4 提示词留给核心设定索引。
3. 尊重自动记忆开关：某个作用域标明了 auto=false 时，绝不向该作用域写入（delete 除外）。
4. 提炼过程经验：对于 experienceRefinements，把机械的「已观测工具：...」重写为简洁、可跨会话复用的策略或避坑经验（只改写列表中给出的 id，不要修改用户已确认的条目）。
5. 跨画布晋升建议：仅当画布属于某个系列（series）时，如果画布记忆里有明显适用于整个系列的设定或风格规则、且系列记忆里尚未收录，放到 promotions。

输出格式：只输出一个 <dream_result>...</dream_result> JSON 对象，不需要额外解释；不需要修改某项时留空数组：
<dream_result>
{
  "entityOps": [
    { "action": "add|update|delete", "scope": "board|series", "id": "update/delete 时填", "kind": "character|scene|prop|style", "name": "...", "summary": "...", "wiki": "Markdown 档案，可含 [[e...]] 链接", "links": ["e..."] }
  ],
  "memoryOps": [
    { "action": "add|update|delete", "scope": "board|series|user", "id": "update/delete 时填", "type": "setting|decision|preference|feedback", "text": "...", "why": "...", "entityId": "可选" }
  ],
  "experienceRefinements": [
    { "id": "已有经验 id", "task": "可选，更清晰的任务描述", "strategy": "提炼后的可复用策略与避坑经验" }
  ],
  "promotions": [
    { "text": "建议提升到系列的设定", "type": "setting|decision|preference", "why": "原因" }
  ]
}
</dream_result>`;

export interface ExperienceRefinement {
  id: string;
  task?: string;
  strategy: string;
}

export interface DreamPromotionSuggestion {
  text: string;
  type: MemoryType;
  why?: string;
}

export interface ParsedDreamOutput {
  entityOps: EntityOp[];
  memoryOps: MemoryOp[];
  experienceRefinements: ExperienceRefinement[];
  promotions: DreamPromotionSuggestion[];
  malformed: boolean;
}

interface StoredDreamPromotion {
  text: string;
  type: MemoryType;
  why?: string;
  at: number;
  projectId: string;
  projectName: string;
}

const VALID_SCOPES = new Set<MemoryScope>(['series', 'board', 'user']);
const VALID_ACTIONS = new Set(['add', 'update', 'delete']);

function extractJsonBody(text: string): string | undefined {
  const tagged = text.match(DREAM_RESULT_TAG)?.[1]?.trim();
  if (tagged) return tagged;
  const fenced = text.match(FENCED_JSON)?.[1]?.trim();
  if (fenced) return fenced;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;
  return undefined;
}

/** Validates and sanitizes raw model JSON from a Dreaming pass. */
export function parseDreamOutput(text: string): ParsedDreamOutput {
  const empty: ParsedDreamOutput = {
    entityOps: [],
    memoryOps: [],
    experienceRefinements: [],
    promotions: [],
    malformed: false,
  };
  const body = extractJsonBody(text);
  if (!body) return { ...empty, malformed: Boolean(text.trim()) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ...empty, malformed: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...empty, malformed: true };
  }
  const obj = parsed as Record<string, unknown>;

  const entityOps: EntityOp[] = [];
  if (Array.isArray(obj.entityOps)) {
    for (const raw of obj.entityOps.slice(0, 12)) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const action = typeof r.action === 'string' && VALID_ACTIONS.has(r.action) ? (r.action as EntityOp['action']) : undefined;
      if (!action) continue;
      const scope = r.scope === 'series' ? 'series' : r.scope === 'board' || r.scope === undefined ? 'board' : undefined;
      if (!scope) continue;
      const kind = typeof r.kind === 'string' && ENTITY_KINDS.includes(r.kind as MemoryEntityKind) ? (r.kind as MemoryEntityKind) : undefined;
      const refs = Array.isArray(r.refs)
        ? r.refs
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
            .map((item) => ({
              ...(typeof item.itemId === 'string' && item.itemId ? { itemId: item.itemId } : {}),
              ...(typeof item.assetId === 'string' && item.assetId ? { assetId: item.assetId } : {}),
            }))
            .filter((item) => item.itemId || item.assetId)
        : undefined;
      const links = Array.isArray(r.links) ? r.links.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : undefined;
      entityOps.push({
        action,
        scope,
        ...(typeof r.id === 'string' && r.id.trim() ? { id: r.id.trim() } : {}),
        ...(kind ? { kind } : {}),
        ...(typeof r.name === 'string' ? { name: r.name } : {}),
        ...(typeof r.summary === 'string' ? { summary: r.summary } : {}),
        ...(typeof r.wiki === 'string' ? { wiki: r.wiki } : {}),
        ...(links?.length ? { links } : {}),
        ...(refs?.length ? { refs } : {}),
      });
    }
  }

  const memoryOps: MemoryOp[] = [];
  if (Array.isArray(obj.memoryOps)) {
    for (const raw of obj.memoryOps.slice(0, 15)) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const action = typeof r.action === 'string' && VALID_ACTIONS.has(r.action) ? (r.action as MemoryOp['action']) : undefined;
      const scope = typeof r.scope === 'string' && VALID_SCOPES.has(r.scope as MemoryScope) ? (r.scope as MemoryScope) : undefined;
      if (!action || !scope) continue;
      const type = typeof r.type === 'string' && MEMORY_TYPES[scope].includes(r.type as MemoryType) ? (r.type as MemoryType) : undefined;
      memoryOps.push({
        action,
        scope,
        ...(typeof r.id === 'string' && r.id.trim() ? { id: r.id.trim() } : {}),
        ...(type ? { type } : {}),
        ...(typeof r.text === 'string' ? { text: r.text } : {}),
        ...(typeof r.why === 'string' ? { why: r.why } : {}),
        ...(typeof r.entityId === 'string' && r.entityId.trim() ? { entityId: r.entityId.trim() } : {}),
      });
    }
  }

  const experienceRefinements: ExperienceRefinement[] = [];
  if (Array.isArray(obj.experienceRefinements)) {
    for (const raw of obj.experienceRefinements.slice(0, 10)) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const id = typeof r.id === 'string' ? r.id.trim() : '';
      const strategy = typeof r.strategy === 'string' ? r.strategy.trim() : '';
      if (!id || !strategy) continue;
      experienceRefinements.push({
        id,
        strategy,
        ...(typeof r.task === 'string' && r.task.trim() ? { task: r.task.trim() } : {}),
      });
    }
  }

  const promotions: DreamPromotionSuggestion[] = [];
  if (Array.isArray(obj.promotions)) {
    for (const raw of obj.promotions.slice(0, 8)) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as Record<string, unknown>;
      const text = typeof r.text === 'string' ? r.text.trim() : '';
      if (!text) continue;
      const type = typeof r.type === 'string' && MEMORY_TYPES.series.includes(r.type as MemoryType) ? (r.type as MemoryType) : 'setting';
      promotions.push({
        text,
        type,
        ...(typeof r.why === 'string' && r.why.trim() ? { why: r.why.trim() } : {}),
      });
    }
  }

  return { entityOps, memoryOps, experienceRefinements, promotions, malformed: false };
}

export interface DreamRunnerDeps {
  dir: string;
  canvasDeps: CanvasDeps;
  modelRuntime: ModelRuntime;
  memory: MemoryStore;
  experience: ExperienceStore;
  traceStore: AgentTraceStore;
  seriesOf: (projectId: string) => Promise<string | undefined>;
  onMemoryChanged: (projectId: string) => void;
  cooldownMs?: number;
  debounceMs?: number;
}

function summarizeTraces(traces: AgentRunTrace[]): string {
  if (!traces.length) return '（无近期运行记录）';
  return traces
    .slice(0, 5)
    .map((trace) => {
      const fb = trace.outcome.userFeedback;
      const fbNote = fb ? ` · 用户反馈=${fb.verdict}${fb.comment ? `（${fb.comment.slice(0, 200)}）` : ''}` : '';
      const lastErr = trace.events.findLast((e) => e.error)?.error;
      const errNote = lastErr ? ` · 错误=${lastErr.message.slice(0, 160)}` : '';
      return `- [${trace.runId}] 状态=${trace.outcome.status}${fbNote}${errNote} · 意图：${trace.userIntent.slice(0, 180)} · 输出节点=${trace.outputs.slice(0, 8).join(',') || '无'}`;
    })
    .join('\n');
}

function formatScopeForDream(title: string, m: AgentMemory): string {
  const entities = m.entities.filter(isActiveEntity);
  const entityLines = entities.map(
    (e) =>
      `- [${e.id} · ${e.kind}] ${e.name}${e.summary ? `：${e.summary}` : ''}${e.wiki ? `\n  档案：${e.wiki.slice(0, 400)}` : ''}`,
  );
  const entries = m.entries.filter(isActiveMemory);
  const entryLines = entries.map(
    (e) => `- [${e.id} · ${e.type}${e.entityId ? ` · entity=${e.entityId}` : ''}${e.pinned ? ' · pinned' : ''}] ${e.text}${e.why ? `（${e.why}）` : ''}`,
  );
  return [
    `### ${title} (auto=${m.auto})`,
    ...(entityLines.length ? ['设定条目：', ...entityLines] : ['设定条目：（空）']),
    ...(entryLines.length ? ['记忆条目：', ...entryLines] : ['记忆条目：（空）']),
  ].join('\n');
}

/** Coordinates debounced, per-project offline dreaming passes (`source.kind = 'review'`). */
export class DreamRunner {
  private readonly inFlight = new Map<string, Promise<DreamResult>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastDreamAt = new Map<string, number>();
  private readonly cooldownMs: number;
  private readonly debounceMs: number;

  constructor(private readonly deps: DreamRunnerDeps) {
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  }

  /** Debounced background trigger; never throws or blocks active user runs. */
  schedule(projectId: string) {
    const prev = this.timers.get(projectId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.timers.delete(projectId);
      void this.run(projectId, { force: false }).catch((err) => {
        console.error('agent: offline dreaming failed:', (err as Error).message);
      });
    }, this.debounceMs);
    timer.unref?.();
    this.timers.set(projectId, timer);
  }

  dispose() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private promoFile(seriesId: string) {
    return join(this.deps.dir, `dream-promotions-${seriesId}.json`);
  }

  private async readStoredPromotions(seriesId: string): Promise<StoredDreamPromotion[]> {
    try {
      const raw = JSON.parse(await readFile(this.promoFile(seriesId), 'utf8'));
      return Array.isArray(raw) ? (raw as StoredDreamPromotion[]) : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  /** Semantic series promotion suggestions created by dreaming, excluding entries already in series memory. */
  async semanticPromotions(seriesId: string, seriesMemory: AgentMemory): Promise<MemoryPromotion[]> {
    const stored = await this.readStoredPromotions(seriesId).catch(() => []);
    if (!stored.length) return [];
    const known = seriesMemory.entries.filter(isActiveMemory);
    return stored
      .filter((item) => !known.some((entry) => memorySimilarity(entry.text, item.text) >= 0.75))
      .map((item) => ({
        text: item.text,
        type: item.type,
        ...(item.why ? { why: item.why } : {}),
        boards: [{ id: item.projectId, name: item.projectName }],
        at: item.at,
        source: 'dream' as const,
      }));
  }

  async run(projectId: string, opts?: { force?: boolean }): Promise<DreamResult> {
    const existing = this.inFlight.get(projectId);
    if (existing) return existing;
    const task = this.execute(projectId, opts).finally(() => {
      if (this.inFlight.get(projectId) === task) this.inFlight.delete(projectId);
    });
    this.inFlight.set(projectId, task);
    return task;
  }

  private emptyResult(ran: boolean, reason?: string): DreamResult {
    return {
      ran,
      ...(reason ? { reason } : {}),
      memoryDone: [],
      memoryRefused: [],
      entityDone: [],
      entityRefused: [],
      experiencesRefined: 0,
      promotionsSuggested: 0,
      at: Date.now(),
    };
  }

  private async execute(projectId: string, opts?: { force?: boolean }): Promise<DreamResult> {
    const force = Boolean(opts?.force);
    const model = this.deps.modelRuntime.summaryModel ?? this.deps.modelRuntime.model;
    if (!model) return this.emptyResult(false, 'no_model');

    const now = Date.now();
    const last = this.lastDreamAt.get(projectId) ?? 0;
    if (!force && last > 0 && now - last < this.cooldownMs) {
      return this.emptyResult(false, 'cooldown');
    }

    const seriesId = await this.deps.seriesOf(projectId);
    const [traces, boardMem, seriesMem, userMem, experiences] = await Promise.all([
      this.deps.traceStore.list(projectId).catch(() => [] as AgentRunTrace[]),
      this.deps.memory.read('board', projectId),
      seriesId ? this.deps.memory.read('series', seriesId) : Promise.resolve(undefined),
      this.deps.memory.read('user', projectId),
      this.deps.experience.list().catch(() => [] as AgentExperience[]),
    ]);

    const hasAuto = boardMem.auto || userMem.auto || Boolean(seriesMem?.auto);
    if (!force && !hasAuto) return this.emptyResult(false, 'auto_off');

    const latestTraceAt = traces.reduce((max, trace) => {
      const fbAt = trace.outcome.userFeedback?.at ?? 0;
      return Math.max(max, trace.finishedAt ?? trace.startedAt, fbAt);
    }, 0);
    if (!force && last > 0 && latestTraceAt <= last) {
      return this.emptyResult(false, 'no_new_activity');
    }

    const board = await readBoard(this.deps.canvasDeps, projectId).catch(() => undefined);
    const boardSummary = board
      ? board.items
          .slice(-30)
          .map((item) => {
            const parts = [`- [${item.id} · ${item.kind}] ${item.name || '未命名'}`];
            if (item.group) parts.push(`group=${item.group}`);
            if (item.review) parts.push(`人工复核=${item.review.verdict}${item.review.reason ? `(${item.review.reason})` : ''}`);
            if (item.critic) parts.push(`视觉审查=${item.critic.verdict}`);
            if (item.text) parts.push(`文本：${item.text.slice(0, 120)}`);
            return parts.join(' · ');
          })
          .join('\n') || '（空画布）'
      : '（无法读取画布）';

    const projectExperiences = experiences.filter((e) => e.projectId === projectId).slice(-10);
    const expSummary = projectExperiences.length
      ? projectExperiences
          .map(
            (e) =>
              `- [${e.id} · ${e.outcome} · confirmation=${e.confirmation}] 任务：${e.task.slice(0, 140)} | 策略：${e.strategy.slice(0, 220)}`,
          )
          .join('\n')
      : '（无经验记录）';

    const promptBody = [
      `画布名称：${board?.name ?? projectId}（所属系列：${seriesId ?? '无'}）`,
      `## 近期执行记录与反馈\n${summarizeTraces(traces)}`,
      `## 画布最新节点概况\n${boardSummary}`,
      `## 现有记忆\n${[
        formatScopeForDream('user（所有画布）', userMem),
        ...(seriesMem ? [formatScopeForDream('series（整个系列）', seriesMem)] : []),
        formatScopeForDream('board（当前画布）', boardMem),
      ].join('\n\n')}`,
      `## 已有过程经验（仅可优化 confirmation!==user 的条目）\n${expSummary}`,
    ].join('\n\n');

    const reply = await this.deps.modelRuntime.models.completeSimple(model, {
      systemPrompt: DREAM_PROMPT,
      messages: [{ role: 'user', content: promptBody, timestamp: Date.now() }],
    });
    const rawText = reply.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('')
      .trim();
    if (reply.stopReason === 'error' || !rawText) {
      return this.emptyResult(false, 'model_error');
    }

    const parsed = parseDreamOutput(rawText);
    if (parsed.malformed) {
      return this.emptyResult(false, 'malformed');
    }

    const origin = { kind: 'review' as const };
    const entityRes = parsed.entityOps.length
      ? await this.deps.memory.applyEntities(projectId, parsed.entityOps, seriesId, origin)
      : { done: [], refused: [] };
    const memRes = parsed.memoryOps.length
      ? await this.deps.memory.apply(projectId, parsed.memoryOps, seriesId, origin)
      : { done: [], refused: [] };
    const experiencesRefined = await this.deps.experience.refine(projectId, parsed.experienceRefinements);

    let promotionsSuggested = 0;
    if (seriesId && parsed.promotions.length) {
      const existingPromos = await this.readStoredPromotions(seriesId).catch(() => []);
      const seriesActive = (seriesMem?.entries ?? []).filter(isActiveMemory);
      const added: StoredDreamPromotion[] = [];
      for (const candidate of parsed.promotions) {
        if (seriesActive.some((e) => memorySimilarity(e.text, candidate.text) >= 0.75)) continue;
        if ([...existingPromos, ...added].some((e) => memorySimilarity(e.text, candidate.text) >= 0.75)) continue;
        added.push({
          text: candidate.text,
          type: candidate.type,
          ...(candidate.why ? { why: candidate.why } : {}),
          at: now,
          projectId,
          projectName: board?.name ?? projectId,
        });
      }
      if (added.length) {
        promotionsSuggested = added.length;
        await writeJson(this.promoFile(seriesId), () => [...existingPromos, ...added].slice(-30));
      }
    }

    this.lastDreamAt.set(projectId, now);
    if (entityRes.done.length || memRes.done.length) {
      this.deps.onMemoryChanged(projectId);
    }

    return {
      ran: true,
      memoryDone: memRes.done,
      memoryRefused: memRes.refused,
      entityDone: entityRes.done,
      entityRefused: entityRes.refused,
      experiencesRefined,
      promotionsSuggested,
      at: now,
    };
  }
}
