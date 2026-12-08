import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Api, Model, TextContent } from '@earendil-works/pi-ai';
import type { Lang } from '../../../shared/i18n.ts';
import type { AgentHarnessProfile, AgentTraceEvent, Project } from '../../../shared/types.ts';
import { type CanvasDeps, describeItem, readBoard } from '../board.ts';
import { buildFocusedContext, buildTaskContext } from '../context.ts';
import { ContextBuilder, contextBlock, estimateContextTokens } from '../context-builder.ts';
import { speedNote } from '../estimate.ts';
import type { ExperienceStore } from '../experience.ts';
import { formatMemoryHit, type MemoryHit, type MemoryStore } from '../memory.ts';
import { systemPrompt } from '../prompt.ts';
import type { SkillEngine } from '../skills.ts';
import { ToolExecutionError } from '../tool-errors.ts';
import type { RunLimits } from './run-controller.ts';
import { MAX_DESCRIBED, type Session } from './types.ts';

/** The instructions with the memory after them: set when a conversation opens and after condensing, so the cache holds. */
export async function buildSystemPrompt(params: {
  vision: boolean;
  commercial: boolean;
  lang: Lang;
  profile?: AgentHarnessProfile;
  canCritique: boolean;
  skills: SkillEngine;
  availableTools: string[];
  memoryText: string;
  evaluationInstructions?: string;
}): Promise<string> {
  const catalog = params.profile !== 'baseline' ? await params.skills.catalog(params.availableTools) : '';
  return [
    systemPrompt(params.vision, params.commercial, params.lang, params.profile !== 'baseline', params.canCritique),
    catalog,
    params.memoryText,
    params.evaluationInstructions ?? '',
  ].filter(Boolean).join('\n\n');
}

/** Board summary and the selected items, as the model sees them. */
export async function buildBoardContext(
  deps: CanvasDeps,
  s: Session,
  selection: string[],
  readMemoryText: (projectId: string) => Promise<string>,
): Promise<string> {
  const p = await readBoard(deps, s.projectId);
  const selected = selection.map((id) => p.items.find((i) => i.id === id)).filter((i) => i !== undefined);
  const lines = [`画布「${p.name}」，共 ${p.items.length} 个节点。`];
  if (selected.length) {
    lines.push(`用户选中了 ${selected.length} 个节点：`, ...selected.slice(0, MAX_DESCRIBED).map((i) => `- ${describeItem(deps, i, 300)}`));
    const rest = selected.slice(MAX_DESCRIBED);
    if (rest.length) lines.push(`- 另有 ${rest.length} 个：${rest.map((i) => `\`${i.id}\``).join(' ')}（详情用 read_board 查看）`);
  } else {
    lines.push('用户没有选中节点。');
  }
  lines.push(speedNote(deps.tasks.list()));
  if (s.plan) lines.push('现在是计划模式：只读画布、看图、读手册，不出图、不改画布（可用 update_task_graph 的 plan 先起草任务图）。想清楚后用 present_plan 把完整方案交给用户确认；要用户拍板的先用 ask_user 问。');
  else if (s.planOff) {
    lines.push('用户关掉了计划模式，可以动手了。');
    s.planOff = false;
  }
  if (s.memoryNotice) {
    s.memoryNotice = false;
    lines.push('记忆有更新（用户在记忆页改过，或助手刚写入），以这一份为准：', await readMemoryText(s.projectId));
  }
  const open = s.todos.filter((x) => x.status !== 'completed');
  if (open.length) {
    const mark = { completed: 'x', in_progress: '>', pending: ' ' } as const;
    lines.push(`你的待办（${s.todos.length - open.length}/${s.todos.length} 完成）：`, ...s.todos.map((x) => `- [${mark[x.status]}] ${x.content}`));
  }
  return `<canvas_context selection="${selected.map((i) => i.id).join(',')}">\n${lines.join('\n')}\n</canvas_context>\n\n`;
}

/**
 * What the work stands on, written into the summary: the to-do list, the notes and image columns on the
 * board, and the guides read (their text goes with the condensed messages).
 */
export async function buildStateNote(deps: CanvasDeps, s: Session, old: AgentMessage[], profile?: AgentHarnessProfile): Promise<string> {
  const p = await readBoard(deps, s.projectId);
  const lines: string[] = [];
  if (s.todos.length) {
    const mark = { completed: '✓', in_progress: '▶', pending: '·' } as const;
    lines.push(`- 待办：${s.todos.map((x) => `${mark[x.status]} ${x.content}`).join('；')}`);
  }
  if (s.plan) lines.push('- 现在是计划模式');
  const notes = p.items.filter((i) => i.kind === 'text' || i.kind === 'prompt').slice(-30);
  if (notes.length) lines.push(`- 画布上的文本节点：${notes.map((i) => `\`${i.id}\`「${i.name || '无标题'}」${(i.text ?? '').length} 字`).join('，')}`);
  const groups = new Map<string, string[]>();
  for (const i of p.items) if (i.group) groups.set(i.group, [...(groups.get(i.group) ?? []), i.name ?? '']);
  if (groups.size) {
    const named = (names: string[]) => [...new Set(names.filter(Boolean))];
    lines.push(
      `- 图片分组：${[...groups].map(([g, names]) => `${g} ${names.length} 张${named(names).length ? `（${named(names).slice(0, 8).join('、')}${named(names).length > 8 ? '…' : ''}）` : ''}`).join('，')}`,
    );
  }
  const guides = new Set<string>();
  for (const m of old) {
    if (m.role !== 'assistant') continue;
    for (const c of m.content) {
      if (c.type === 'toolCall' && c.name === 'read_guide') {
        const a = c.arguments as { name?: string; section?: string };
        if (a.name) guides.add(a.section ? `${a.name} · ${a.section}` : String(a.name));
      } else if (c.type === 'toolCall' && c.name === 'read_skill') {
        const a = c.arguments as { id?: string; resource?: string; section?: string };
        if (a.id) guides.add(a.section ? `${a.id} · ${a.section}` : a.resource ? `${a.id}/${a.resource}` : a.id);
      }
    }
  }
  const guideTool = profile !== 'baseline' ? 'read_skill' : 'read_guide';
  if (guides.size) lines.push(`- 读过的手册（原文已经不在上下文里了，用到时用 ${guideTool} 重新读那一节）：${[...guides].join('、')}`);
  return lines.length ? `整理时的状态：\n${lines.join('\n')}` : '';
}

/** Appends ephemeral per-inference harness context to the tail so earlier prompt prefixes stay KV-cacheable. */
export function appendHarnessContext(messages: AgentMessage[], context: string): AgentMessage[] {
  if (!context) return messages;
  const target = messages.length - 1;
  const tail = messages[target];
  const index = tail && (tail.role === 'toolResult' || tail.role === 'user') ? target : messages.findLastIndex((m) => m.role === 'user');
  if (index < 0) return messages;
  const suffix: TextContent = { type: 'text', text: `\n<harness_context>\n${context}\n</harness_context>` };
  return messages.map((m, i) => {
    if (i !== index) return m;
    if (m.role === 'toolResult') return { ...m, content: [...m.content, suffix] };
    if (m.role === 'user') {
      const parts = typeof m.content === 'string' ? [{ type: 'text' as const, text: m.content }] : m.content;
      return { ...m, content: [...parts, suffix] };
    }
    return m;
  });
}

export async function buildHarnessContext(params: {
  deps: CanvasDeps;
  s: Session;
  messages: AgentMessage[];
  profile?: AgentHarnessProfile;
  enhancement?: 'legacy' | 'targeted';
  contextMode?: 'focused' | 'providers';
  skills: SkillEngine;
  experience: ExperienceStore;
  memory: MemoryStore;
  memoryVersion: number;
  model?: Model<Api>;
  modelName: string;
  runLimits: RunLimits;
  availableTools: string[];
  seriesOf: (projectId: string) => Promise<string | undefined>;
  syncGraph: (s: Session, emitIfChanged?: boolean) => Promise<Project>;
  recordTrace: (s: Session, event: Omit<AgentTraceEvent, 'id' | 'runId' | 'at'>) => void;
}): Promise<string> {
  const { deps, s, messages } = params;
  if (params.profile === 'baseline') return '';
  const available = params.availableTools;
  let board = s.taskGraph.tasks.length ? await params.syncGraph(s) : undefined;
  const active = s.taskGraph.tasks.find((t) => ['running', 'reviewing', 'ready'].includes(t.status));
  const matched = await params.skills.match(`${s.intent ?? ''} ${active?.objective ?? ''}`, available);
  const rawActive = !s.activeSkillsScope || s.activeSkillsScope === active?.id ? s.activeSkills : [];
  const allowedIds = new Set((await params.skills.list()).filter((skill) => skill.tools.every((tool) => available.includes(tool))).map((skill) => skill.id));
  const scopedActive = rawActive.filter((id) => allowedIds.has(id));
  if (rawActive.length !== scopedActive.length) s.activeSkills = s.activeSkills.filter((id) => allowedIds.has(id));
  if (!s.taskGraph.tasks.length && !scopedActive.length && !matched.length && (params.enhancement === 'legacy' || !s.selection?.length)) return '';
  board ??= await params.syncGraph(s);
  const composed = await params.skills.compose([...scopedActive, ...matched.map((skill) => skill.id)], available);
  const [skillBlocks, experiences] = await Promise.all([
    Promise.resolve(composed.map((skill) => ({ id: `${skill.id}@${skill.version}`, text: skill.instructions }))),
    active ? params.experience.search(active.objective, 3, { model: params.modelName }) : Promise.resolve([]),
  ]);
  if (params.enhancement === 'legacy') return buildTaskContext(s.taskGraph, board.items, skillBlocks, experiences, (item) => describeItem(deps, item, 220));
  const context = buildFocusedContext({ graph: s.taskGraph, items: board.items, skills: skillBlocks, experiences, selection: s.selection, intent: s.intent }, (item) => describeItem(deps, item, 220));
  if (params.contextMode === 'focused') {
    params.recordTrace(s, { type: 'context', result: { mode: 'focused', characters: context.characters, omittedSections: context.omittedSections } });
    return context.text;
  }
  const groups = new Map<string, typeof context.blocks>();
  for (const block of context.blocks) {
    const id = block.source.startsWith('专业技能') ? 'skills' : block.source.startsWith('相关历史经验') ? 'experience' : block.source.startsWith('相关素材') ? 'assets' : 'tasks';
    groups.set(id, [...(groups.get(id) ?? []), block]);
  }
  const memoryQuery = (active?.objective ?? s.intent ?? '').trim();
  let hits: MemoryHit[] = [];
  if (memoryQuery) {
    const seriesId = await params.seriesOf(s.projectId);
    const cacheKey = `${params.memoryVersion}:${seriesId ?? ''}:${s.runId ?? ''}:${memoryQuery}`;
    if (s.harnessMemoryCache?.key === cacheKey) hits = s.harnessMemoryCache.hits;
    else {
      hits = await params.memory.search(s.projectId, { text: memoryQuery }, seriesId);
      s.harnessMemoryCache = { key: cacheKey, hits };
    }
  }
  const inSystemPrompt = s.agent.state.systemPrompt ?? '';
  const recalled = hits
    .filter((hit) => {
      const inPrompt = inSystemPrompt.includes(`[${hit.id} ·`);
      if (!inPrompt) return true;
      return hit.kind === 'entity' && Boolean(hit.hasWiki);
    })
    .slice(0, 5);
  if (recalled.length) groups.set('memory', recalled.map((hit) => contextBlock(`memory:${hit.id}`, formatMemoryHit(hit), false, 0.5)));
  // System already contains pinned memory. History stays in Pi's messages; reserve it once.
  const textMessages = messages.map((message) => JSON.stringify(message, (key, value) => (key === 'data' ? undefined : value))).join('\n');
  const images = messages.reduce((count, message) => count + (Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image').length : 0), 0);
  const hasRequired = [...groups.values()].some((blocks) => blocks.some((block) => block.required));
  let built: Awaited<ReturnType<ContextBuilder['build']>>;
  try {
    built = await new ContextBuilder([...groups].map(([id, blocks]) => ({ id, priority: id === 'tasks' ? 100 : id === 'assets' ? 90 : 50, retrieve: async () => blocks }))).build({
      query: s.intent ?? '',
      contextWindow: params.model?.contextWindow ?? 128000,
      maxTokens: 18000,
      reserves: {
        system: estimateContextTokens(s.agent.state.systemPrompt),
        tools: estimateContextTokens(JSON.stringify(s.agent.state.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })))),
        history: estimateContextTokens(textMessages),
        images: images * 4096,
        output: params.runLimits.maxOutputTokens ?? Math.min(params.model?.maxTokens ?? 8192, 8192),
      },
    });
  } catch (err) {
    if (err instanceof ToolExecutionError && err.code === 'BUDGET_EXCEEDED' && !hasRequired) {
      console.warn('agent: omitted optional harness context due to tight context budget');
      return '';
    }
    throw err;
  }
  params.recordTrace(s, {
    type: 'context',
    result: {
      characters: built.text.length,
      estimatedTokens: built.tokens,
      budget: built.budget,
      reserved: built.reserved,
      estimator: built.estimator,
      sources: built.blocks.map((block) => ({ source: block.source, version: block.version ?? '', required: block.required })),
      omittedSections: built.omitted,
      focusTaskId: context.focusTaskId ?? null,
      skills: composed.map((skill) => `${skill.id}@${skill.version}`),
    },
  });
  return built.text;
}
