import type { Agent, AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, ImageContent, TextContent, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { COMMAND_NAME, MAX_COMMAND_PROMPT, MAX_COMMANDS, builtinCommand } from '../../../shared/commands.ts';
import type { AgentCommand, AgentEntry, AgentPrompt, AgentUsage, MemoryScope } from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { RequestError } from '../../workflows/index.ts';
import { estimateContextTokens } from '../context-builder.ts';
import type { MemoryOp } from '../memory.ts';
import type { CanvasTool, Json } from '../tools/types.ts';
import {
  CLEAR_MIN_CHARS,
  CLEARED,
  COMPACT_AT,
  CONTEXT,
  EVENT,
  HANDOFF,
  IMAGE_DROPPED,
  KEEP_RESULTS,
  MAX_ERROR_CHARS,
  MEMORY_UPDATES,
  QUIET,
  SAID,
  SUMMARY,
  type Session,
  TITLE_CHARS,
  type ToolDetails,
  WORD_CHARS,
  WORDS_BUDGET,
  WORDS_HEAD,
} from './types.ts';

export const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * A tool error as the model should read it. Long ones (ffmpeg, ComfyUI) are cut: the start says what
 * broke, and the rest would only crowd out the work still to do.
 */
export function compactError(message: string, limit = MAX_ERROR_CHARS): string {
  const text = message.trim();
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…\n${t('（后面的内容太长，没有带过来。先按前面说的改，不要用同样的参数重试。）')}`;
}

/** Drains both steering and follow-up queues in priority order without losing or duplicating messages. */
export function drainQueued(agent: Agent): AgentMessage[] {
  const first = agent.peekQueuedMessages();
  if (!first.length) return [];
  agent.clearSteeringQueue();
  const after = agent.peekQueuedMessages();
  agent.clearFollowUpQueue();
  if (after.length === first.length && after.every((message, i) => message === first[i])) return first;
  return [...first, ...after];
}

/** Total tokens of the latest non-error assistant response with recorded usage. */
export function lastUsageSize(messages: AgentMessage[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'assistant' || m.stopReason === 'error' || !m.usage) continue;
    const size = m.usage.input + m.usage.cacheRead + m.usage.cacheWrite + m.usage.output;
    if (size > 0) return size;
  }
  return undefined;
}

/**
 * The user's edits to the prompts on a card, written into the work it holds: `jobs[i].prompt` of a batch, or
 * `prompt` of a single call. Returns each changed prompt as the model should hear of it.
 */
export function editPrompts(target: Json, shown: AgentPrompt[], given: string[]): string[] {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return [];
  const jobs = Array.isArray(target.jobs) ? (target.jobs as { prompt?: Json; name?: Json }[]) : undefined;
  const out: string[] = [];
  shown.forEach((p, i) => {
    const text = typeof given[i] === 'string' ? given[i].trim().slice(0, 8000) : '';
    if (!text || text === p.text) return;
    if (jobs) {
      // Prompts are listed for the jobs that have one, in order.
      const job = jobs.filter((j) => typeof j.prompt === 'string' && j.prompt.trim())[i];
      if (!job) return;
      job.prompt = text;
    } else if (i === 0 && typeof target.prompt === 'string') target.prompt = text;
    else return;
    out.push(`${p.label ? `${p.label}：` : ''}${text}`);
  });
  return out;
}

/** The memory changes a summary ends with; `malformed` says the block was there but could not be read. */
export function readMemoryUpdates(text: string): { ops: MemoryOp[]; malformed: boolean } {
  const m = MEMORY_UPDATES.exec(text);
  if (!m) return { ops: [], malformed: false };
  let list: unknown;
  try {
    list = JSON.parse(m[1].trim() || '[]');
  } catch {
    return { ops: [], malformed: true };
  }
  if (!Array.isArray(list)) return { ops: [], malformed: true };
  const ops = list
    .filter((o): o is Record<string, unknown> => Boolean(o) && typeof o === 'object')
    .filter(
      (o) =>
        (o.action === 'add' || o.action === 'update' || o.action === 'delete') &&
        (o.scope === 'series' || o.scope === 'board' || o.scope === 'user'),
    )
    .slice(0, 20)
    .map((o) => ({
      action: o.action as MemoryOp['action'],
      scope: o.scope as MemoryScope,
      ...(typeof o.id === 'string' ? { id: o.id } : {}),
      ...(typeof o.type === 'string' ? { type: o.type as MemoryOp['type'] } : {}),
      ...(typeof o.text === 'string' ? { text: o.text } : {}),
      ...(typeof o.why === 'string' ? { why: o.why } : {}),
      ...(typeof o.confidence === 'number' && o.confidence >= 0 && o.confidence <= 1 ? { confidence: o.confidence } : {}),
    }));
  return { ops, malformed: false };
}

/** The ops only, for callers that do not care whether the block was well-formed. */
export function memoryUpdates(text: string): MemoryOp[] {
  return readMemoryUpdates(text).ops;
}

/** Saved /commands as given by the page: names unique and not a built-in's, prompts not empty. */
export function checkCommands(list: unknown): AgentCommand[] {
  if (!Array.isArray(list)) throw new RequestError(t('请求格式错误'));
  if (list.length > MAX_COMMANDS) throw new RequestError(t('最多 {n} 个命令', { n: MAX_COMMANDS }));
  const seen = new Set<string>();
  return list.map((c: { name?: unknown; prompt?: unknown }) => {
    const name = String(c?.name ?? '').trim().replace(/^\//, '');
    const prompt = String(c?.prompt ?? '').trim().slice(0, MAX_COMMAND_PROMPT);
    if (!COMMAND_NAME.test(name)) throw new RequestError(t('命令名「{name}」不能有空格或斜杠，最长 20 个字', { name }));
    if (builtinCommand(name)) throw new RequestError(t('「{name}」是内置命令，换个名字', { name }));
    if (seen.has(name.toLowerCase())) throw new RequestError(t('有两个命令都叫「{name}」', { name }));
    if (!prompt) throw new RequestError(t('命令「{name}」的内容是空的', { name }));
    seen.add(name.toLowerCase());
    return { name, prompt };
  });
}

export function textOf(content: string | (TextContent | ImageContent)[]): string {
  return typeof content === 'string' ? content : content.map((c) => (c.type === 'text' ? c.text : '')).join('');
}

export function hasImage(m: AgentMessage): boolean {
  return (m.role === 'toolResult' || m.role === 'user') && typeof m.content !== 'string' && m.content.some((c) => c.type === 'image');
}

export function withoutImages(m: AgentMessage): AgentMessage {
  if (!hasImage(m) || (m.role !== 'toolResult' && m.role !== 'user') || typeof m.content === 'string') return m;
  const content = m.content.map((c): TextContent | ImageContent => (c.type === 'image' ? { type: 'text', text: IMAGE_DROPPED } : c));
  return { ...m, content } as AgentMessage;
}

/** Images cost tokens on every request: keep only the latest batch, and only while the run that looked at it lasts. */
export async function latestImagesOnly(messages: AgentMessage[]): Promise<AgentMessage[]> {
  const last = messages.findLastIndex(hasImage);
  if (last < 0) return messages;
  const keep = last > messages.findLastIndex((m) => m.role === 'user' && !hasImage(m)) ? last : -1;
  return messages.map((m, i) => (i === keep ? m : withoutImages(m)));
}

/**
 * Tokens the panel counts: all but cache reads. A long conversation re-reads the whole context from the
 * cache on every request, at a sliver of the price; counted in, millions of tokens would cost a few cents.
 */
export function paidTokens(u: AssistantMessage['usage'] | undefined): number {
  return u ? u.input + u.output + u.cacheWrite : 0;
}

export function usageOf(messages: AgentMessage[]): AgentUsage {
  const usage = { tokens: 0, cost: 0 };
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    usage.tokens += paidTokens(m.usage);
    usage.cost += m.usage?.cost?.total ?? 0;
  }
  return usage;
}

/**
 * Saves before version 3 counted cache reads in. The messages still there are recounted; the condensed
 * part, whose messages are gone, keeps the share of cache reads the rest of the conversation had.
 */
export function recount(saved: AgentUsage, messages: AgentMessage[]): AgentUsage {
  const assistant = messages.filter((m) => m.role === 'assistant');
  const all = assistant.reduce((n, m) => n + (m.usage?.totalTokens ?? 0), 0);
  const paid = assistant.reduce((n, m) => n + paidTokens(m.usage), 0);
  const gone = Math.max(0, saved.tokens - all);
  return { tokens: Math.round(paid + gone * (all ? paid / all : 1)), cost: saved.cost };
}

/**
 * When to condense: well inside the model's window, since a run adds tool results and images before the
 * next check, and the summary request itself has to fit.
 */
export function compactThreshold(contextWindow: number | undefined): number {
  return contextWindow && contextWindow > 0 ? Math.min(COMPACT_AT, Math.floor(contextWindow * 0.6)) : COMPACT_AT;
}

/** The early conversation as plain text for the summary (long parts clipped to `max` characters in all). */
export function transcriptText(messages: AgentMessage[], max: number): string {
  const lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const text = textOf(m.content).trim();
      lines.push(
        SUMMARY.test(text)
          ? `【之前的整理】${summaryText(text)}`
          : HANDOFF.test(text)
            ? `【阶段交接】${handoffText(text)}`
            : `【用户】${clip(text, 2000)}`,
      );
    } else if (m.role === 'toolResult') lines.push(`【结果】${clip(textOf(m.content), 800)}`);
    else if (m.role === 'assistant') {
      for (const c of m.content) {
        if (c.type === 'text' && c.text.trim()) lines.push(`【助手】${clip(c.text.trim(), 2000)}`);
        if (c.type === 'toolCall') lines.push(`【调用 ${c.name}】${clip(JSON.stringify(c.arguments), 600)}`);
      }
    }
  }
  return clip(lines.join('\n'), max);
}

/** A summary message without its tags and the user's words carried in it. */
export function summaryText(message: string): string {
  return message.replace(/^<canvas_summary>\n?/, '').replace(/\n?<\/canvas_summary>$/, '').replace(SAID, '').replace(WORDS_HEAD, '').trim();
}

export function handoffText(message: string): string {
  return message.replace(/^<canvas_handoff>\n?/, '').replace(/\n?<\/canvas_handoff>$/, '').trim();
}

export function handoffMessage(body: string): string {
  return `<canvas_handoff>\n${body.trim()}\n</canvas_handoff>`;
}

/**
 * What the user typed in these messages, oldest first, without the board context: those words are what
 * a summary loses most easily, and the events that resume a long batch would otherwise push them out.
 */
export function userWords(messages: AgentMessage[]): string[] {
  const words: string[] = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const raw = textOf(m.content).trim();
    if (SUMMARY.test(raw)) words.push(...[...raw.matchAll(SAID)].map((x) => x[1].trim()));
    else if (!EVENT.test(raw)) words.push(raw.replace(CONTEXT, '').trim());
  }
  return words.filter(Boolean).map((w) => clip(w, WORD_CHARS));
}

/** The summary as the model reads it: the condensed text, then the user's first words and as many recent ones as fit. */
export function summaryMessage(summary: string, words: string[]): string {
  const keep = new Set<number>(words.length ? [0] : []);
  let used = words[0]?.length ?? 0;
  for (let i = words.length - 1; i > 0 && used + words[i].length <= WORDS_BUDGET; i--) {
    keep.add(i);
    used += words[i].length;
  }
  const skipped = words.length - keep.size;
  const said = words.filter((_, i) => keep.has(i)).map((w) => `<said>${w}</said>`);
  const quoted = said.length
    ? `\n\n用户说过的原话（按时间顺序，长的截断了${skipped ? `；中间有 ${skipped} 条没列出，要点在上面的整理里` : ''}）：\n${said.join('\n')}`
    : '';
  return `<canvas_summary>\n${summary}${quoted}\n</canvas_summary>`;
}

/** Long strings anywhere in a tool call's arguments, replaced by their length. */
function clearArgs(value: unknown): { value: unknown; freed: number } {
  if (typeof value === 'string') {
    if (value.length <= CLEAR_MIN_CHARS || value.startsWith(CLEARED)) return { value, freed: 0 };
    const line = `${CLEARED} ${value.length} 字，原文在画布上]`;
    return { value: line, freed: value.length - line.length };
  }
  if (!value || typeof value !== 'object') return { value, freed: 0 };
  let freed = 0;
  const each = (v: unknown) => {
    const r = clearArgs(v);
    freed += r.freed;
    return r.value;
  };
  const out = Array.isArray(value) ? value.map(each) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, each(v)]));
  return { value: out, freed };
}

/**
 * Old tool results and long tool arguments, each replaced by a line saying what was there (what Anthropic
 * calls context editing): the board can be read again, and notes and prompts are on it. The last `keep`
 * calls stay whole, and so do errors, which the panel shows. `cleared`: places changed; `freed`: characters.
 */
export function clearOldToolUse(messages: AgentMessage[], keep = KEEP_RESULTS, protectIds?: ReadonlySet<string>): { messages: AgentMessage[]; freed: number; cleared: number } {
  const calls = messages.flatMap((m) => (m.role === 'assistant' ? m.content.flatMap((c) => (c.type === 'toolCall' ? [c.id] : [])) : []));
  const kept = new Set(keep > 0 ? calls.slice(-keep) : []);
  if (protectIds) for (const id of protectIds) kept.add(id);
  let freed = 0;
  let cleared = 0;
  const out = messages.map((m): AgentMessage => {
    if (m.role === 'toolResult') {
      const text = textOf(m.content);
      if (kept.has(m.toolCallId) || m.isError || text.length <= CLEAR_MIN_CHARS || text.startsWith(CLEARED)) return m;
      const line = `${CLEARED}较早的 ${m.toolName} 结果，${text.length} 字，需要时重新调用]`;
      freed += text.length - line.length;
      cleared++;
      return { ...m, content: [{ type: 'text', text: line }] };
    }
    if (m.role !== 'assistant') return m;
    let changed = false;
    const content = m.content.map((c) => {
      if (c.type !== 'toolCall' || kept.has(c.id)) return c;
      const r = clearArgs(c.arguments);
      if (!r.freed) return c;
      freed += r.freed;
      cleared++;
      changed = true;
      return { ...c, arguments: r.value as typeof c.arguments };
    });
    return changed ? { ...m, content } : m;
  });
  return { messages: out, freed, cleared };
}

export function userEntry(m: UserMessage): AgentEntry {
  const raw = textOf(m.content);
  const event = EVENT.exec(raw.trim());
  if (event) return { kind: 'event', id: `u${m.timestamp}`, text: event[1].trim().split('\n')[0], at: m.timestamp };
  if (SUMMARY.test(raw.trim())) return { kind: 'event', id: `u${m.timestamp}`, text: t('较早的对话已整理成摘要，助手按摘要继续'), detail: summaryText(raw.trim()), at: m.timestamp };
  if (HANDOFF.test(raw.trim())) return { kind: 'event', id: `u${m.timestamp}`, text: t('已清理上下文并交接进入下一阶段'), detail: handoffText(raw.trim()), at: m.timestamp };
  const selection = CONTEXT.exec(raw)?.[1]?.split(',').filter(Boolean) ?? [];
  return { kind: 'user', id: `u${m.timestamp}`, text: raw.replace(CONTEXT, ''), ...(selection.length ? { selection } : {}), at: m.timestamp };
}

export function assistantEntry(m: AssistantMessage): AgentEntry | undefined {
  const text = m.content
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('')
    .trim();
  const error = m.stopReason === 'error' ? (m.errorMessage ?? t('模型调用失败')) : m.stopReason === 'aborted' ? t('已停止') : undefined;
  if (!text && !error) return undefined;
  return { kind: 'assistant', id: `a${m.timestamp}`, text, ...(error ? { error } : {}), at: m.timestamp };
}

/** The first thing the user asked, for the history list; events and summaries do not name a conversation. */
export function sessionTitle(messages: AgentMessage[]): string {
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const raw = textOf(m.content).replace(CONTEXT, '').trim();
    if (!raw || EVENT.test(raw) || SUMMARY.test(raw) || HANDOFF.test(raw)) continue;
    const line = raw.replace(/\s+/g, ' ');
    return line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS)}…` : line;
  }
  return t('新对话');
}

export function estimateSessionSize(s: Session): number {
  const messages = s.agent.state.messages;
  const textMessages = messages
    .filter((m) => m.role !== 'system')
    .map((message) => JSON.stringify(message, (key, value) => (key === 'data' ? undefined : value)))
    .join('\n');
  const images = messages.reduce((count, message) => count + (Array.isArray(message.content) ? message.content.filter((part) => part.type === 'image').length : 0), 0);
  const tools = JSON.stringify(s.agent.state.tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })));
  return estimateContextTokens(s.agent.state.systemPrompt) + estimateContextTokens(tools) + estimateContextTokens(textMessages) + images * 4096;
}

/** A user message as the panel shows it, offering to go back to it when the board was saved as it was sent. */
export function userRow(s: Pick<Session, 'checkpoints'>, m: UserMessage): AgentEntry {
  const row = userEntry(m);
  return row.kind === 'user' && s.checkpoints[m.timestamp] ? { ...row, rewind: true } : row;
}

/** A finished tool call as the panel shows it (also used while it still runs: `result` undefined). */
export function resultEntry(
  labels: Map<string, CanvasTool>,
  id: string,
  tool: string,
  result: { isError: boolean; content: (TextContent | ImageContent)[]; details?: unknown } | undefined,
  at: number,
  running = false,
  args?: unknown,
): AgentEntry {
  const def = labels.get(tool);
  const details = (result?.details ?? {}) as ToolDetails;
  const approval = details.approval;
  const base = { kind: 'tool' as const, id, tool, label: def ? t(def.label) : tool, at, ...(details.items?.length ? { items: details.items } : {}) };
  if (!result) return { ...base, status: running ? 'running' : 'error', summary: running ? (def?.describe(args as Record<string, unknown>) ?? '') : t('没有完成') };
  if (result.isError) return { ...base, status: 'error', summary: clip(textOf(result.content), 300) };
  const question = details.question;
  if (question) {
    // While open, the card shows the question: the row does not repeat it.
    const summary = question.state === 'answered' ? t('已回答：{answer}', { answer: question.answer ?? '' }) : question.state === 'skipped' ? t('没有回答') : '';
    return { ...base, status: question.state === 'pending' ? 'waiting' : 'done', summary, question };
  }
  if (approval?.state === 'pending') {
    const { title, detail, frames, since, confirm, reject, body, prompts } = approval;
    return {
      ...base,
      status: 'waiting',
      summary: details.summary ?? '',
      approval: {
        title,
        detail,
        ...(frames ? { frames, since } : {}),
        ...(confirm ? { confirm } : {}),
        ...(reject ? { reject } : {}),
        ...(body ? { body } : {}),
        ...(prompts ? { prompts } : {}),
      },
    };
  }
  return { ...base, status: approval?.state === 'rejected' ? 'error' : 'done', summary: details.summary ?? '' };
}

export function entriesOf(all: AgentMessage[], s: Pick<Session, 'agent' | 'checkpoints'>, labels: Map<string, CanvasTool>): AgentEntry[] {
  const { streamingMessage, pendingToolCalls } = s.agent.state;
  const results = new Map<string, ToolResultMessage>();
  for (const m of all) if (m.role === 'toolResult') results.set(m.toolCallId, m as ToolResultMessage);
  const out: AgentEntry[] = [];
  for (const m of all) {
    if (m.role === 'user') out.push(userRow(s, m));
    if (m.role !== 'assistant') continue;
    const text = assistantEntry(m);
    if (text) out.push(text);
    for (const c of m.content) {
      // The to-do list has its own place in the panel.
      if (c.type === 'toolCall' && !QUIET.has(c.name)) out.push(resultEntry(labels, c.id, c.name, results.get(c.id), m.timestamp, m === streamingMessage || pendingToolCalls.has(c.id), c.arguments));
    }
  }
  return out;
}

/** The panel's view of the conversation: condensed rows first, then the transcript. */
export function sessionEntries(s: Session, labels: Map<string, CanvasTool>): AgentEntry[] {
  const { messages, streamingMessage } = s.agent.state;
  return [...s.archived, ...entriesOf(streamingMessage ? [...messages, streamingMessage] : messages, s, labels)];
}

export function traceUsage(message: AssistantMessage) {
  return {
    tokens: paidTokens(message.usage),
    cost: message.usage?.cost?.total ?? 0,
    inputTokens: message.usage?.input ?? 0,
    outputTokens: message.usage?.output ?? 0,
    cacheReadTokens: message.usage?.cacheRead ?? 0,
    cacheWriteTokens: message.usage?.cacheWrite ?? 0,
  };
}
