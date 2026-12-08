import type { UserMessage } from '@earendil-works/pi-ai';
import { nanoid } from 'nanoid';
import type {
  AgentContext,
  AgentEventData,
  AgentSessionList,
  AgentTaskGraph,
  AgentView,
  CanvasItem,
} from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { RequestError } from '../../workflows/index.ts';
import { type CanvasDeps, readBoard } from '../board.ts';
import { recoverTaskGraph } from '../task-graph.ts';
import type { AgentTraceStore } from '../trace/store.ts';
import { textOf } from './messages.ts';
import { SessionStore, applySavedSession, hasUserMessage, resetSessionState } from './session-store.ts';
import { ACTIVE, CONTEXT, ID, SESSION_ID, type Session, TITLE_CHARS } from './types.ts';

export interface SessionLifecycleDeps {
  deps: CanvasDeps;
  store: SessionStore;
  traceStore: AgentTraceStore;
  sessions: Map<string, Promise<Session>>;
  getSession: (projectId: string) => Promise<Session>;
  dropWatches: (projectId: string) => boolean;
  stopExecution: (s: Session) => Promise<void>;
  save: (s: Session) => Promise<void>;
  restoreOwnedTasks: (s: Session) => Promise<void>;
  reviewGraph: (s: Session, items: CanvasItem[]) => AgentTaskGraph;
  executionOf: (s: Session) => NonNullable<AgentView['execution']>;
  contextOf: (s: Session) => AgentContext | null;
  emit: (e: AgentEventData) => void;
}

export class SessionLifecycle {
  constructor(private readonly c: SessionLifecycleDeps) {}

  /** The conversations of this board, newest first. */
  async listSessions(projectId: string): Promise<AgentSessionList> {
    if (!ID.test(projectId)) throw new RequestError(t('画布不存在'));
    const index = await this.c.store.readIndex(projectId);
    return {
      current: index.current.id,
      sessions: [...index.items].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => ({ ...s })),
    };
  }

  /** Starts an empty conversation; the current one stays in history and can be opened again. */
  async newSession(projectId: string): Promise<AgentSessionList> {
    const s = await this.c.getSession(projectId);
    if (s.running) throw new RequestError(t('助手还在工作，先停下再开新对话'));
    this.c.dropWatches(projectId);
    await this.c.stopExecution(s);
    await this.c.save(s);
    if (hasUserMessage(s)) await this.c.store.archiveCurrent(projectId, s.sessionId);
    const index = await this.c.store.readIndex(projectId);
    const now = Date.now();
    const id = `s${nanoid(8)}`;
    index.current = { id, title: t('新对话'), createdAt: now };
    await this.c.store.writeIndex(projectId, index);
    await this.c.store.removeCurrent(projectId);
    s.agent.reset();
    resetSessionState(s, id, now);
    this.c.emit({ projectId, reset: true, sessionId: id });
    return this.listSessions(projectId);
  }

  /** Opens a conversation from history and continues it; the current one stays in history too. */
  async openSession(projectId: string, sessionId: string): Promise<AgentSessionList> {
    if (!SESSION_ID.test(sessionId)) throw new RequestError(t('对话不存在'));
    const s = await this.c.getSession(projectId);
    if (sessionId === s.sessionId) return this.listSessions(projectId);
    if (s.running) throw new RequestError(t('助手还在工作，先停下再切换对话'));
    const index = await this.c.store.readIndex(projectId);
    const meta = index.items.find((item) => item.id === sessionId);
    if (!meta) throw new RequestError(t('对话不存在'));
    this.c.dropWatches(projectId);
    await this.c.stopExecution(s);
    await this.c.save(s);
    if (hasUserMessage(s)) await this.c.store.archiveCurrent(projectId, s.sessionId);
    const saved = await this.c.store.readArchive(projectId, sessionId);
    const messages = (saved.messages ?? []).filter((m) => m.role !== 'system');
    s.agent.reset();
    s.agent.state.messages = [...s.agent.state.messages.filter((m) => m.role === 'system'), ...messages];
    resetSessionState(s, sessionId, meta.createdAt);
    applySavedSession(s, saved, meta.title, messages);
    await this.c.restoreOwnedTasks(s);
    index.current = { id: sessionId, title: meta.title, createdAt: meta.createdAt };
    await this.c.store.writeIndex(projectId, index);
    await this.c.save(s);
    await this.c.traceStore.recover(projectId, sessionId);
    this.c.emit({ projectId, reset: true, sessionId });
    return this.listSessions(projectId);
  }

  /** Renames a conversation; a name the user chose stays as it grows. */
  async renameSession(projectId: string, sessionId: string, raw: string): Promise<AgentSessionList> {
    if (!SESSION_ID.test(sessionId)) throw new RequestError(t('对话不存在'));
    const title = raw.trim().replace(/\s+/g, ' ').slice(0, TITLE_CHARS + 10);
    if (!title) throw new RequestError(t('名字不能为空'));
    const index = await this.c.store.readIndex(projectId);
    const item = index.items.find((old) => old.id === sessionId);
    if (!item && index.current.id !== sessionId) throw new RequestError(t('对话不存在'));
    if (item) item.title = title;
    if (index.current.id === sessionId) index.current.title = title;
    await this.c.store.writeIndex(projectId, index);
    const live = await this.c.sessions.get(projectId)?.catch(() => undefined);
    if (live?.sessionId === sessionId) live.title = title;
    return this.listSessions(projectId);
  }

  /** Deletes a conversation; deleting the open one starts a new empty one. */
  async deleteSession(projectId: string, sessionId: string): Promise<AgentSessionList> {
    if (!SESSION_ID.test(sessionId)) throw new RequestError(t('对话不存在'));
    const live = await this.c.sessions.get(projectId)?.catch(() => undefined);
    if (live?.sessionId === sessionId && live.running) throw new RequestError(t('助手还在工作，先停下再删除对话'));
    const index = await this.c.store.readIndex(projectId);
    if (index.current.id === sessionId) {
      if (live?.sessionId === sessionId) {
        await this.clear(projectId);
        return this.listSessions(projectId);
      }
      index.current = { id: `s${nanoid(8)}`, title: t('新对话'), createdAt: Date.now() };
      index.items = index.items.filter((old) => old.id !== sessionId);
      await this.c.store.writeIndex(projectId, index);
      await this.c.store.removeCurrent(projectId);
      await this.c.store.removeArchive(projectId, sessionId);
      return this.listSessions(projectId);
    }
    const item = index.items.find((old) => old.id === sessionId);
    if (!item) throw new RequestError(t('对话不存在'));
    index.items = index.items.filter((old) => old.id !== sessionId);
    await this.c.store.writeIndex(projectId, index);
    await this.c.store.removeArchive(projectId, sessionId);
    return this.listSessions(projectId);
  }

  async clear(projectId: string) {
    const s = await this.c.getSession(projectId);
    this.c.dropWatches(projectId);
    await this.c.stopExecution(s);
    // After the run's own save, which would otherwise write the old conversation back.
    await s.done;
    s.agent.reset();
    const index = await this.c.store.readIndex(projectId);
    await this.c.store.removeCurrent(projectId);
    await this.c.store.removeArchive(projectId, s.sessionId);
    const now = Date.now();
    const id = `s${nanoid(8)}`;
    index.current = { id, title: t('新对话'), createdAt: now };
    index.items = index.items.filter((item) => item.id !== s.sessionId);
    await this.c.store.writeIndex(projectId, index);
    resetSessionState(s, id, now);
    this.c.emit({ projectId, reset: true, sessionId: id });
  }

  /**
   * Back to just before one of the user's messages: the board as it was then (the board as it is now is
   * saved first, so this can be undone from 项目快照), the conversation up to that message, and the work
   * started since cancelled. Returns the message's text, to edit and send again.
   */
  async rewind(projectId: string, id: string): Promise<{ text: string }> {
    const s = await this.c.getSession(projectId);
    if (s.running) throw new RequestError(t('助手正在工作，先停下来再回退'));
    const at = Number(id.replace(/^u/, ''));
    const messages = s.agent.state.messages;
    const index = messages.findIndex((m) => m.role === 'user' && m.timestamp === at);
    const point = s.checkpoints[at];
    if (index < 0 || !point) throw new RequestError(t('回不到这条消息了：它已经整理进摘要，或者发的时候没有存下画布'));
    const before = await readBoard(this.c.deps, projectId);
    await this.c.deps.projects.createSnapshot(projectId, t('回退对话之前'), { auto: true });
    const restored = await this.c.deps.projects.restoreSnapshot(projectId, point.snapshot);
    if (!restored) throw new RequestError(t('回不到这条消息了：那时的画布没有找到'));
    this.c.deps.changed(restored);
    // Work started after the message would land on a board that no longer has its placeholders.
    const kept = new Set(restored.items.map((i) => i.id));
    for (const item of before.items) {
      if (kept.has(item.id) || !item.taskId) continue;
      const [task] = this.c.deps.tasks.list([item.taskId]);
      if (task && ACTIVE.has(task.status)) await this.c.deps.tasks.cancel(item.taskId).catch(() => {});
    }
    this.c.dropWatches(projectId);
    const text = textOf((messages[index] as UserMessage).content).replace(CONTEXT, '').trim();
    s.agent.state.messages = messages.slice(0, index);
    for (const key of Object.keys(s.checkpoints)) if (Number(key) >= at) delete s.checkpoints[key];
    s.todos = point.todos;
    s.taskGraph = recoverTaskGraph(point.taskGraph);
    s.activeSkills = point.activeSkills ?? [];
    s.activeSkillsScope = point.activeSkillsScope;
    await this.c.save(s);
    const taskGraph = this.c.reviewGraph(s, restored.items);
    s.lastTaskGraphJson = JSON.stringify(taskGraph);
    this.c.emit({ projectId, todos: s.todos, taskGraph, execution: this.c.executionOf(s), context: this.c.contextOf(s) });
    return { text };
  }
}
