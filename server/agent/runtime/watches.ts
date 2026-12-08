import type { CanvasItem, Project, Task } from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { type CanvasDeps, ResultWriter, readBoard } from '../board.ts';
import type { AgentTraceStore } from '../trace/store.ts';
import type { AgentTaskEvents } from './events.ts';
import { recoverOwnedOutputs } from './recovery.ts';
import type { SessionStore } from './session-store.ts';
import { ACTIVE, type Session, type Watch } from './types.ts';

export interface WatchManagerDeps {
  deps: CanvasDeps;
  store: SessionStore;
  resultWriter: ResultWriter;
  traceStore: AgentTraceStore;
  taskEvents: AgentTaskEvents;
  liveSessions: () => Iterable<Session>;
  openSession: (projectId: string) => Promise<Session>;
  traceGeneration: (s: Session, task: Task) => void;
  save: (s: Session) => Promise<void>;
  syncGraph: (s: Session, emitIfChanged?: boolean) => Promise<Project>;
  wake: (s: Session, text: string, sourceRunId?: string) => void;
}

export class WatchManager {
  private watches: Watch[] = [];

  constructor(private readonly c: WatchManagerDeps) {}

  async init() {
    this.watches = await this.c.store.readWatches();
    // Batches that finished while the server was down.
    setTimeout(() => this.check(), 3000).unref();
  }

  watch(s: Session, what: string, items: CanvasItem[]) {
    const tracked = items.filter((i) => i.taskId).map((i) => ({ id: i.id, ...(i.name ? { name: i.name } : {}), taskId: i.taskId! }));
    if (!tracked.length) return;
    this.watches.push({ projectId: s.projectId, sessionId: s.sessionId, runId: s.runId, what, items: tracked });
    void this.c.store.saveWatches(this.watches);
  }

  unwatch(s: Session, ids: string[]) {
    const known = new Set(ids);
    this.watches = this.watches
      .map((w) => (w.projectId === s.projectId ? { ...w, items: w.items.filter((i) => !known.has(i.id)) } : w))
      .filter((w) => w.items.length);
    void this.c.store.saveWatches(this.watches);
  }

  /** Forgets a board's pending notices; whether there were any. */
  drop(projectId: string): boolean {
    const before = this.watches.length;
    this.watches = this.watches.filter((w) => w.projectId !== projectId);
    if (this.watches.length === before) return false;
    void this.c.store.saveWatches(this.watches);
    return true;
  }

  onTask(task: Task) {
    void this.c.taskEvents.observe(task).catch((error) => console.error('agent: could not record owned task event', error));
    if (ACTIVE.has(task.status)) return;
    for (const s of this.c.liveSessions()) {
      if (s.trace.some((e) => e.taskIds?.includes(task.id))) {
        this.c.traceGeneration(s, task);
        void this.c.save(s).catch((err) => console.error('agent: could not save generation trace', err));
      }
      if (
        s.taskGraph.tasks.length &&
        (task.agentOwner?.projectId === s.projectId ||
          s.trace.some((e) => e.taskIds?.includes(task.id)) ||
          s.taskGraph.tasks.some((item) => ['running', 'reviewing', 'completed'].includes(item.status)))
      ) {
        void this.c.syncGraph(s, true).catch((err) => console.error('agent: could not refresh task graph after task end', err));
      }
    }
    // A wait_for_items call sees the same event and marks its items as seen; let it go first.
    setTimeout(() => this.check(task.id), 500);
  }

  /** Notices for batches that are over (all of them, or those with this task). */
  check(taskId?: string) {
    for (const w of [...this.watches]) {
      if (taskId && !w.items.some((i) => i.taskId === taskId)) continue;
      const tasks = this.c.deps.tasks.list(w.items.map((i) => i.taskId));
      if (tasks.some((x) => ACTIVE.has(x.status))) continue;
      this.watches = this.watches.filter((x) => x !== w);
      void this.c.store.saveWatches(this.watches);
      this.c.openSession(w.projectId).then(
        (s) => this.finished(s, w, tasks),
        (err) => console.error('agent: could not resume a board', err),
      );
    }
  }

  /** A watched batch is over: tell the agent what came out, so it carries on. */
  private finished(s: Session, w: Watch, tasks: Task[]) {
    // A late completion belongs to its original conversation, never the board's newly opened one.
    if (!w.sessionId || w.sessionId !== s.sessionId) return;
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const label = (i: Watch['items'][number]) => `${i.name ? `${i.name} ` : ''}\`${i.id}\``;
    const ok = w.items.filter((i) => byId.get(i.taskId)?.status === 'done');
    const bad = w.items.filter((i) => byId.get(i.taskId)?.status !== 'done');
    const lines = [
      bad.length
        ? t('{what}都结束了：{n} 个完成，{bad} 个失败或取消。', { what: w.what, n: ok.length, bad: bad.length })
        : t('{what}都结束了：{n} 个完成。', { what: w.what, n: ok.length }),
      ...bad.map((i) => {
        const task = byId.get(i.taskId);
        return `- ${label(i)}: ${task ? (task.status === 'cancelled' ? t('已取消') : t(task.error ?? '失败')) : t('任务记录丢失')}`;
      }),
      ok.length ? t('完成的节点：{list}', { list: ok.map(label).join(', ') }) : '',
      t('接着做下一步；需要用户决定的事就停下来问。'),
    ];
    this.c.wake(s, lines.filter(Boolean).join('\n'), w.runId);
  }

  async restoreOwnedTasks(s: Session) {
    const board = await readBoard(this.c.deps, s.projectId);
    const recovery = recoverOwnedOutputs(s.taskGraph, board.items, this.c.deps.tasks.list(), s.projectId, s.sessionId);
    s.taskGraph = recovery.graph;
    if (recovery.upsert.length) {
      const updated = await this.c.deps.projects.patchItems(s.projectId, { upsert: recovery.upsert });
      if (updated) this.c.deps.changed(updated);
    }
    this.c.resultWriter.track(s.projectId, recovery.tracked);
    const index = await this.c.store.readIndex(s.projectId);
    if (index.current.id !== s.sessionId) return;
    const eligible = recovery.tracked.filter((item) => s.taskGraph.tasks.some((task) => task.status === 'reviewing' && !task.invalidated && task.outputs.includes(item.id)));
    for (const item of eligible) {
      const job = this.c.deps.tasks.list(item.taskId ? [item.taskId] : [])[0];
      if (!job || !ACTIVE.has(job.status) || !job.agentOwner || this.watches.some((watch) => watch.sessionId === s.sessionId && watch.items.some((entry) => entry.taskId === job.id))) continue;
      const source = await this.c.traceStore.get(s.projectId, job.agentOwner.runId).catch(() => undefined);
      if (source?.execution === 'aborted') continue;
      this.watches.push({ projectId: s.projectId, sessionId: s.sessionId, runId: job.agentOwner.runId, what: t('恢复的生成任务'), items: [{ id: item.id, taskId: job.id }] });
      await this.c.store.saveWatches(this.watches);
    }
  }
}
