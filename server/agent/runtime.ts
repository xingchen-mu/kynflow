import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { Agent, type AgentEvent, type AgentMessage } from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  type ImageContent,
  type TextContent,
  type UserMessage,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
} from '@earendil-works/pi-ai';
import {
  type AgentCommand,
  type AgentContext,
  type AgentEntry,
  type AgentEventData,
  type AgentExperience,
  type AgentMemories,
  type AgentMemory,
  type AgentSessionList,
  type AgentSkillDetail,
  type AgentStatus,
  type AgentTaskGraph,
  type AgentTraceEvent,
  type AgentView,
  type CanvasItem,
  type DreamResult,
  type MemoryPromotion,
  type MemoryScope,
  type Task,
  memorySimilarity,
} from '../../shared/types.ts';
import { config } from '../config.ts';
import { serverLang, t } from '../i18n.ts';
import { type SettingsStore } from '../settings.ts';
import { RequestError } from '../workflows/index.ts';
import { type CanvasDeps, ResultWriter, readBoard } from './board.ts';
import { DreamRunner } from './dreaming.ts';
import { createEmbedder } from './embeddings.ts';
import { ExperienceStore } from './experience.ts';
import { harnessTools } from './harness-tools.ts';
import { MemoryStore, memoryBlock, memoryPromotions } from './memory.ts';
import { commercialRules, languageRule } from './prompt.ts';
import { SkillEngine, defaultSkillsRoot } from './skills.ts';
import { emptyTaskGraph, reconcileTaskGraph } from './task-graph.ts';
import { toolFailure, type ToolFailure } from './tool-errors.ts';
import { type CanvasTool, canvasTools } from './tools.ts';
import { AgentTraceRecorder } from './trace/recorder.ts';
import { traceError, traceValue } from './trace/redact.ts';
import { AgentTraceStore } from './trace/store.ts';
import { validationSignature } from './verification.ts';
import { type CompactionDeps, condenseSession, handoffSession, manageSessionContext } from './runtime/compaction.ts';
import { appendHarnessContext, buildBoardContext, buildHarnessContext, buildSystemPrompt } from './runtime/context-assembly.ts';
import { AgentTaskEvents } from './runtime/events.ts';
import {
  assistantEntry,
  drainQueued,
  lastUsageSize,
  latestImagesOnly,
  paidTokens,
  recount,
  resultEntry,
  sessionEntries,
  textOf,
  traceUsage,
  userEntry,
  userRow,
} from './runtime/messages.ts';
import { ModelRuntime } from './runtime/models.ts';
import { RunController, productionRunLimits, type RunLimits } from './runtime/run-controller.ts';
import { SessionLifecycle } from './runtime/sessions.ts';
import { SessionStore, applySavedSession } from './runtime/session-store.ts';
import { AgentSubmissions } from './runtime/submissions.ts';
import { ToolRunner } from './runtime/tool-runner.ts';
import {
  type AgentHubOptions,
  CONTEXT,
  EVENT,
  ID,
  MAX_AUTO_RUNS,
  MAX_MESSAGE,
  QUIET,
  type Session,
  type ToolDetails,
} from './runtime/types.ts';
import { WatchManager } from './runtime/watches.ts';

export type { AgentHubOptions } from './runtime/types.ts';
export type { CritiqueRequest } from './tools/types.ts';
export {
  checkCommands,
  clearOldToolUse,
  compactError,
  compactThreshold,
  drainQueued,
  lastUsageSize,
  memoryUpdates,
  readMemoryUpdates,
} from './runtime/messages.ts';

const PLAN_MODE_EXTRA_TOOLS = new Set([
  'update_task_graph',
  'remember',
  'remember_entity',
  'present_plan',
  'ask_user',
  'update_todos',
]);

/** Whether a tool schema should be exposed to the model while plan mode is active. */
export function isPlanModeTool(tool: Pick<CanvasTool, 'name' | 'readOnly'>): boolean {
  return Boolean(tool.readOnly) || PLAN_MODE_EXTRA_TOOLS.has(tool.name);
}

/** Lets the canvas agent run on any pi-ai model; one conversation per board. */
export class AgentHub {
  private readonly dir = join(config.dataDir, 'agent');
  private readonly store = new SessionStore(this.dir);
  private readonly modelRuntime: ModelRuntime;
  private memory = new MemoryStore(this.dir);
  private memoryVersion = 0;
  private readonly traceStore = new AgentTraceStore(join(this.dir, 'traces'));
  private readonly traceRecorder = new AgentTraceRecorder(this.traceStore);
  private readonly taskEvents = new AgentTaskEvents(this.traceRecorder);
  private readonly skills = new SkillEngine(defaultSkillsRoot(this.dir));
  private readonly experience = new ExperienceStore(this.dir);
  private readonly sessions = new Map<string, Promise<Session>>();
  /** Sessions once open. */
  private readonly live = new Map<string, Session>();
  private readonly watches: WatchManager;
  private readonly toolRunner: ToolRunner;
  private readonly sessionLifecycle: SessionLifecycle;
  private readonly tools: CanvasTool[];
  private readonly labels: Map<string, CanvasTool>;
  private readonly opts: AgentHubOptions;
  private readonly submissions = new AgentSubmissions();
  private readonly runLimits: RunLimits;
  private readonly sessionGenerationLimit: number;
  private readonly autoDream: boolean;
  private readonly dreamer: DreamRunner;

  /** Whether the assistant can run, with the reason in the server's current language. */
  get status(): AgentStatus {
    return this.modelRuntime.status;
  }

  private get model() {
    return this.modelRuntime.model;
  }

  private get thinking() {
    return this.modelRuntime.thinking;
  }

  private get compactAt() {
    return this.modelRuntime.compactAt;
  }

  constructor(
    private readonly deps: CanvasDeps,
    private readonly emit: (e: AgentEventData) => void,
    /** For tests: another model collection and "provider/model", and when to clear old tool use and condense. */
    opts: AgentHubOptions = {},
    private readonly settings?: SettingsStore,
  ) {
    this.opts = opts;
    this.runLimits = { ...productionRunLimits(), ...opts.budget };
    this.sessionGenerationLimit = opts.sessionGenerationLimit ?? Number(process.env.AGENT_SESSION_MAX_GENERATIONS ?? 128);
    if (!Number.isSafeInteger(this.sessionGenerationLimit) || this.sessionGenerationLimit < 0) throw new Error('Invalid AGENT_SESSION_MAX_GENERATIONS');
    const embedder = createEmbedder(settings?.agentConfig().embedding);
    this.memory = new MemoryStore(this.dir, embedder);
    this.skills.setEmbedder(embedder);
    this.experience.setEmbedder(embedder);
    const guarded = { ...deps, tasks: this.submissions.guard(deps.tasks) };
    const resultWriter = new ResultWriter(guarded);
    const baseTools = canvasTools(guarded, resultWriter);
    this.tools = opts.profile !== 'baseline'
      ? [...baseTools.filter((tool) => tool.name !== 'read_guide'), ...harnessTools(guarded, this.skills, this.experience, opts.enhancement)]
      : baseTools;
    this.labels = new Map(this.tools.map((t) => [t.name, t]));
    this.modelRuntime = new ModelRuntime(opts, settings);
    this.autoDream = opts.autoDream ?? !opts.models;
    this.dreamer = new DreamRunner({
      dir: this.dir,
      canvasDeps: deps,
      modelRuntime: this.modelRuntime,
      memory: this.memory,
      experience: this.experience,
      traceStore: this.traceStore,
      seriesOf: (projectId) => this.seriesOf(projectId),
      onMemoryChanged: (projectId) => this.noteMemoryChange(projectId),
    });
    this.watches = new WatchManager({
      deps,
      store: this.store,
      resultWriter,
      traceStore: this.traceStore,
      taskEvents: this.taskEvents,
      liveSessions: () => this.live.values(),
      openSession: (projectId) => this.session(projectId),
      traceGeneration: (s, task) => this.traceGeneration(s, task),
      save: (s) => this.save(s),
      syncGraph: (s, emitIfChanged) => this.syncGraph(s, emitIfChanged),
      wake: (s, text, sourceRunId) => this.wake(s, text, sourceRunId),
    });
    this.toolRunner = new ToolRunner({
      deps,
      profile: opts.profile,
      enhancement: opts.enhancement,
      modelRuntime: this.modelRuntime,
      memory: () => this.memory,
      skills: this.skills,
      experience: this.experience,
      labels: this.labels,
      submissions: this.submissions,
      runLimits: this.runLimits,
      sessionGenerationLimit: this.sessionGenerationLimit,
      bumpMemoryVersion: () => {
        this.memoryVersion++;
      },
      availableToolNames: () => this.availableToolNames(),
      seriesOf: (projectId) => this.seriesOf(projectId),
      openSession: (projectId) => this.session(projectId),
      watch: (s, what, items) => this.watches.watch(s, what, items),
      unwatch: (s, ids) => this.watches.unwatch(s, ids),
      syncGraph: (s, emitIfChanged) => this.syncGraph(s, emitIfChanged),
      emitTaskGraph: (s, items, onlyIfChanged) => this.emitTaskGraph(s, items, onlyIfChanged),
      executionOf: (s) => this.executionOf(s),
      checkRunBudget: (s) => this.checkRunBudget(s),
      addUsage: (s, message) => this.addUsage(s, message),
      recordTrace: (s, event, runId) => this.recordTrace(s, event, runId),
      traceGeneration: (s, task) => this.traceGeneration(s, task),
      emit: this.emit,
      save: (s) => this.save(s),
      wake: (s, text, sourceRunId) => this.wake(s, text, sourceRunId),
      sendAnswer: (projectId, text) => this.send(projectId, { text }),
    });
    this.sessionLifecycle = new SessionLifecycle({
      deps,
      store: this.store,
      traceStore: this.traceStore,
      sessions: this.sessions,
      getSession: (projectId) => this.session(projectId),
      dropWatches: (projectId) => this.watches.drop(projectId),
      stopExecution: (s) => this.stopExecution(s),
      save: (s) => this.save(s),
      restoreOwnedTasks: (s) => this.watches.restoreOwnedTasks(s),
      reviewGraph: (s, items) => this.reviewGraph(s, items),
      executionOf: (s) => this.executionOf(s),
      contextOf: (s) => this.contextOf(s),
      emit: this.emit,
    });
    deps.tasks.on('task', (t: Task) => this.watches.onTask(t));
  }

  async init() {
    await this.store.initDir();
    await this.watches.init();
    await this.modelRuntime.refreshAuth();
  }

  /** Approval mode and thinking level changed in the panel: the next turn uses them. */
  refreshRuntime() {
    this.modelRuntime.refreshRuntime(this.live.values());
  }

  /** The model settings changed: running conversations stop, and every conversation reopens with the new model. */
  async reconfigure() {
    for (const s of this.live.values()) {
      await this.stopExecution(s);
    }
    this.sessions.clear();
    this.live.clear();
    this.modelRuntime.configure();
    const embedder = createEmbedder(this.settings?.agentConfig().embedding);
    this.memory = new MemoryStore(this.dir, embedder);
    this.skills.setEmbedder(embedder);
    this.experience.setEmbedder(embedder);
    this.memoryVersion++;
    this.modelRuntime.setModelState();
    await this.modelRuntime.refreshAuth();
  }

  private executionOf(s: Session): NonNullable<AgentView['execution']> {
    return {
      runId: s.runId,
      state: s.controller?.state,
      sessionGenerationAttempts: s.generationReservations,
      sessionGenerationLimit: this.sessionGenerationLimit,
      ...(s.controller ? { runUsage: { ...s.controller.usage } } : {}),
    };
  }

  async view(projectId: string): Promise<AgentView> {
    const s = await this.session(projectId);
    return {
      entries: sessionEntries(s, this.labels),
      running: s.running,
      usage: s.usage,
      todos: s.todos,
      taskGraph: this.reviewGraph(s, (await readBoard(this.deps, projectId)).items),
      plan: s.plan,
      context: this.contextOf(s),
      sessionId: s.sessionId,
      execution: this.executionOf(s),
    };
  }

  async taskGraph(projectId: string): Promise<AgentTaskGraph> {
    const s = await this.session(projectId);
    return this.reviewGraph(s, (await readBoard(this.deps, projectId)).items);
  }

  private reviewGraph(s: Session, items: CanvasItem[]): AgentTaskGraph {
    const graph = structuredClone(s.taskGraph);
    const known = new Map(items.map((item) => [item.id, item]));
    for (const task of graph.tasks) task.reviewSignatures = Object.fromEntries(task.acceptanceCriteria.filter((criterion) => criterion.validator?.kind === 'user').map((criterion) => [criterion.id, validationSignature(task, criterion, known)]));
    return graph;
  }

  private emitTaskGraph(s: Session, items: CanvasItem[], onlyIfChanged = false): AgentTaskGraph {
    const graph = this.reviewGraph(s, items);
    const key = JSON.stringify(graph);
    if (onlyIfChanged && key === s.lastTaskGraphJson) return graph;
    s.lastTaskGraphJson = key;
    this.emit({ projectId: s.projectId, taskGraph: graph, execution: this.executionOf(s) });
    return graph;
  }

  async trace(projectId: string) {
    const s = await this.session(projectId);
    return { version: 1, projectId, sessionId: s.sessionId, model: this.modelRuntime.modelName, truncated: s.traceDropped > 0, dropped: s.traceDropped, events: structuredClone(s.trace) };
  }

  private async traceProject(projectId: string) {
    if (!ID.test(projectId) || !(await this.deps.projects.get(projectId))) throw new RequestError(t('画布不存在'));
  }

  async runTraces(projectId: string, sessionId?: string) {
    await this.traceProject(projectId);
    return this.traceStore.list(projectId, sessionId);
  }

  async runTrace(projectId: string, runId: string) {
    await this.traceProject(projectId);
    if (!/^[\w-]{4,64}$/.test(runId)) throw new RequestError(t('请求格式错误'));
    return this.traceStore.get(projectId, runId);
  }

  async traceFeedback(projectId: string, runId: string, feedback: unknown) {
    await this.traceProject(projectId);
    try {
      const trace = await this.traceStore.feedback(projectId, runId, feedback);
      await this.experience.confirmRun(projectId, runId, trace.outcome.userFeedback!);
      if (this.autoDream && this.opts.profile !== 'baseline') this.dreamer.schedule(projectId);
      return trace;
    } catch {
      throw new RequestError(t('请求格式错误'));
    }
  }

  async listSkills() {
    return this.skills.list();
  }

  async getSkill(id: string): Promise<AgentSkillDetail | undefined> {
    return this.skills.get(id);
  }

  async saveSkill(id: string, input: unknown): Promise<AgentSkillDetail> {
    return this.skills.save(id, input, new Set(this.tools.map((tool) => tool.name)));
  }

  async deleteSkill(id: string): Promise<boolean> {
    const removed = await this.skills.remove(id);
    if (!removed) return false;
    for (const s of this.live.values()) {
      if (!s.activeSkills.includes(id)) continue;
      s.activeSkills = s.activeSkills.filter((activeId) => activeId !== id);
      await this.save(s).catch(() => {});
    }
    return true;
  }

  async experiences(projectId: string): Promise<AgentExperience[]> {
    if (!ID.test(projectId) || !(await this.deps.projects.get(projectId))) throw new RequestError(t('画布不存在'));
    return (await this.experience.list()).filter((e) => e.projectId === projectId);
  }

  async confirmExperience(projectId: string, id: string, outcome: AgentExperience['outcome']) {
    if (!(await this.experiences(projectId)).some((e) => e.id === id)) throw new RequestError(t('经验不存在'));
    return this.experience.confirm(projectId, id, outcome);
  }

  /** Local human endpoint only. Feedback cannot be supplied by an agent tool. */
  async taskFeedback(projectId: string, taskId: string, input: unknown) {
    const s = await this.session(projectId);
    const body = input as { sessionId?: unknown; revision?: unknown; criterionId?: unknown; verdict?: unknown; note?: unknown; signature?: unknown };
    if (!body || body.sessionId !== s.sessionId || body.revision !== s.taskGraph.revision || !['pass', 'fail'].includes(String(body.verdict)) || typeof body.note !== 'string' || !body.note.trim() || body.note.length > 1000) throw new RequestError(t('请求格式错误'));
    const task = s.taskGraph.tasks.find((task) => task.id === taskId && ['reviewing', 'completed'].includes(task.status));
    const criterion = task?.acceptanceCriteria.find((criterion) => criterion.id === body.criterionId && criterion.validator?.kind === 'user');
    if (!task || !criterion) throw new RequestError(t('请求格式错误'));
    const board = await readBoard(this.deps, projectId);
    if (body.signature !== validationSignature(task, criterion, new Map(board.items.map((item) => [item.id, item])))) throw new RequestError(t('验收对象已改变，请刷新后重新检查'));
    task.userValidation = [...(task.userValidation ?? []).filter((result) => result.criterionId !== criterion.id), { criterionId: criterion.id, validator: 'user', version: 'harness-v1', signature: validationSignature(task, criterion, new Map(board.items.map((item) => [item.id, item]))), verdict: body.verdict as 'pass' | 'fail', evidence: [body.note], at: Date.now() }];
    s.taskGraph.revision++;
    s.taskGraph = reconcileTaskGraph(s.taskGraph, board.items);
    await this.save(s);
    return this.emitTaskGraph(s, board.items);
  }

  /** How full the context was at the last request, against the size at which it is condensed. */
  private contextOf(s: Session): AgentContext | null {
    if (s.contextStale) return null;
    const used = lastUsageSize(s.agent.state.messages);
    return used !== undefined ? { used, limit: this.compactAt } : null;
  }

  /** Starts a run, or steers the one in progress. Returns once the message is accepted. */
  async send(projectId: string, input: { text?: string; selection?: string[]; view?: { x: number; y: number }; skills?: string[] }) {
    if (!this.status.ready) throw new RequestError(this.status.reason ?? t('画布助手还没有配置好'));
    const text = input.text?.trim();
    if (!text) throw new RequestError(t('请输入内容'));
    const picked = input.skills !== undefined ? [...new Set(input.skills.map((id) => id.trim()).filter(Boolean))] : undefined;
    if (picked) {
      if (picked.length > 3) throw new RequestError(t('每次最多挂载 {n} 个技能', { n: 3 }));
      if (picked.length && this.opts.profile !== 'baseline') {
        try {
          await this.skills.compose(picked, this.availableToolNames());
        } catch (err) {
          throw new RequestError((err as Error).message);
        }
      }
    }
    const s = await this.session(projectId);
    s.autoRuns = 0;
    s.selection = input.selection ?? [];
    s.intent = text.slice(0, MAX_MESSAGE);
    const { view } = input;
    if (view && Number.isFinite(view.x) && Number.isFinite(view.y)) s.view = { x: view.x, y: view.y };
    this.toolRunner.skipQuestions(s);
    const content = (await buildBoardContext(this.deps, s, input.selection ?? [], (id) => this.memoryText(id))) + text.slice(0, MAX_MESSAGE);
    // What "go back to here" returns the board to: as it is while the user sends this.
    const point = await this.deps.projects.createSnapshot(projectId, 'checkpoint', { checkpoint: true }).catch(() => undefined);
    const message: UserMessage = { role: 'user', content, timestamp: Date.now() };
    if (point) s.checkpoints[message.timestamp] = { snapshot: point.id, todos: s.todos, taskGraph: structuredClone(s.taskGraph), activeSkills: [...s.activeSkills], activeSkillsScope: s.activeSkillsScope };
    if (picked?.length && this.opts.profile !== 'baseline') {
      const scope = s.taskGraph.tasks.find((task) => ['running', 'reviewing', 'ready'].includes(task.status))?.id;
      s.activeSkills = picked;
      s.activeSkillsScope = scope;
    }
    this.emit({ projectId, entry: userRow(s, message) });
    if (s.running) {
      s.agent.steer(message);
      s.interrupt.abort();
      s.interrupt = new AbortController();
      return;
    }
    this.syncPolicy(s);
    s.running = true;
    this.emit({ projectId, running: true });
    s.done = this.run(s, [message]);
  }

  /** Tells the model when the commercial-only switch or the interface language changed since it was last told (only between runs). */
  private syncPolicy(s: Session) {
    if (s.running) return;
    const on = Boolean(this.deps.commercialOnly?.());
    if (on !== s.commercial) {
      s.commercial = on;
      s.agent.state.messages = [...s.agent.state.messages, { role: 'system', content: commercialRules(on), timestamp: Date.now() }];
    }
    const lang = serverLang();
    if (lang !== s.lang) {
      s.lang = lang;
      s.agent.state.messages = [...s.agent.state.messages, { role: 'system', content: languageRule(lang), timestamp: Date.now() }];
    }
  }

  async abort(projectId: string) {
    const s = await this.sessions.get(projectId);
    if (!s) return;
    if (this.watches.drop(projectId)) this.event(s, t('已停止：已提交的任务会继续跑，跑完后助手不会再自动接着做'));
    await this.stopExecution(s);
    this.watches.drop(projectId);
  }

  private async stopExecution(s: Session) {
    s.controller?.stop();
    const approvals = [...s.approvalControllers];
    for (const controller of approvals) controller.stop();
    s.interrupt.abort();
    s.agent.clearAllQueues();
    s.agent.abort();
    await Promise.allSettled([s.done, s.controller?.done, ...approvals.map((controller) => controller.done)]);
    this.watches.drop(s.projectId);
  }

  /** The user's answer to work a tool held for approval; `prompts`: the card's prompts as the user left them. */
  async approve(projectId: string, id: string, ok: boolean, prompts?: string[]) {
    return this.toolRunner.approve(projectId, id, ok, prompts);
  }

  /** The user picked (or wrote) an answer to a question card: it goes to the assistant as their message. */
  async answer(projectId: string, id: string, answer: string) {
    return this.toolRunner.answer(projectId, id, answer);
  }

  /** Switches plan mode; the model hears of it with the user's next message. */
  async setPlan(projectId: string, on: boolean) {
    const s = await this.session(projectId);
    if (s.plan === on) return;
    s.plan = on;
    s.planOff = !on;
    this.emit({ projectId, plan: on });
    await this.save(s);
  }

  async rewind(projectId: string, id: string): Promise<{ text: string }> {
    return this.sessionLifecycle.rewind(projectId, id);
  }

  private availableToolNames(): string[] {
    return this.tools.filter((tool) => this.modelRuntime.toolAllowed(tool)).map((tool) => tool.name);
  }

  private async promptFor(s: Pick<Session, 'projectId' | 'commercial' | 'lang'>): Promise<string> {
    return buildSystemPrompt({
      vision: this.modelRuntime.vision,
      commercial: s.commercial,
      lang: s.lang,
      profile: this.opts.profile,
      canCritique: this.modelRuntime.canCritique,
      skills: this.skills,
      availableTools: this.availableToolNames(),
      memoryText: await this.memoryText(s.projectId),
      evaluationInstructions: this.opts.evaluationInstructions,
    });
  }

  /** The series this board is in, when any. */
  private async seriesOf(projectId: string): Promise<string | undefined> {
    return (await this.deps.projects.get(projectId))?.seriesId;
  }

  /** Memory as the model reads it; the series section appears only for a board that belongs to one. */
  private async memoryText(projectId: string): Promise<string> {
    const memory = await this.memories(projectId);
    return memoryBlock(memory.board, (await this.seriesOf(projectId)) ? memory.series : undefined, memory.user);
  }

  async memories(projectId: string): Promise<AgentMemories> {
    const seriesId = await this.seriesOf(projectId);
    const [board, series, user] = await Promise.all([
      this.memory.read('board', projectId),
      seriesId ? this.memory.read('series', seriesId) : Promise.resolve({ auto: true, entries: [], entities: [] }),
      this.memory.read('user', projectId),
    ]);
    return { board, series, user };
  }

  /**
   * Board settings that recur on several boards of this series and the series does not have yet: promoting
   * one to series memory makes it true for every board, instead of each keeping its own copy.
   */
  async promotionCandidates(projectId: string): Promise<MemoryPromotion[]> {
    const project = await this.deps.projects.get(projectId);
    const seriesId = project?.seriesId;
    if (!seriesId) return [];
    const [summaries, series] = await Promise.all([this.deps.projects.list(), this.memory.read('series', seriesId)]);
    const members = summaries.filter((p) => p.seriesId === seriesId);
    const boards = members.length >= 2
      ? await Promise.all(
          members.map(async (p) => ({ id: p.id, name: p.name, memory: await this.memory.read('board', p.id) })),
        )
      : [];
    const ruleBased = members.length >= 2 ? memoryPromotions(series, boards).map((p) => ({ ...p, source: 'rule' as const })) : [];
    const dreamBased = await this.dreamer.semanticPromotions(seriesId, series);
    const merged: MemoryPromotion[] = [...ruleBased];
    for (const candidate of dreamBased) {
      if (merged.some((existing) => memorySimilarity(existing.text, candidate.text) >= 0.75)) continue;
      merged.push(candidate);
    }
    return merged.slice(0, 20);
  }

  /** Manual or API-triggered offline memory dreaming pass (`source.kind = 'review'`). */
  async dream(projectId: string): Promise<DreamResult> {
    if (!ID.test(projectId) || !(await this.deps.projects.get(projectId))) throw new RequestError(t('画布不存在'));
    if (!this.status.ready) throw new RequestError(this.status.reason ?? t('画布助手还没有配置好'));
    return this.dreamer.run(projectId, { force: true });
  }

  /** The board moved to another series (or its shared memory changed): the next message carries the fresh block. */
  noteMemoryChange(projectId: string) {
    this.memoryVersion++;
    for (const s of this.live.values()) {
      if (s.projectId === projectId) {
        s.memoryNotice = true;
        s.harnessMemoryCache = undefined;
      }
    }
  }

  /** Refreshes live task graph state and review signatures after external board edits. */
  noteBoardChange(projectId: string) {
    const s = this.live.get(projectId);
    if (!s || !s.taskGraph.tasks.length) return;
    void this.syncGraph(s, true).catch((err) => console.error('agent: could not sync task graph after board change', err));
  }

  /** The user's edit in the memory page; the assistant reads it with their next message. */
  async saveMemory(projectId: string, scope: MemoryScope, memory: unknown): Promise<AgentMemory> {
    if (!ID.test(projectId)) throw new RequestError(t('画布不存在'));
    const seriesId = scope === 'series' ? await this.seriesOf(projectId) : undefined;
    if (scope === 'series' && !seriesId) throw new RequestError(t('这块画布不属于任何系列'));
    const saved = await this.memory.replace(scope, seriesId ?? projectId, memory);
    this.memoryVersion++;
    for (const s of this.live.values()) {
      if (scope === 'user' || (scope === 'board' && s.projectId === projectId)) s.memoryNotice = true;
      else if (scope === 'series' && (await this.seriesOf(s.projectId)) === seriesId) s.memoryNotice = true;
    }
    return saved;
  }

  /** The user's saved /commands. */
  async commands(): Promise<AgentCommand[]> {
    return this.store.readCommands();
  }

  async saveCommands(list: unknown): Promise<AgentCommand[]> {
    return this.store.saveCommands(list);
  }

  listSessions(projectId: string): Promise<AgentSessionList> {
    return this.sessionLifecycle.listSessions(projectId);
  }

  newSession(projectId: string): Promise<AgentSessionList> {
    return this.sessionLifecycle.newSession(projectId);
  }

  openSession(projectId: string, sessionId: string): Promise<AgentSessionList> {
    return this.sessionLifecycle.openSession(projectId, sessionId);
  }

  renameSession(projectId: string, sessionId: string, raw: string): Promise<AgentSessionList> {
    return this.sessionLifecycle.renameSession(projectId, sessionId, raw);
  }

  deleteSession(projectId: string, sessionId: string): Promise<AgentSessionList> {
    return this.sessionLifecycle.deleteSession(projectId, sessionId);
  }

  clear(projectId: string) {
    return this.sessionLifecycle.clear(projectId);
  }

  /** A board branched from another starts with the same memory. */
  async copyBoardMemory(fromProjectId: string, toProjectId: string): Promise<void> {
    if (!ID.test(fromProjectId) || !ID.test(toProjectId)) return;
    await this.memory.copy(fromProjectId, toProjectId);
  }

  /** The board was deleted. */
  async forget(projectId: string) {
    if (!ID.test(projectId)) return;
    const s = await this.sessions.get(projectId)?.catch(() => undefined);
    if (s) await this.stopExecution(s);
    this.sessions.delete(projectId);
    this.live.delete(projectId);
    this.watches.drop(projectId);
    await this.store.removeProjectFiles(projectId);
    await this.memory.forget(projectId);
  }

  private session(projectId: string): Promise<Session> {
    let s = this.sessions.get(projectId);
    if (!s) {
      s = this.open(projectId);
      this.sessions.set(projectId, s);
      s.catch(() => this.sessions.delete(projectId));
    }
    return s;
  }

  private async open(projectId: string): Promise<Session> {
    if (!ID.test(projectId) || !(await this.deps.projects.get(projectId))) throw new RequestError(t('画布不存在'));
    if (!this.model) throw new RequestError(this.status.reason ?? t('画布助手还没有配置好'));
    const index = await this.store.readIndex(projectId);
    const sessionId = index.current.id;
    const createdAt = index.current.createdAt;
    const saved = await this.store.readCurrent(projectId);
    const messages = saved.messages ?? [];
    const s = {
      projectId,
      sessionId,
      createdAt,
      title: '',
      running: false,
      interrupt: new AbortController(),
      autoRuns: 0,
      calls: [],
      commercial: Boolean(this.deps.commercialOnly?.()),
      lang: serverLang(),
      archived: [],
      usage: { tokens: 0, cost: 0 },
      todos: [],
      taskGraph: emptyTaskGraph(),
      activeSkills: [],
      trace: [],
      traceDropped: 0,
      generationClaims: new Set<string>(),
      approvalControllers: new Set<RunController>(),
      toolFailures: new Map<string, ToolFailure>(),
      generationReservations: 0,
      plan: false,
      checkpoints: {},
    } as unknown as Session;
    applySavedSession(s, saved, index.current.title, messages);
    if (saved.usage && (saved.version ?? 0) < 3) s.usage = recount(saved.usage, messages);
    await this.watches.restoreOwnedTasks(s);
    s.agent = new Agent({
      initialState: {
        systemPrompt: await this.promptFor(s),
        model: this.model,
        thinkingLevel: this.thinking,
        tools: this.tools.filter((def) => this.modelRuntime.toolAllowed(def)).map((def) => this.toolRunner.wrapTool(def, s)),
        messages,
      },
      streamFn: (model, context, options) => {
        this.checkRunBudget(s);
        s.controller?.reserve('modelCalls');
        const effectiveContext = s.plan
          ? normalizeContext({
              systemPrompt: getCurrentSystemPrompt(context.messages),
              messages: context.messages.filter((m) => m.role !== 'system'),
              tools: getCurrentTools(context.messages).filter((tool) => {
                const def = this.labels.get(tool.name);
                return !def || isPlanModeTool(def);
              }),
            })
          : context;
        return this.modelRuntime.models.streamSimple(model, effectiveContext, {
          ...options,
          signal: AbortSignal.any([...(options?.signal ? [options.signal] : []), ...(s.controller ? [s.controller.signal] : [])]),
          ...(this.runLimits.maxOutputTokens ? { maxTokens: Math.min(options?.maxTokens ?? Infinity, this.runLimits.maxOutputTokens) } : {}),
        });
      },
      transformContext: async (messages) => {
        const filtered = await latestImagesOnly(
          messages.map((message) => {
            const failure = message.role === 'toolResult' ? (message.details as ToolDetails | undefined)?.failure : undefined;
            return message.role === 'toolResult' && failure
              ? { ...message, content: [...message.content, { type: 'text' as const, text: JSON.stringify({ toolError: failure }) }] }
              : message;
          }),
        );
        const context = await this.harnessContext(s, filtered);
        return appendHarnessContext(filtered, context);
      },
      prepareNextTurnWithContext: async (turn) => {
        const before = s.agent.state.messages;
        const protectIds = new Set(turn.toolResults.map((r) => r.toolCallId));
        await manageSessionContext(this.compactionDeps(), s, protectIds);
        const updated = s.agent.state.messages !== before;
        return {
          ...(updated ? { context: { ...turn.context, messages: s.agent.state.messages.slice() } } : {}),
          thinkingLevel: this.thinking,
        };
      },
      steeringMode: 'all',
      followUpMode: 'all',
      // Only stateless tools marked parallelSafe run concurrently; stateful readOnly and mutating tools run sequentially.
      toolExecution: 'parallel',
      identity: { attribution: null },
      sessionId: projectId,
    });
    s.agent.subscribe((e) => this.onEvent(s, e));
    this.live.set(projectId, s);
    await this.traceStore.recover(projectId, sessionId);
    if (s.taskGraph.revision !== saved.taskGraph?.revision && s.taskGraph.tasks.length) {
      this.recordTrace(s, { type: 'recovery', ok: false });
      await this.save(s);
    }
    return s;
  }

  /** Starts (or queues) a run on something the user did not type. */
  private wake(s: Session, text: string, sourceRunId?: string) {
    if (!this.status.ready) return;
    if (++s.autoRuns > MAX_AUTO_RUNS) {
      this.event(s, t('自动继续的次数到上限了，先停在这里；说一句「继续」让助手接着做'));
      return;
    }
    const message: UserMessage & { sourceRunId?: string } = { role: 'user', content: `<canvas_event>${text}</canvas_event>`, timestamp: Date.now(), ...(sourceRunId ? { sourceRunId } : {}) };
    this.emit({ projectId: s.projectId, entry: userEntry(message) });
    if (s.running) {
      s.agent.followUp(message);
      return;
    }
    this.syncPolicy(s);
    s.running = true;
    this.emit({ projectId: s.projectId, running: true });
    s.done = this.run(s, [message]);
  }

  /** A line in the panel only (not sent to the model). */
  private event(s: Session, text: string) {
    this.emit({ projectId: s.projectId, entry: { kind: 'event', id: `n${Date.now()}`, text, at: Date.now() } });
  }

  private async syncGraph(s: Session, emitIfChanged = false) {
    const sessionId = s.sessionId;
    const board = await readBoard(this.deps, s.projectId);
    if (s.sessionId !== sessionId) return board;
    const reconciled = reconcileTaskGraph(s.taskGraph, board.items, this.opts.enhancement === 'legacy');
    if (reconciled !== s.taskGraph) {
      s.taskGraph = reconciled;
      await this.save(s);
      this.emitTaskGraph(s, board.items);
    } else if (emitIfChanged && s.taskGraph.tasks.length) {
      this.emitTaskGraph(s, board.items, true);
    }
    return board;
  }

  private harnessContext(s: Session, messages: AgentMessage[] = []): Promise<string> {
    return buildHarnessContext({
      deps: this.deps,
      s,
      messages,
      profile: this.opts.profile,
      enhancement: this.opts.enhancement,
      contextMode: this.opts.contextMode,
      skills: this.skills,
      experience: this.experience,
      memory: this.memory,
      memoryVersion: this.memoryVersion,
      model: this.model,
      modelName: this.modelRuntime.modelName,
      runLimits: this.runLimits,
      availableTools: this.availableToolNames(),
      seriesOf: (projectId) => this.seriesOf(projectId),
      syncGraph: (session, emitIfChanged) => this.syncGraph(session, emitIfChanged),
      recordTrace: (session, event) => this.recordTrace(session, event),
    });
  }

  private recordTrace(s: Session, event: Omit<AgentTraceEvent, 'id' | 'runId' | 'at'>, runId = s.runId ?? 'recovery') {
    const at = Date.now();
    const start = event.type === 'tool_end' ? s.trace.findLast((e) => e.type === 'tool_start' && e.callId === event.callId) : undefined;
    const entry = { model: this.modelRuntime.modelName, ...event, ...(start ? { durationMs: at - start.at } : {}), id: nanoid(12), runId, at };
    // Keep the existing flat export metadata-only; richer evidence lives in the explicit per-run API.
    const { arguments: _arguments, result: _result, response: _response, ...legacy } = entry;
    s.trace.push(legacy);
    void this.traceRecorder.append(s.projectId, entry).catch((error) => console.error('agent: could not save run trace', error));
    if (s.trace.length > 2000) {
      s.traceDropped += s.trace.length - 2000;
      s.trace = s.trace.slice(-2000);
    }
  }

  private traceGeneration(s: Session, task: Task) {
    if (s.trace.some((e) => e.type === 'generation_end' && e.taskId === task.id)) return;
    const queued = s.trace.find((e) => e.taskIds?.includes(task.id));
    this.recordTrace(
      s,
      {
        type: 'generation_end',
        taskId: task.id,
        ok: task.status === 'done',
        ...(task.error ? { error: traceError(task.error) } : {}),
        gpuMs: task.startedAt && task.finishedAt ? Math.max(0, task.finishedAt - task.startedAt) : 0,
      },
      queued?.runId,
    );
  }

  private checkRunBudget(s: Session) {
    try {
      s.controller?.check();
    } catch (error) {
      s.agent.abort();
      throw error;
    }
  }

  private async run(s: Session, first: AgentMessage[]) {
    // A new run is a new chance to repeat itself: only calls of this run count against the limit.
    s.calls = [];
    const parentRunId = (first.find((message) => message.role === 'user' && (message as UserMessage & { sourceRunId?: string }).sourceRunId) as (UserMessage & { sourceRunId?: string }) | undefined)?.sourceRunId ?? s.runId;
    s.runId = nanoid(12);
    const controller = new RunController(s.runId, this.runLimits);
    s.controller = controller;
    this.emit({ projectId: s.projectId, execution: this.executionOf(s) });
    s.runStartedAt = Date.now();
    const firstText = first.filter((m): m is UserMessage => m.role === 'user').map((m) => textOf(m.content).replace(CONTEXT, '')).join('\n');
    const automatic = first.some((message) => message.role === 'user') && first.filter((message) => message.role === 'user').every((message) => EVENT.test(textOf((message as UserMessage).content)));
    const origin = automatic && parentRunId ? await this.traceStore.get(s.projectId, parentRunId).catch(() => undefined) : undefined;
    const intent = automatic ? origin?.userIntent ?? textOf((s.agent.state.messages.findLast((m) => m.role === 'user' && !EVENT.test(textOf(m.content))) as UserMessage | undefined)?.content ?? '') : firstText;
    const profile = this.opts.profile ?? 'enhanced';
    await this.traceRecorder.start({
      runId: s.runId,
      projectId: s.projectId,
      sessionId: s.sessionId,
      ...(automatic && parentRunId ? { parentRunId } : {}),
      source: automatic ? 'event' : 'user',
      userIntent: intent.replace(CONTEXT, ''),
      model: this.modelRuntime.modelName,
      profile,
      enhancement: this.opts.enhancement ?? 'targeted',
      promptVersion: `agent-v4-${profile}-${this.opts.enhancement ?? 'targeted'}-${createHash('sha256').update(s.agent.state.systemPrompt).digest('hex').slice(0, 12)}`,
      generationEnvironment: this.opts.generationEnvironment ?? 'comfyui',
      startedAt: s.runStartedAt,
    }).catch((error) => console.error('agent: could not create run trace', error));
    this.recordTrace(s, { type: 'run_start' });
    controller.signal.addEventListener('abort', () => s.agent.abort(), { once: true });
    let ok = true;
    try {
      await manageSessionContext(this.compactionDeps(), s);
      let next: AgentMessage[] = first;
      while (next.length) {
        await s.agent.prompt(next);
        // Messages that arrived as the last turn was ending start the next run.
        next = drainQueued(s.agent);
      }
    } catch (err) {
      ok = false;
      console.error('agent run failed', err);
      this.emit({ projectId: s.projectId, entry: { kind: 'assistant', id: `e${Date.now()}`, text: '', error: (err as Error).message, at: Date.now() } });
    } finally {
      const aborted = s.agent.state.messages.findLast((m) => m.role === 'assistant') as AssistantMessage | undefined;
      const interruption = controller.signal.aborted ? toolFailure(controller.signal.reason) : undefined;
      this.recordTrace(s, {
        type: 'run_end',
        ok: ok && aborted?.stopReason !== 'aborted' && aborted?.stopReason !== 'error',
        durationMs: Date.now() - s.runStartedAt!,
        result: { consumption: { ...controller.usage } },
        ...(interruption ? { error: { ...traceError(interruption.message), ...interruption } } : aborted?.stopReason === 'aborted' ? { error: traceError('cancelled') } : aborted?.errorMessage ? { error: traceError(aborted.errorMessage) } : {}),
      });
      await this.traceStore.flush().catch((error) => console.error('agent: could not flush run trace', error));
      await this.save(s).catch((err) => console.error('agent: could not save the conversation', err));
      controller.finish(ok && aborted?.stopReason !== 'aborted' && aborted?.stopReason !== 'error');
      // Keep "running" true until both records are durable. A message arriving during this final save
      // was accepted into pi's queues; start it before reporting the session idle.
      const queued = drainQueued(s.agent);
      if (queued.length) {
        s.done = this.run(s, queued);
        return;
      }
      let taskGraph: AgentTaskGraph | undefined;
      if (s.taskGraph.tasks.length) {
        const sessionId = s.sessionId;
        const board = await readBoard(this.deps, s.projectId).catch(() => undefined);
        if (board && s.sessionId === sessionId) {
          const reconciled = reconcileTaskGraph(s.taskGraph, board.items, this.opts.enhancement === 'legacy');
          if (reconciled !== s.taskGraph) {
            s.taskGraph = reconciled;
            await this.save(s).catch((err) => console.error('agent: could not save reconciled task graph', err));
          }
          const graph = this.reviewGraph(s, board.items);
          const key = JSON.stringify(graph);
          if (key !== s.lastTaskGraphJson) {
            s.lastTaskGraphJson = key;
            taskGraph = graph;
          }
        }
      }
      s.running = false;
      this.emit({ projectId: s.projectId, running: false, usage: s.usage, execution: this.executionOf(s), ...(taskGraph ? { taskGraph } : {}) });
      if (ok && aborted?.stopReason !== 'aborted' && aborted?.stopReason !== 'error' && this.autoDream && this.opts.profile !== 'baseline') {
        this.dreamer.schedule(s.projectId);
      }
    }
  }

  private compactionDeps(): CompactionDeps {
    return {
      deps: this.deps,
      profile: this.opts.profile,
      modelRuntime: this.modelRuntime,
      memory: () => this.memory,
      traceStore: this.traceStore,
      labels: this.labels,
      runLimits: this.runLimits,
      bumpMemoryVersion: () => {
        this.memoryVersion++;
      },
      seriesOf: (projectId) => this.seriesOf(projectId),
      memoryText: (projectId) => this.memoryText(projectId),
      promptFor: (s) => this.promptFor(s),
      dream: (projectId) => this.dreamer.run(projectId, { force: true }),
      addUsage: (s, m) => this.addUsage(s, m),
      recordTrace: (s, event, runId) => this.recordTrace(s, event, runId),
      save: (s) => this.save(s),
      emit: this.emit,
      event: (s, text) => this.event(s, text),
      executionOf: (s) => this.executionOf(s),
      session: (projectId) => this.session(projectId),
      startRun: (s, messages) => this.run(s, messages),
    };
  }

  async condense(projectId: string, focus?: string) {
    return condenseSession(this.compactionDeps(), projectId, focus);
  }

  /** Stage-boundary lossless context reset with dreaming consolidation and structured handoff card. */
  async handoff(projectId: string, nextStage?: string) {
    return handoffSession(this.compactionDeps(), projectId, nextStage);
  }

  private addUsage(s: Session, m: AssistantMessage) {
    s.controller?.observe((m.usage?.input ?? 0) + (m.usage?.cacheRead ?? 0) + (m.usage?.cacheWrite ?? 0) + (m.usage?.output ?? 0), m.usage?.cost?.total ?? 0);
    s.usage = { tokens: s.usage.tokens + paidTokens(m.usage), cost: s.usage.cost + (m.usage?.cost?.total ?? 0) };
  }

  private save(s: Session) {
    return this.store.save(s);
  }

  private pushText(s: Session, entry: AgentEntry | undefined, now = false) {
    if (now) {
      clearTimeout(s.textTimer);
      s.textTimer = undefined;
      s.pendingText = undefined;
      if (entry) this.emit({ projectId: s.projectId, entry });
      return;
    }
    if (!entry) return;
    s.pendingText = entry;
    s.textTimer ??= setTimeout(() => {
      s.textTimer = undefined;
      if (s.pendingText) this.emit({ projectId: s.projectId, entry: s.pendingText });
      s.pendingText = undefined;
    }, 80);
  }

  private onEvent(s: Session, e: AgentEvent) {
    const emit = (entry: AgentEntry) => this.emit({ projectId: s.projectId, entry });
    switch (e.type) {
      case 'message_start':
        if (e.message.role === 'user') emit(userRow(s, e.message));
        break;
      case 'message_update':
        if (e.message.role === 'assistant') this.pushText(s, assistantEntry(e.message));
        break;
      case 'message_end':
        if (e.message.role === 'assistant') {
          this.pushText(s, assistantEntry(e.message), true);
          this.addUsage(s, e.message);
          this.recordTrace(s, { type: 'model', ...traceUsage(e.message), response: e.message.content.filter((c) => c.type === 'text').map((c) => c.text).join(''), ...(e.message.errorMessage ? { error: traceError(e.message.errorMessage) } : {}), ok: !['aborted', 'error'].includes(e.message.stopReason) });
          s.contextStale = false;
          this.emit({ projectId: s.projectId, usage: s.usage, context: this.contextOf(s) });
        }
        break;
      case 'tool_execution_start': {
        this.recordTrace(s, { type: 'tool_start', tool: e.toolName, callId: e.toolCallId, arguments: traceValue(e.args) });
        if (QUIET.has(e.toolName)) break;
        const def = this.labels.get(e.toolName);
        emit({ kind: 'tool', id: e.toolCallId, tool: e.toolName, label: def ? t(def.label) : e.toolName, status: 'running', summary: def?.describe(e.args) ?? '', at: Date.now() });
        break;
      }
      case 'tool_execution_update': {
        if (QUIET.has(e.toolName)) break;
        const def = this.labels.get(e.toolName);
        const summary = (e.partialResult?.details as ToolDetails | undefined)?.summary ?? '';
        emit({ kind: 'tool', id: e.toolCallId, tool: e.toolName, label: def ? t(def.label) : e.toolName, status: 'running', summary, at: Date.now() });
        break;
      }
      case 'tool_execution_end': {
        const failure = e.isError ? s.toolFailures.get(e.toolCallId) ?? toolFailure(textOf(e.result.content)) : undefined;
        s.toolFailures.delete(e.toolCallId);
        if (failure) e.result.details = { ...(e.result.details as ToolDetails | undefined), failure };
        this.recordTrace(s, {
          type: 'tool_end',
          tool: e.toolName,
          callId: e.toolCallId,
          ok: !e.isError,
          result: traceValue({
            summary: (e.result?.details as ToolDetails | undefined)?.summary,
            text: e.result?.content?.filter((c: TextContent | ImageContent) => c.type === 'text').map((c: TextContent) => c.text).join('\n'),
            images: e.result?.content?.filter((c: TextContent | ImageContent) => c.type === 'image').length,
            approval: (e.result?.details as ToolDetails | undefined)?.approval?.state,
          }),
          ...(failure ? { error: { ...traceError(failure.message), ...failure } } : {}),
          items: (e.result?.details as ToolDetails | undefined)?.items,
        });
        void this.save(s).catch((err) => console.error('agent: could not save tool trace', err));
        if (QUIET.has(e.toolName)) break;
        emit(resultEntry(this.labels, e.toolCallId, e.toolName, { isError: e.isError, content: e.result?.content ?? [], details: e.result?.details }, Date.now()));
        break;
      }
    }
  }
}
