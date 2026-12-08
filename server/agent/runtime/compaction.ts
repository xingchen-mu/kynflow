import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import { nanoid } from 'nanoid';
import type { AgentEventData, AgentHarnessProfile, AgentTraceEvent, AgentView } from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { RequestError } from '../../workflows/index.ts';
import type { CanvasDeps } from '../board.ts';
import type { MemoryStore } from '../memory.ts';
import { SUMMARY_PROMPT } from '../prompt.ts';
import type { CanvasTool } from '../tools/types.ts';
import type { AgentTraceStore } from '../trace/store.ts';
import { buildStateNote } from './context-assembly.ts';
import {
  clearOldToolUse,
  drainQueued,
  entriesOf,
  estimateSessionSize,
  lastUsageSize,
  readMemoryUpdates,
  summaryMessage,
  traceUsage,
  transcriptText,
  userEntry,
  userWords,
} from './messages.ts';
import type { ModelRuntime } from './models.ts';
import { RunController, type RunLimits } from './run-controller.ts';
import { CLEAR_WORTH, KEEP_RESULTS, KEEP_TURNS, MEMORY_UPDATES, type Session } from './types.ts';

export interface CompactionDeps {
  deps: CanvasDeps;
  profile?: AgentHarnessProfile;
  modelRuntime: ModelRuntime;
  memory: () => MemoryStore;
  traceStore: AgentTraceStore;
  labels: Map<string, CanvasTool>;
  runLimits: RunLimits;
  bumpMemoryVersion: () => void;
  seriesOf: (projectId: string) => Promise<string | undefined>;
  memoryText: (projectId: string) => Promise<string>;
  promptFor: (s: Pick<Session, 'projectId' | 'commercial' | 'lang'>) => Promise<string>;
  addUsage: (s: Session, m: AssistantMessage) => void;
  recordTrace: (s: Session, event: Omit<AgentTraceEvent, 'id' | 'runId' | 'at'>, runId?: string) => void;
  save: (s: Session) => Promise<void>;
  emit: (e: AgentEventData) => void;
  event: (s: Session, text: string) => void;
  executionOf: (s: Session) => NonNullable<AgentView['execution']>;
  session: (projectId: string) => Promise<Session>;
  startRun: (s: Session, messages: AgentMessage[]) => Promise<void>;
}

/**
 * Long conversations cost more on every request. Measured by the last request's context: past `clearAt`,
 * old tool results and long tool arguments go first (no model call, and they can be read again); past
 * `compactAt`, the early conversation is condensed into a summary. Either one makes the next request
 * rebuild the cache, so each happens rarely and in one go.
 */
export async function manageSessionContext(c: CompactionDeps, s: Session, protectIds?: ReadonlySet<string>) {
  if (!c.modelRuntime.model) return;
  const lastAssistant = s.agent.state.messages.findLast((m) => m.role === 'assistant') as AssistantMessage | undefined;
  const hitError = lastAssistant?.stopReason === 'error';
  if (s.contextStale && !hitError) return;
  const prior = !s.contextStale ? lastUsageSize(s.agent.state.messages) : undefined;
  const size = hitError ? Math.max(prior ?? 0, estimateSessionSize(s)) : prior;
  if (size === undefined) return;
  if (size >= c.modelRuntime.compactAt) {
    const compacted = await compactSession(c, s, KEEP_TURNS);
    if (compacted !== 'done') await clearOldSessionToolUse(c, s, protectIds);
  } else if (size >= c.modelRuntime.clearAt) {
    await clearOldSessionToolUse(c, s, protectIds);
  }
}

/** Clears old tool use when that frees enough to be worth a cache rebuild. */
export async function clearOldSessionToolUse(c: CompactionDeps, s: Session, protectIds?: ReadonlySet<string>) {
  const { messages, freed, cleared } = clearOldToolUse(s.agent.state.messages, KEEP_RESULTS, protectIds);
  if (freed < CLEAR_WORTH) return;
  s.agent.state.messages = messages;
  s.contextStale = true;
  c.emit({ projectId: s.projectId, context: null });
  c.event(s, t('已清掉 {n} 处较早的工具结果，上下文少了 {chars} 字', { n: cleared, chars: freed }));
  await c.save(s);
}

/**
 * Condenses everything before the last `keep` user turns into a summary, with what the user typed carried
 * along word for word; `focus`: what the user asked to keep in particular. The panel keeps the old rows.
 * `short`: too little to condense yet.
 */
export async function compactSession(c: CompactionDeps, s: Session, keep: number, focus?: string): Promise<'done' | 'short' | 'failed'> {
  const messages = s.agent.state.messages;
  const turns = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  const model = c.modelRuntime.summaryModel;
  if (!model || turns.length <= keep) return 'short';
  const modelName = `${model.provider}/${model.id}`;
  const cut = turns[turns.length - keep];
  const early = messages.slice(0, cut);
  const old = early.filter((m) => m.role !== 'system');
  if (old.length < 4) return 'short';
  c.event(s, focus === undefined ? t('对话比较长了，正在把较早的部分整理成摘要…') : t('正在把较早的对话整理成摘要…'));
  // In characters: Chinese runs about a token each, so this fits even a small window.
  const transcript = transcriptText(old, Math.min(120_000, Math.floor((model.contextWindow || Infinity) * 0.6)));
  const memory = await c.memoryText(s.projectId);
  s.controller?.reserve('modelCalls');
  const reply = await c.modelRuntime.models.completeSimple(
    model,
    {
      systemPrompt: SUMMARY_PROMPT,
      messages: [
        {
          role: 'user',
          content: [focus ? `用户希望这次整理特别保留：${focus}` : '', `现有记忆：\n${memory}`, `要整理的对话：\n${transcript}`].filter(Boolean).join('\n\n'),
          timestamp: Date.now(),
        },
      ],
    },
    { signal: s.controller?.signal },
  );
  s.controller?.signal.throwIfAborted();
  const text = reply.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim();
  c.addUsage(s, reply);
  c.recordTrace(s, { type: 'model', tool: 'condense', model: modelName, ...traceUsage(reply), ok: !['aborted', 'error'].includes(reply.stopReason) });
  const summary = text.replace(MEMORY_UPDATES, '').trim();
  if (reply.stopReason === 'error' || !summary) {
    c.event(s, t('整理摘要没成功，先保持原样'));
    return 'failed';
  }
  // Lasting things the conversation settled, which the assistant did not write down while working.
  const updates = readMemoryUpdates(text);
  if (updates.malformed) c.event(s, t('整理摘要里的记忆部分格式不对，这次没有自动写入'));
  const { done, refused } = await c.memory().apply(s.projectId, updates.ops, await c.seriesOf(s.projectId), { kind: 'condense' });
  if (done.length) {
    c.bumpMemoryVersion();
    c.event(s, t('整理时记下了 {n} 处记忆：{list}', { n: done.length, list: done.join(t('；')) }));
  }
  if (refused.length) c.event(s, t('整理时有 {n} 处记忆没有写入：{list}', { n: refused.length, list: refused.join(t('；')) }));
  const state = await buildStateNote(c.deps, s, old, c.profile);
  const condensed: UserMessage = { role: 'user', content: summaryMessage(state ? `${summary}\n\n${state}` : summary, userWords(old)), timestamp: Date.now() };
  // Condensed messages cannot be gone back to: their messages are no longer there.
  s.archived = [...s.archived, ...entriesOf(old, s, c.labels).map((e) => (e.kind === 'user' ? { ...e, rewind: undefined } : e))];
  for (const m of old) if (m.role === 'user') delete s.checkpoints[m.timestamp];
  // The cache starts over from here anyway: the leading system message (the instructions, with the tools)
  // gets the memory as it is now.
  const systems = early.filter((m) => m.role === 'system');
  const prompt = await c.promptFor(s);
  const head = systems[0] === messages[0] ? [{ ...systems[0], content: prompt } as AgentMessage, ...systems.slice(1)] : systems;
  s.agent.state.messages = [...head, condensed, ...messages.slice(cut)];
  s.contextStale = true;
  c.emit({ projectId: s.projectId, entry: userEntry(condensed), context: null });
  await c.save(s);
  return 'done';
}

/**
 * The user asked to condense now: everything before their last message, keeping `focus` in particular.
 * Messages sent meanwhile wait, then start a run.
 */
export async function condenseSession(c: CompactionDeps, projectId: string, focus?: string) {
  const s = await c.session(projectId);
  const status = c.modelRuntime.status;
  if (!status.ready) throw new RequestError(status.reason ?? t('画布助手还没有配置好'));
  if (s.running) throw new RequestError(t('助手正在工作，等它停下来再整理'));
  s.running = true;
  const controller = new RunController(`condense-${nanoid(8)}`, c.runLimits);
  s.controller = controller;
  c.emit({ projectId, running: true });
  let result: 'done' | 'short' | 'failed' = 'failed';
  try {
    result = await compactSession(c, s, 1, focus?.trim().slice(0, 500) ?? '');
  } finally {
    await c.traceStore.flush().catch((error) => console.error('agent: could not flush condense trace', error));
    controller.finish(result !== 'failed');
    const queued = drainQueued(s.agent);
    if (queued.length) {
      s.done = c.startRun(s, queued);
    } else {
      s.running = false;
      c.emit({ projectId, running: false, usage: s.usage, execution: c.executionOf(s) });
    }
  }
  if (result === 'short') throw new RequestError(t('对话还很短，没有可以整理的较早部分'));
  if (result === 'failed') throw new RequestError(t('整理摘要没成功，先保持原样'));
}
