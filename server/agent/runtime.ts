import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { nanoid } from 'nanoid';
import { Agent, type AgentEvent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  type ImageContent,
  type TSchema,
  type TextContent,
  type ToolResultMessage,
  type UserMessage,
  Type,
} from '@earendil-works/pi-ai';
import type {
  AgentCommand,
  AgentContext,
  AgentEntry,
  AgentEventData,
  AgentExperience,
  AgentMemories,
  AgentMemory,
  AgentSessionList,
  AgentSkillDetail,
  AgentStatus,
  AgentTask,
  AgentTaskGraph,
  AgentTraceEvent,
  AgentView,
  CanvasItem,
  MemoryPromotion,
  MemoryScope,
  Task,
  VisualCritique,
} from '../../shared/types.ts';
import { config } from '../config.ts';
import { serverLang, t } from '../i18n.ts';
import { type SettingsStore } from '../settings.ts';
import { RequestError } from '../workflows/index.ts';
import { type CanvasDeps, ResultWriter, readBoard } from './board.ts';
import { createEmbedder } from './embeddings.ts';
import { ExperienceStore } from './experience.ts';
import { harnessTools } from './harness-tools.ts';
import { MemoryStore, describeMemory, memoryBlock, memoryPromotions } from './memory.ts';
import { SUMMARY_PROMPT, commercialRules, languageRule } from './prompt.ts';
import { rankWorkflows } from './router.ts';
import { SkillEngine, defaultSkillsRoot } from './skills.ts';
import { changeTaskGraph, emptyTaskGraph, reconcileTaskGraph, recoverTaskGraph, visualCriterionPass } from './task-graph.ts';
import { ToolExecutionError, toolFailure, type ToolFailure } from './tool-errors.ts';
import { toolSignal } from './tool-policy.ts';
import { type CanvasTool, type CritiqueRequest, type Json, type ToolContext, type ToolOutput, canvasTools } from './tools.ts';
import { AgentTraceRecorder } from './trace/recorder.ts';
import { traceError, traceValue } from './trace/redact.ts';
import { AgentTraceStore } from './trace/store.ts';
import { defaultValidators, validationSignature } from './verification.ts';
import { CRITIC_PROMPT, STRUCTURED_CRITIC_PROMPT, parseCritique, parseStructuredCritique } from './visual-critic.ts';
import {
  appendHarnessContext,
  buildBoardContext,
  buildHarnessContext,
  buildStateNote,
  buildSystemPrompt,
} from './runtime/context-assembly.ts';
import { AgentTaskEvents } from './runtime/events.ts';
import {
  assistantEntry,
  clearOldToolUse,
  compactError,
  drainQueued,
  editPrompts,
  estimateSessionSize,
  lastUsageSize,
  latestImagesOnly,
  paidTokens,
  readMemoryUpdates,
  recount,
  resultEntry,
  entriesOf,
  sessionEntries,
  summaryMessage,
  textOf,
  transcriptText,
  userEntry,
  userRow,
  userWords,
} from './runtime/messages.ts';
import { ModelRuntime } from './runtime/models.ts';
import { recoverOwnedOutputs } from './runtime/recovery.ts';
import { RunController, productionRunLimits, type RunLimits } from './runtime/run-controller.ts';
import { SessionStore, applySavedSession, hasUserMessage, resetSessionState } from './runtime/session-store.ts';
import { AgentSubmissions } from './runtime/submissions.ts';
import {
  ACTIVE,
  AGENT_APPROVAL,
  type AgentHubOptions,
  CLEAR_WORTH,
  CONTEXT,
  EVENT,
  GENERATES,
  ID,
  KEEP_RESULTS,
  KEEP_TURNS,
  MAX_AUTO_RUNS,
  MAX_ERROR_CHARS,
  MAX_MESSAGE,
  MEMORY_UPDATES,
  QUIET,
  REPEATABLE,
  SAME_CALL_LIMIT,
  SESSION_ID,
  type Session,
  TITLE_CHARS,
  type ToolDetails,
  type Watch,
} from './runtime/types.ts';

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
  private watches: Watch[] = [];
  private readonly tools: CanvasTool[];
  private readonly labels: Map<string, CanvasTool>;
  private readonly resultWriter: ResultWriter;
  private readonly opts: AgentHubOptions;
  private readonly submissions = new AgentSubmissions();
  private readonly runLimits: RunLimits;
  private readonly sessionGenerationLimit: number;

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
    this.resultWriter = new ResultWriter(guarded);
    const baseTools = canvasTools(guarded, this.resultWriter);
    this.tools = opts.profile !== 'baseline'
      ? [...baseTools.filter((tool) => tool.name !== 'read_guide'), ...harnessTools(guarded, this.skills, this.experience, opts.enhancement)]
      : baseTools;
    this.labels = new Map(this.tools.map((t) => [t.name, t]));
    this.modelRuntime = new ModelRuntime(opts, settings);
    deps.tasks.on('task', (t: Task) => this.onTask(t));
  }

  async init() {
    await this.store.initDir();
    this.watches = await this.store.readWatches();
    // Batches that finished while the server was down.
    setTimeout(() => this.checkWatches(), 3000).unref();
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

  private async validateTask(s: Session, id: string) {
    const task = s.taskGraph.tasks.find((task) => task.id === id);
    if (!task) throw new ToolExecutionError('INVALID_ARGUMENT', '任务不存在');
    const board = await readBoard(this.deps, s.projectId);
    const results = await defaultValidators((task, criterion, items) => visualCriterionPass(task, criterion, items, this.opts.enhancement === 'legacy')).validate(task, board.items, async (item) => {
      if (item.kind === 'text' || item.kind === 'prompt') return Boolean(item.text?.trim());
      const asset = item.asset && this.deps.assets.get(item.asset.id);
      if (!asset) return false;
      await access(this.deps.assets.path(asset));
      return true;
    });
    this.recordTrace(s, { type: 'validation', taskId: task.id, ok: results.every((result) => result.verdict === 'pass'), result: traceValue(results) });
    return results;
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
    this.skipQuestions(s);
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
    if (this.dropWatches(projectId)) this.event(s, t('已停止：已提交的任务会继续跑，跑完后助手不会再自动接着做'));
    await this.stopExecution(s);
    this.dropWatches(projectId);
  }

  private async stopExecution(s: Session) {
    s.controller?.stop();
    const approvals = [...s.approvalControllers];
    for (const controller of approvals) controller.stop();
    s.interrupt.abort();
    s.agent.clearAllQueues();
    s.agent.abort();
    await Promise.allSettled([s.done, s.controller?.done, ...approvals.map((controller) => controller.done)]);
    this.dropWatches(s.projectId);
  }

  /** The user's answer to work a tool held for approval; `prompts`: the card's prompts as the user left them. */
  async approve(projectId: string, id: string, ok: boolean, prompts?: string[]) {
    const s = await this.session(projectId);
    const result = s.agent.state.messages.find((m) => m.role === 'toolResult' && m.toolCallId === id) as ToolResultMessage | undefined;
    const details = result?.details as ToolDetails | undefined;
    const approval = details?.approval;
    if (!result || !details || !approval) throw new RequestError(t('找不到这个确认请求'));
    if (approval.state !== 'pending') throw new RequestError(t('这个请求已经处理过了'));
    const tool = this.labels.get(result.toolName);
    const ownerRun = s.trace.find((event) => event.type === 'tool_start' && event.callId === id)?.runId;
    const show = () => this.emit({ projectId, entry: resultEntry(this.labels, id, result.toolName, result, Date.now()) });
    if (!ok) {
      this.recordTrace(s, { type: 'approval', tool: result.toolName, callId: id, ok: false, result: { decision: 'rejected' } }, ownerRun);
      approval.state = 'rejected';
      details.summary = t('没有确认');
      show();
      const binding = details.taskBinding;
      const task = binding && s.taskGraph.tasks.find((t) => t.id === binding.id && t.attempts === binding.attempt && t.status === 'running');
      if (task) await this.context(s).harness!.updateGraph({ action: 'fail', revision: s.taskGraph.revision, id: task.id, error: '用户拒绝了生成确认，请先调整方案' });
      await this.save(s);
      this.wake(s, t('用户没有确认「{title}」，这一步没有执行。\n先别接着做，问问用户想怎么调整。', { title: approval.title }));
      return;
    }
    const pendingPayload = approval?.payload;
    const isGenericOperation = pendingPayload && typeof pendingPayload === 'object' && !Array.isArray(pendingPayload) && pendingPayload[AGENT_APPROVAL] === true;
    if (!tool || (!tool.approve && !isGenericOperation)) throw new RequestError(t('这个请求已经不能执行了'));
    approval.state = 'approved';
    details.summary = t('已确认，正在提交…');
    show();
    let accepted = false;
    let approvalCompleted = false;
    const approvalController = new RunController(`approval-${id}`, this.runLimits);
    s.approvalControllers.add(approvalController);
    try {
      if (GENERATES.has(result.toolName)) await this.syncGraph(s);
      const bound = details.taskBinding ? this.generationTask(s, details.taskBinding.id) : undefined;
      if (details.taskBinding && bound?.attempts !== details.taskBinding.attempt) throw new Error(t('此确认卡属于较早的任务尝试，不能执行；请按最新任务图重新提交'));
      const payload = approval.payload as Json;
      const operation = payload && typeof payload === 'object' && !Array.isArray(payload) && payload[AGENT_APPROVAL] === true ? payload : undefined;
      const edited = approval.prompts && prompts ? editPrompts((operation?.args ?? payload) as Json, approval.prompts, prompts) : [];
      const executionSignal = toolSignal(tool, [approvalController.signal]);
      const execute = async () => tool.approve
        ? await tool.approve(payload, this.context(s, { signal: executionSignal }))
        : operation
          ? await tool.run(operation.args as Record<string, unknown>, this.context(s, { signal: executionSignal }))
          : undefined;
      const perform = () => this.withSubmissionScope(s, bound, id, approvalController, ownerRun, execute, executionSignal);
      const out = GENERATES.has(result.toolName) ? await this.submitGeneration(s, bound, perform, ownerRun) : await perform();
      if (!out) throw new RequestError(t('这个请求已经不能执行了'));
      this.recordTrace(s, { type: 'approval', tool: result.toolName, callId: id, ok: true, items: out.items, result: traceValue({ decision: 'accepted', summary: out.summary }) }, ownerRun);
      // The model now reads what was done, not the "waiting for the user" it got when the card was made.
      const changes = edited.length ? `用户改了 ${edited.length} 条提示词，按改过的生成：\n${edited.map((e) => `- ${e}`).join('\n')}\n` : '';
      result.content = [{ type: 'text', text: `用户已确认。${changes}${out.text}` }];
      details.summary = out.summary;
      if (out.items?.length) details.items = out.items;
      accepted = result.toolName === 'present_plan';
      approvalCompleted = true;
    } catch (err) {
      // Left pending so the user can try again (e.g. once ComfyUI is back).
      approval.state = 'pending';
      details.summary = t('提交失败：{message}', { message: (err as Error).message });
      throw err;
    } finally {
      try {
        show();
        await this.save(s);
      } finally {
        s.approvalControllers.delete(approvalController);
        approvalController.finish(approvalCompleted);
      }
    }
    if (accepted && !approvalController.signal.aborted) {
      s.plan = false;
      s.planOff = false;
      this.emit({ projectId, plan: false });
      await this.save(s);
      this.wake(
        s,
        this.opts.profile !== 'baseline'
          ? t('用户确认了方案，计划模式已关闭。\n按方案开始做；多步依赖任务用 update_task_graph 建立并推进任务图即可（简单步骤可用 update_todos）。')
          : t('用户确认了方案，计划模式已关闭。\n按方案开始做；步骤多就先用 update_todos 列出来。'),
      );
    }
  }

  /** Questions the user wrote past instead of answering: no longer open. */
  private skipQuestions(s: Session) {
    for (const m of s.agent.state.messages) {
      if (m.role !== 'toolResult') continue;
      const question = (m.details as ToolDetails | undefined)?.question;
      if (question?.state !== 'pending') continue;
      question.state = 'skipped';
      this.emit({ projectId: s.projectId, entry: resultEntry(this.labels, m.toolCallId, m.toolName, m as ToolResultMessage, Date.now()) });
    }
  }

  /** The user picked (or wrote) an answer to a question card: it goes to the assistant as their message. */
  async answer(projectId: string, id: string, answer: string) {
    const s = await this.session(projectId);
    const result = s.agent.state.messages.find((m) => m.role === 'toolResult' && m.toolCallId === id) as ToolResultMessage | undefined;
    const question = (result?.details as ToolDetails | undefined)?.question;
    if (!result || !question) throw new RequestError(t('找不到这个问题'));
    if (question.state === 'answered') throw new RequestError(t('这个问题已经回答过了'));
    const text = answer.trim().slice(0, 2000);
    if (!text) throw new RequestError(t('请输入内容'));
    question.state = 'answered';
    question.answer = text;
    this.emit({ projectId, entry: resultEntry(this.labels, id, result.toolName, result, Date.now()) });
    await this.send(projectId, { text: t('回答「{question}」：{answer}', { question: question.text, answer: text }) });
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

  /**
   * Back to just before one of the user's messages: the board as it was then (the board as it is now is
   * saved first, so this can be undone from 项目快照), the conversation up to that message, and the work
   * started since cancelled. Returns the message's text, to edit and send again.
   */
  async rewind(projectId: string, id: string): Promise<{ text: string }> {
    const s = await this.session(projectId);
    if (s.running) throw new RequestError(t('助手正在工作，先停下来再回退'));
    const at = Number(id.replace(/^u/, ''));
    const messages = s.agent.state.messages;
    const index = messages.findIndex((m) => m.role === 'user' && m.timestamp === at);
    const point = s.checkpoints[at];
    if (index < 0 || !point) throw new RequestError(t('回不到这条消息了：它已经整理进摘要，或者发的时候没有存下画布'));
    const before = await readBoard(this.deps, projectId);
    await this.deps.projects.createSnapshot(projectId, t('回退对话之前'), { auto: true });
    const restored = await this.deps.projects.restoreSnapshot(projectId, point.snapshot);
    if (!restored) throw new RequestError(t('回不到这条消息了：那时的画布没有找到'));
    this.deps.changed(restored);
    // Work started after the message would land on a board that no longer has its placeholders.
    const kept = new Set(restored.items.map((i) => i.id));
    for (const item of before.items) {
      if (kept.has(item.id) || !item.taskId) continue;
      const [task] = this.deps.tasks.list([item.taskId]);
      if (task && ACTIVE.has(task.status)) await this.deps.tasks.cancel(item.taskId).catch(() => {});
    }
    this.dropWatches(projectId);
    const text = textOf((messages[index] as UserMessage).content).replace(CONTEXT, '').trim();
    s.agent.state.messages = messages.slice(0, index);
    for (const key of Object.keys(s.checkpoints)) if (Number(key) >= at) delete s.checkpoints[key];
    s.todos = point.todos;
    s.taskGraph = recoverTaskGraph(point.taskGraph);
    s.activeSkills = point.activeSkills ?? [];
    s.activeSkillsScope = point.activeSkillsScope;
    await this.save(s);
    const taskGraph = this.reviewGraph(s, restored.items);
    s.lastTaskGraphJson = JSON.stringify(taskGraph);
    this.emit({ projectId, todos: s.todos, taskGraph, execution: this.executionOf(s), context: this.contextOf(s) });
    return { text };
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
    if (members.length < 2) return [];
    const boards = await Promise.all(
      members.map(async (p) => ({ id: p.id, name: p.name, memory: await this.memory.read('board', p.id) })),
    );
    return memoryPromotions(series, boards);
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

  /** The conversations of this board, newest first. */
  async listSessions(projectId: string): Promise<AgentSessionList> {
    if (!ID.test(projectId)) throw new RequestError(t('画布不存在'));
    const index = await this.store.readIndex(projectId);
    return {
      current: index.current.id,
      sessions: [...index.items].sort((a, b) => b.updatedAt - a.updatedAt).map((s) => ({ ...s })),
    };
  }

  /** Starts an empty conversation; the current one stays in history and can be opened again. */
  async newSession(projectId: string): Promise<AgentSessionList> {
    const s = await this.session(projectId);
    if (s.running) throw new RequestError(t('助手还在工作，先停下再开新对话'));
    this.dropWatches(projectId);
    await this.stopExecution(s);
    await this.save(s);
    if (hasUserMessage(s)) await this.store.archiveCurrent(projectId, s.sessionId);
    const index = await this.store.readIndex(projectId);
    const now = Date.now();
    const id = `s${nanoid(8)}`;
    index.current = { id, title: t('新对话'), createdAt: now };
    await this.store.writeIndex(projectId, index);
    await this.store.removeCurrent(projectId);
    s.agent.reset();
    resetSessionState(s, id, now);
    this.emit({ projectId, reset: true, sessionId: id });
    return this.listSessions(projectId);
  }

  /** Opens a conversation from history and continues it; the current one stays in history too. */
  async openSession(projectId: string, sessionId: string): Promise<AgentSessionList> {
    if (!SESSION_ID.test(sessionId)) throw new RequestError(t('对话不存在'));
    const s = await this.session(projectId);
    if (sessionId === s.sessionId) return this.listSessions(projectId);
    if (s.running) throw new RequestError(t('助手还在工作，先停下再切换对话'));
    const index = await this.store.readIndex(projectId);
    const meta = index.items.find((item) => item.id === sessionId);
    if (!meta) throw new RequestError(t('对话不存在'));
    this.dropWatches(projectId);
    await this.stopExecution(s);
    await this.save(s);
    if (hasUserMessage(s)) await this.store.archiveCurrent(projectId, s.sessionId);
    const saved = await this.store.readArchive(projectId, sessionId);
    const messages = (saved.messages ?? []).filter((m) => m.role !== 'system');
    s.agent.reset();
    s.agent.state.messages = [...s.agent.state.messages.filter((m) => m.role === 'system'), ...messages];
    resetSessionState(s, sessionId, meta.createdAt);
    applySavedSession(s, saved, meta.title, messages);
    await this.restoreOwnedTasks(s);
    index.current = { id: sessionId, title: meta.title, createdAt: meta.createdAt };
    await this.store.writeIndex(projectId, index);
    await this.save(s);
    await this.traceStore.recover(projectId, sessionId);
    this.emit({ projectId, reset: true, sessionId });
    return this.listSessions(projectId);
  }

  /** Renames a conversation; a name the user chose stays as it grows. */
  async renameSession(projectId: string, sessionId: string, raw: string): Promise<AgentSessionList> {
    if (!SESSION_ID.test(sessionId)) throw new RequestError(t('对话不存在'));
    const title = raw.trim().replace(/\s+/g, ' ').slice(0, TITLE_CHARS + 10);
    if (!title) throw new RequestError(t('名字不能为空'));
    const index = await this.store.readIndex(projectId);
    const item = index.items.find((old) => old.id === sessionId);
    if (!item && index.current.id !== sessionId) throw new RequestError(t('对话不存在'));
    if (item) item.title = title;
    if (index.current.id === sessionId) index.current.title = title;
    await this.store.writeIndex(projectId, index);
    const live = await this.sessions.get(projectId)?.catch(() => undefined);
    if (live?.sessionId === sessionId) live.title = title;
    return this.listSessions(projectId);
  }

  /** Deletes a conversation; deleting the open one starts a new empty one. */
  async deleteSession(projectId: string, sessionId: string): Promise<AgentSessionList> {
    if (!SESSION_ID.test(sessionId)) throw new RequestError(t('对话不存在'));
    const live = await this.sessions.get(projectId)?.catch(() => undefined);
    if (live?.sessionId === sessionId && live.running) throw new RequestError(t('助手还在工作，先停下再删除对话'));
    const index = await this.store.readIndex(projectId);
    if (index.current.id === sessionId) {
      if (live?.sessionId === sessionId) {
        await this.clear(projectId);
        return this.listSessions(projectId);
      }
      index.current = { id: `s${nanoid(8)}`, title: t('新对话'), createdAt: Date.now() };
      index.items = index.items.filter((old) => old.id !== sessionId);
      await this.store.writeIndex(projectId, index);
      await this.store.removeCurrent(projectId);
      await this.store.removeArchive(projectId, sessionId);
      return this.listSessions(projectId);
    }
    const item = index.items.find((old) => old.id === sessionId);
    if (!item) throw new RequestError(t('对话不存在'));
    index.items = index.items.filter((old) => old.id !== sessionId);
    await this.store.writeIndex(projectId, index);
    await this.store.removeArchive(projectId, sessionId);
    return this.listSessions(projectId);
  }

  async clear(projectId: string) {
    const s = await this.session(projectId);
    this.dropWatches(projectId);
    await this.stopExecution(s);
    // After the run's own save, which would otherwise write the old conversation back.
    await s.done;
    s.agent.reset();
    const index = await this.store.readIndex(projectId);
    await this.store.removeCurrent(projectId);
    await this.store.removeArchive(projectId, s.sessionId);
    const now = Date.now();
    const id = `s${nanoid(8)}`;
    index.current = { id, title: t('新对话'), createdAt: now };
    index.items = index.items.filter((item) => item.id !== s.sessionId);
    await this.store.writeIndex(projectId, index);
    resetSessionState(s, id, now);
    this.emit({ projectId, reset: true, sessionId: id });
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
    this.dropWatches(projectId);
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
    await this.restoreOwnedTasks(s);
    s.agent = new Agent({
      initialState: {
        systemPrompt: await this.promptFor(s),
        model: this.model,
        thinkingLevel: this.thinking,
        tools: this.tools.filter((def) => this.modelRuntime.toolAllowed(def)).map((def) => this.agentTool(def, s)),
        messages,
      },
      streamFn: (model, context, options) => {
        this.checkRunBudget(s);
        s.controller?.reserve('modelCalls');
        return this.modelRuntime.models.streamSimple(model, context, {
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
        await this.manageContext(s, protectIds);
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

  /** What a tool call can reach: the board, the user's view, progress and finish notices. */
  private context(s: Session, extra: Partial<ToolContext> = {}): ToolContext {
    return {
      projectId: s.projectId,
      view: s.view,
      interrupt: s.interrupt.signal,
      ...(this.opts.profile !== 'baseline'
        ? { workflowRanks: async (pool: Parameters<typeof rankWorkflows>[0]) => rankWorkflows(pool, this.deps.tasks.list(), await this.experience.list()) }
        : {}),
      harness: {
        enhancement: this.opts.enhancement ?? 'targeted',
        sessionId: s.sessionId,
        graph: () => structuredClone(s.taskGraph),
        updateGraph: async (action) => {
          const board = await readBoard(this.deps, s.projectId);
          if (action.action === 'start' && this.deps.tasks.list().some((task) => ACTIVE.has(task.status) && task.agentOwner?.projectId === s.projectId && task.agentOwner.sessionId === s.sessionId && task.agentOwner.graphTaskId === action.id)) throw new ToolExecutionError('SUBMISSION_UNCONFIRMED', '该任务仍有已提交的 GPU 工作；先检查或取消，不能另开尝试重复生成');
          const validOutputs = new Set(s.taskGraph.tasks.flatMap((t) => t.outputs));
          const expired = new Set(s.taskGraph.tasks.flatMap((t) => t.previousOutputs ?? []).filter((id) => !validOutputs.has(id)));
          if (action.action === 'start' && s.taskGraph.tasks.find((t) => t.id === action.id)?.inputs.some((id) => expired.has(id))) throw new Error('任务输入引用了已失效的旧输出，先 plan 更新为上游当前输出');
          const validation = action.action === 'complete' ? await this.validateTask(s, action.id) : undefined;
          const next = changeTaskGraph(s.taskGraph, action, board.items, this.opts.enhancement === 'legacy', validation);
          s.taskGraph = next;
          await this.save(s);
          this.emitTaskGraph(s, board.items);
          if (action.action === 'complete' || action.action === 'fail') {
            const task = next.tasks.find((task) => task.id === action.id)!;
            await this.experience.candidate(
              s.projectId,
              s.sessionId,
              task,
              board.items,
              s.runId,
              this.modelRuntime.modelName,
              s.trace.filter((event) => event.runId === s.runId && event.type === 'tool_end' && event.ok).map((event) => event.tool ?? ''),
              this.deps.tasks.list(board.items.filter((item) => task.outputs.includes(item.id) && item.taskId).map((item) => item.taskId!)).map((task) => task.workflowVersion).filter(Boolean).sort().join('/') || undefined,
            );
          }
          return structuredClone(next);
        },
        activateSkill: async (id) => {
          await this.skills.compose([id], this.availableToolNames());
          const scope = s.taskGraph.tasks.find((task) => ['running', 'reviewing', 'ready'].includes(task.status))?.id;
          s.activeSkills = [...(s.activeSkillsScope === scope ? s.activeSkills : []).filter((x) => x !== id), id].slice(-3);
          s.activeSkillsScope = scope;
          await this.save(s);
        },
        validateTask: (id) => this.validateTask(s, id),
        critique: (request, signal) => this.critique(s, request, signal),
      },
      notify: (what, items) => this.watch(s, what, items),
      seen: (ids) => this.unwatch(s, ids),
      todos: (list) => {
        s.todos = list;
        this.emit({ projectId: s.projectId, todos: list });
      },
      remember: async (ops) => {
        const result = await this.memory.apply(s.projectId, ops, await this.seriesOf(s.projectId), { kind: 'chat' });
        // The system prompt keeps the memory it opened with (for the cache); the next message carries the
        // fresh block, so the model does not keep working from entries it just replaced.
        if (result.done.length) {
          this.memoryVersion++;
          s.memoryNotice = true;
        }
        return result;
      },
      rememberEntity: async (ops) => {
        const result = await this.memory.applyEntities(s.projectId, ops, await this.seriesOf(s.projectId));
        if (result.done.length) {
          this.memoryVersion++;
          s.memoryNotice = true;
        }
        return result;
      },
      searchMemory: async (query) => this.memory.search(s.projectId, query, await this.seriesOf(s.projectId)),
      readMemory: async (id) => {
        const detail = await this.memory.detail(s.projectId, id, await this.seriesOf(s.projectId));
        return detail ? describeMemory(detail) : undefined;
      },
      ...extra,
    };
  }

  private watch(s: Session, what: string, items: CanvasItem[]) {
    const tracked = items.filter((i) => i.taskId).map((i) => ({ id: i.id, ...(i.name ? { name: i.name } : {}), taskId: i.taskId! }));
    if (!tracked.length) return;
    this.watches.push({ projectId: s.projectId, sessionId: s.sessionId, runId: s.runId, what, items: tracked });
    void this.store.saveWatches(this.watches);
  }

  private unwatch(s: Session, ids: string[]) {
    const known = new Set(ids);
    this.watches = this.watches
      .map((w) => (w.projectId === s.projectId ? { ...w, items: w.items.filter((i) => !known.has(i.id)) } : w))
      .filter((w) => w.items.length);
    void this.store.saveWatches(this.watches);
  }

  /** Forgets a board's pending notices; whether there were any. */
  private dropWatches(projectId: string): boolean {
    const before = this.watches.length;
    this.watches = this.watches.filter((w) => w.projectId !== projectId);
    if (this.watches.length === before) return false;
    void this.store.saveWatches(this.watches);
    return true;
  }

  private onTask(t: Task) {
    void this.taskEvents.observe(t).catch((error) => console.error('agent: could not record owned task event', error));
    if (ACTIVE.has(t.status)) return;
    for (const s of this.live.values()) {
      if (s.trace.some((e) => e.taskIds?.includes(t.id))) {
        this.traceGeneration(s, t);
        void this.save(s).catch((err) => console.error('agent: could not save generation trace', err));
      }
      if (s.taskGraph.tasks.length && (t.agentOwner?.projectId === s.projectId || s.trace.some((e) => e.taskIds?.includes(t.id)) || s.taskGraph.tasks.some((task) => ['running', 'reviewing', 'completed'].includes(task.status)))) {
        void this.syncGraph(s, true).catch((err) => console.error('agent: could not refresh task graph after task end', err));
      }
    }
    // A wait_for_items call sees the same event and marks its items as seen; let it go first.
    setTimeout(() => this.checkWatches(t.id), 500);
  }

  /** Notices for batches that are over (all of them, or those with this task). */
  private checkWatches(taskId?: string) {
    for (const w of [...this.watches]) {
      if (taskId && !w.items.some((i) => i.taskId === taskId)) continue;
      const tasks = this.deps.tasks.list(w.items.map((i) => i.taskId));
      if (tasks.some((x) => ACTIVE.has(x.status))) continue;
      this.watches = this.watches.filter((x) => x !== w);
      void this.store.saveWatches(this.watches);
      this.session(w.projectId).then(
        (s) => this.finished(s, w, tasks),
        (err) => console.error('agent: could not resume a board', err),
      );
    }
  }

  /** A watched batch is over: tell the agent what came out, so it carries on. */
  private finished(s: Session, w: Watch, tasks: Task[]) {
    // A late completion belongs to its original conversation, never the board's newly opened one.
    if (!w.sessionId || w.sessionId !== s.sessionId) return;
    const byId = new Map(tasks.map((t) => [t.id, t]));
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
    this.wake(s, lines.filter(Boolean).join('\n'), w.runId);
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

  private agentTool(def: CanvasTool, s: Session): AgentTool<TSchema, ToolDetails> {
    const parameters = GENERATES.has(def.name)
      ? {
          ...def.parameters,
          properties: { ...(def.parameters.properties as Record<string, unknown>), task_id: { type: 'string', description: '任务图中已 start 的执行任务 id；同一尝试只提交一次生成，输出由运行时自动关联' } },
        }
      : def.parameters;
    return {
      name: def.name,
      label: def.label,
      description: def.description,
      parameters: Type.Unsafe(parameters as unknown as TSchema),
      ...(def.parallelSafe ? {} : { executionMode: 'sequential' as const }),
      execute: async (_id, args, signal, onUpdate) => {
        this.checkRunBudget(s);
        s.controller?.reserve('toolCalls');
        if (GENERATES.has(def.name)) await this.syncGraph(s);
        const argsObj = (args ?? {}) as Record<string, unknown>;
        const isReadOnlyCall = Boolean(def.readOnly) || (def.name === 'update_task_graph' && argsObj.action === 'read');
        const planAllowed = isReadOnlyCall || (def.name === 'update_task_graph' && argsObj.action === 'plan');
        if (s.plan && !planAllowed) throw new Error(t('现在是计划模式，不能执行「{label}」：先用 present_plan 把方案交给用户确认', { label: t(def.label) }));
        const bound = GENERATES.has(def.name) ? this.generationTask(s, argsObj.task_id) : undefined;
        const taskBinding = bound ? { id: bound.id, attempt: bound.attempts } : undefined;
        // Three times the same call in a row: the answer will not change, so tell the model to move on.
        const call = `${def.name}:${JSON.stringify(args)}`;
        const last = s.calls.slice(-(SAME_CALL_LIMIT - 1));
        if (!REPEATABLE.has(def.name) && last.length === SAME_CALL_LIMIT - 1 && last.every((c) => c === call)) {
          return {
            content: [
              {
                type: 'text',
                text: t('「{label}」用同样的参数已经连续调用过 {n} 次，再调用一次结果也一样。换一个做法：改参数、换工具，或者把要用户决定的事用 ask_user 问出来。', {
                  label: t(def.label),
                  n: last.length,
                }),
              },
            ],
            details: { summary: t('重复调用，没有执行') },
          };
        }
        s.calls.push(call);
        // The prompts the user reads (and may edit) before anything is generated from them.
        const review = this.modelRuntime.approvalMode !== 'risky' && def.prompts ? def.prompts(args as Record<string, unknown>).filter((p) => p.text.trim()) : [];
        // Tools with their own card (video batches, deleting) already ask, with more to say than this one.
        if (!isReadOnlyCall && !def.approve && (this.modelRuntime.approvalMode === 'always' || review.length)) {
          const summary = def.describe(args as Record<string, unknown>);
          return {
            content: [
              {
                type: 'text',
                text: review.length
                  ? t('提示词已经放在面板上等用户确认，用户可能会改；确认后会自动提交。现在告诉用户在等他确认，然后结束这一轮。')
                  : t('等待用户确认后再执行。'),
              },
            ],
            details: {
              summary: t('等待确认'),
              ...(taskBinding ? { taskBinding } : {}),
              approval: {
                title: review.length ? t('生成前确认提示词') : t('确认助手操作「{label}」', { label: t(def.label) }),
                detail: review.length
                  ? t('{label}：看过提示词再开始，可以直接改。', { label: t(def.label) })
                  : summary
                    ? t('助手准备执行：{summary}。确认后才会修改画布或提交任务。', { summary })
                    : t('助手准备执行这项会修改画布或提交任务的操作。确认后才会执行。'),
                state: 'pending' as const,
                payload: { [AGENT_APPROVAL]: true, args: args as unknown as Json },
                ...(review.length ? { prompts: review } : {}),
              },
            },
          };
        }
        let out: ToolOutput;
        try {
          const executionSignal = toolSignal(def, [signal, s.controller?.signal]);
          const execute = () => def.run(
            args as Record<string, unknown>,
            this.context(s, { signal: executionSignal, progress: (text) => onUpdate?.({ content: [{ type: 'text', text }], details: { summary: text } }) }),
          );
          const perform = () => this.withSubmissionScope(s, bound, _id, s.controller!, s.runId, execute, executionSignal);
          out = GENERATES.has(def.name) ? await this.submitGeneration(s, bound, perform) : await perform();
        } catch (err) {
          s.toolFailures.set(_id, toolFailure(err));
          const message = err instanceof Error ? err.message : String(err);
          if (bound && bound.status === 'running') await this.context(s).harness!.updateGraph({ action: 'fail', revision: s.taskGraph.revision, id: bound.id, error: message.slice(0, 1000) || '生成工具执行失败' });
          // The whole error goes to the log; the conversation keeps only the part that says what broke.
          if (message.length > MAX_ERROR_CHARS) console.error(`agent: ${def.name} failed\n${message}`);
          throw new Error(compactError(message));
        }
        if (out.approval) this.replaceCards(s, def.name);
        // Cards with prompts (e.g. video batches) let the user review and edit them even in risky mode.
        const cardPrompts = review.length ? review : def.prompts ? def.prompts(args as Record<string, unknown>).filter((p) => p.text.trim()) : [];
        if (out.approval && cardPrompts.length) out.approval.prompts = cardPrompts;
        // A new question takes the place of one still open.
        if (out.question) this.skipQuestions(s);
        return {
          content: [{ type: 'text', text: out.text }, ...(out.images ?? []).map((img): ImageContent => ({ type: 'image', ...img }))],
          details: {
            summary: out.summary,
            ...(taskBinding ? { taskBinding } : {}),
            ...(out.items?.length ? { items: out.items } : {}),
            ...(out.approval ? { approval: { ...out.approval, state: 'pending' as const } } : {}),
            ...(out.question ? { question: { ...out.question, state: 'pending' as const } } : {}),
          },
        };
      },
    };
  }

  /**
   * A tool asked for approval again before the user answered its last card: that card goes, so the two
   * cannot both be confirmed (e.g. the same videos queued twice after a keyframe was redone).
   */
  private replaceCards(s: Session, tool: string) {
    for (const m of s.agent.state.messages) {
      if (m.role !== 'toolResult' || m.toolName !== tool) continue;
      const details = m.details as ToolDetails | undefined;
      if (details?.approval?.state !== 'pending') continue;
      details.approval.state = 'replaced';
      details.summary = t('已被新的确认卡取代');
      this.emit({ projectId: s.projectId, entry: resultEntry(this.labels, m.toolCallId, m.toolName, m as ToolResultMessage, Date.now()) });
    }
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

  /** Separate request with images and criteria only: no creator dialogue or executable tools. */
  private async critique(s: Session, request: CritiqueRequest, signal?: AbortSignal): Promise<VisualCritique> {
    const critic = this.modelRuntime.criticModel;
    if (!critic) throw new Error('独立视觉审查需要支持图片输入的模型');
    const criticName = `${critic.provider}/${critic.id}`;
    this.checkRunBudget(s);
    s.controller?.reserve('modelCalls');
    const structured = this.opts.enhancement !== 'legacy';
    if (structured && !request.criteria?.length) throw new Error('独立审查需要逐条验收标准');
    const reply = await this.modelRuntime.models.completeSimple(
      critic,
      {
        systemPrompt: structured ? STRUCTURED_CRITIC_PROMPT : CRITIC_PROMPT,
        messages: [
          {
            role: 'user',
            timestamp: Date.now(),
            content: [
              { type: 'text', text: JSON.stringify({ objective: request.objective, ...(structured ? { criteria: request.criteria, coverage: request.coverage } : { thresholds: request.thresholds }), labels: request.labels }) },
              ...request.images.map((image): ImageContent => ({ type: 'image', ...image })),
            ],
          },
        ],
      },
      { signal: AbortSignal.any([...(signal ? [signal] : []), ...(s.controller ? [s.controller.signal] : []), ...(structured ? [AbortSignal.timeout(60000)] : [])]), maxTokens: structured ? 4000 : 3000 },
    );
    this.addUsage(s, reply);
    this.recordTrace(s, { type: 'model', tool: 'visual_critic', model: criticName, ...this.traceUsage(reply), ok: !['error', 'aborted', 'length'].includes(reply.stopReason), ...(['error', 'aborted', 'length'].includes(reply.stopReason) ? { error: traceError(reply.errorMessage ?? `Critic ${reply.stopReason}`) } : {}) });
    this.emit({ projectId: s.projectId, usage: s.usage });
    if (['error', 'aborted', 'length'].includes(reply.stopReason)) throw new Error('独立审查未完成，本次没有记录通过结论');
    const text = reply.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
    return structured ? parseStructuredCritique(text, { ...request, criteria: request.criteria!, model: criticName }) : parseCritique(text, { ...request, model: criticName });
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

  private async traceOutputs(s: Session, out: ToolOutput, runId = s.runId) {
    if (!out.items?.length || out.approval) return;
    const board = await readBoard(this.deps, s.projectId);
    const items = board.items.filter((i) => out.items!.includes(i.id) && i.taskId);
    const taskIds = items.map((i) => i.taskId!);
    if (taskIds.length) this.recordTrace(s, { type: 'generation_queued', items: items.map((i) => i.id), taskIds, retry: items.some((i) => i.retryOf) }, runId);
    for (const task of this.deps.tasks.list(taskIds)) if (!ACTIVE.has(task.status)) this.traceGeneration(s, task);
  }

  private generationTask(s: Session, taskId: unknown) {
    const unfinished = s.taskGraph.tasks.some((t) => t.status !== 'completed');
    if (taskId === undefined && !unfinished) return undefined;
    const task = typeof taskId === 'string' ? s.taskGraph.tasks.find((t) => t.id === taskId) : undefined;
    if (task?.invalidated) throw new ToolExecutionError('STALE_STATE', '任务输入已经改变；先检查已有执行并局部重规划，不能使用旧任务继续提交');
    if (!task || task.status !== 'running' || task.outputs.length) throw new Error(t('先从任务图选择 ready 任务并 start，再传 task_id 提交一次生成；已有输出请等待或审查，不要重复提交'));
    if (s.generationClaims.has(task.id)) throw new Error(t('该任务正在提交生成，请等待，不能重复提交'));
    if (!task.dependencies.every((id) => s.taskGraph.tasks.find((t) => t.id === id)?.status === 'completed')) throw new Error(t('任务上游已失效，先取消当前工作并重新规划'));
    return task;
  }

  private async restoreOwnedTasks(s: Session) {
    const board = await readBoard(this.deps, s.projectId);
    const recovery = recoverOwnedOutputs(s.taskGraph, board.items, this.deps.tasks.list(), s.projectId, s.sessionId);
    s.taskGraph = recovery.graph;
    if (recovery.upsert.length) {
      const updated = await this.deps.projects.patchItems(s.projectId, { upsert: recovery.upsert });
      if (updated) this.deps.changed(updated);
    }
    this.resultWriter.track(s.projectId, recovery.tracked);
    const index = await this.store.readIndex(s.projectId);
    if (index.current.id !== s.sessionId) return;
    const eligible = recovery.tracked.filter((item) => s.taskGraph.tasks.some((task) => task.status === 'reviewing' && !task.invalidated && task.outputs.includes(item.id)));
    for (const item of eligible) {
      const job = this.deps.tasks.list(item.taskId ? [item.taskId] : [])[0];
      if (!job || !ACTIVE.has(job.status) || !job.agentOwner || this.watches.some((watch) => watch.sessionId === s.sessionId && watch.items.some((entry) => entry.taskId === job.id))) continue;
      const source = await this.traceStore.get(s.projectId, job.agentOwner.runId).catch(() => undefined);
      if (source?.execution === 'aborted') continue;
      this.watches.push({ projectId: s.projectId, sessionId: s.sessionId, runId: job.agentOwner.runId, what: t('恢复的生成任务'), items: [{ id: item.id, taskId: job.id }] });
      await this.store.saveWatches(this.watches);
    }
  }

  private withSubmissionScope<T>(s: Session, task: AgentTask | undefined, callId: string, controller: RunController, runId: string | undefined, perform: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.submissions.within(
      {
        controller,
        callId,
        signal,
        owner: { projectId: s.projectId, sessionId: s.sessionId, runId: runId ?? controller.id, ...(task ? { graphTaskId: task.id, attempt: task.attempts } : {}) },
        reserveSessionGeneration: async () => {
          if (s.generationReservations >= this.sessionGenerationLimit) throw new ToolExecutionError('BUDGET_EXCEEDED', '本次会话的生成提交预算已用完；请报告已有结果并由用户调整方案');
          s.generationReservations++;
          await this.save(s);
          this.emit({ projectId: s.projectId, execution: this.executionOf(s) });
        },
      },
      perform,
    );
  }

  /** A user approval may overlap a model tool call; reserve the task before any async submission. */
  private async submitGeneration<T extends ToolOutput | undefined>(s: Session, task: AgentTask | undefined, perform: () => Promise<T>, runId = s.runId): Promise<T> {
    if (task && s.generationClaims.has(task.id)) throw new Error(t('该任务正在提交生成，请等待，不能重复提交'));
    if (task) s.generationClaims.add(task.id);
    try {
      const out = await perform();
      if (out) {
        await this.traceOutputs(s, out, runId);
        if (task) await this.bindTaskOutputs(s, task.id, out);
      }
      return out;
    } finally {
      if (task) s.generationClaims.delete(task.id);
    }
  }

  private async bindTaskOutputs(s: Session, id: string, out: ToolOutput) {
    if (out.approval || !out.items?.length) return;
    await this.context(s).harness!.updateGraph({ action: 'outputs', revision: s.taskGraph.revision, id, outputs: out.items });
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

  private traceUsage(message: AssistantMessage) {
    return {
      tokens: paidTokens(message.usage),
      cost: message.usage?.cost?.total ?? 0,
      inputTokens: message.usage?.input ?? 0,
      outputTokens: message.usage?.output ?? 0,
      cacheReadTokens: message.usage?.cacheRead ?? 0,
      cacheWriteTokens: message.usage?.cacheWrite ?? 0,
    };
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
      await this.manageContext(s);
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
    }
  }

  /**
   * Long conversations cost more on every request. Measured by the last request's context: past `clearAt`,
   * old tool results and long tool arguments go first (no model call, and they can be read again); past
   * `compactAt`, the early conversation is condensed into a summary. Either one makes the next request
   * rebuild the cache, so each happens rarely and in one go.
   */
  private async manageContext(s: Session, protectIds?: ReadonlySet<string>) {
    if (!this.model) return;
    const lastAssistant = s.agent.state.messages.findLast((m) => m.role === 'assistant') as AssistantMessage | undefined;
    const hitError = lastAssistant?.stopReason === 'error';
    if (s.contextStale && !hitError) return;
    const prior = !s.contextStale ? lastUsageSize(s.agent.state.messages) : undefined;
    const size = hitError ? Math.max(prior ?? 0, estimateSessionSize(s)) : prior;
    if (size === undefined) return;
    if (size >= this.compactAt) {
      const compacted = await this.compact(s, KEEP_TURNS);
      if (compacted !== 'done') await this.clearOld(s, protectIds);
    } else if (size >= this.modelRuntime.clearAt) {
      await this.clearOld(s, protectIds);
    }
  }

  /** Clears old tool use when that frees enough to be worth a cache rebuild. */
  private async clearOld(s: Session, protectIds?: ReadonlySet<string>) {
    const { messages, freed, cleared } = clearOldToolUse(s.agent.state.messages, KEEP_RESULTS, protectIds);
    if (freed < CLEAR_WORTH) return;
    s.agent.state.messages = messages;
    s.contextStale = true;
    this.emit({ projectId: s.projectId, context: null });
    this.event(s, t('已清掉 {n} 处较早的工具结果，上下文少了 {chars} 字', { n: cleared, chars: freed }));
    await this.save(s);
  }

  /**
   * Condenses everything before the last `keep` user turns into a summary, with what the user typed carried
   * along word for word; `focus`: what the user asked to keep in particular. The panel keeps the old rows.
   * `short`: too little to condense yet.
   */
  private async compact(s: Session, keep: number, focus?: string): Promise<'done' | 'short' | 'failed'> {
    const messages = s.agent.state.messages;
    const turns = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
    const model = this.modelRuntime.summaryModel;
    if (!model || turns.length <= keep) return 'short';
    const modelName = `${model.provider}/${model.id}`;
    const cut = turns[turns.length - keep];
    const early = messages.slice(0, cut);
    const old = early.filter((m) => m.role !== 'system');
    if (old.length < 4) return 'short';
    this.event(s, focus === undefined ? t('对话比较长了，正在把较早的部分整理成摘要…') : t('正在把较早的对话整理成摘要…'));
    // In characters: Chinese runs about a token each, so this fits even a small window.
    const transcript = transcriptText(old, Math.min(120_000, Math.floor((model.contextWindow || Infinity) * 0.6)));
    const memory = await this.memoryText(s.projectId);
    s.controller?.reserve('modelCalls');
    const reply = await this.modelRuntime.models.completeSimple(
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
      .map((c) => (c.type === 'text' ? c.text : ''))
      .join('')
      .trim();
    this.addUsage(s, reply);
    this.recordTrace(s, { type: 'model', tool: 'condense', model: modelName, ...this.traceUsage(reply), ok: !['aborted', 'error'].includes(reply.stopReason) });
    const summary = text.replace(MEMORY_UPDATES, '').trim();
    if (reply.stopReason === 'error' || !summary) {
      this.event(s, t('整理摘要没成功，先保持原样'));
      return 'failed';
    }
    // Lasting things the conversation settled, which the assistant did not write down while working.
    const updates = readMemoryUpdates(text);
    if (updates.malformed) this.event(s, t('整理摘要里的记忆部分格式不对，这次没有自动写入'));
    const { done, refused } = await this.memory.apply(s.projectId, updates.ops, await this.seriesOf(s.projectId), { kind: 'condense' });
    if (done.length) {
      this.memoryVersion++;
      this.event(s, t('整理时记下了 {n} 处记忆：{list}', { n: done.length, list: done.join(t('；')) }));
    }
    if (refused.length) this.event(s, t('整理时有 {n} 处记忆没有写入：{list}', { n: refused.length, list: refused.join(t('；')) }));
    const state = await buildStateNote(this.deps, s, old, this.opts.profile);
    const condensed: UserMessage = { role: 'user', content: summaryMessage(state ? `${summary}\n\n${state}` : summary, userWords(old)), timestamp: Date.now() };
    // Condensed messages cannot be gone back to: their messages are no longer there.
    s.archived = [...s.archived, ...entriesOf(old, s, this.labels).map((e) => (e.kind === 'user' ? { ...e, rewind: undefined } : e))];
    for (const m of old) if (m.role === 'user') delete s.checkpoints[m.timestamp];
    // The cache starts over from here anyway: the leading system message (the instructions, with the tools)
    // gets the memory as it is now.
    const systems = early.filter((m) => m.role === 'system');
    const prompt = await this.promptFor(s);
    const head = systems[0] === messages[0] ? [{ ...systems[0], content: prompt } as AgentMessage, ...systems.slice(1)] : systems;
    s.agent.state.messages = [...head, condensed, ...messages.slice(cut)];
    s.contextStale = true;
    this.emit({ projectId: s.projectId, entry: userEntry(condensed), context: null });
    await this.save(s);
    return 'done';
  }

  /**
   * The user asked to condense now: everything before their last message, keeping `focus` in particular.
   * Messages sent meanwhile wait, then start a run.
   */
  async condense(projectId: string, focus?: string) {
    const s = await this.session(projectId);
    if (!this.status.ready) throw new RequestError(this.status.reason ?? t('画布助手还没有配置好'));
    if (s.running) throw new RequestError(t('助手正在工作，等它停下来再整理'));
    s.running = true;
    const controller = new RunController(`condense-${nanoid(8)}`, this.runLimits);
    s.controller = controller;
    this.emit({ projectId, running: true });
    let result: 'done' | 'short' | 'failed' = 'failed';
    try {
      result = await this.compact(s, 1, focus?.trim().slice(0, 500) ?? '');
    } finally {
      await this.traceStore.flush().catch((error) => console.error('agent: could not flush condense trace', error));
      controller.finish(result !== 'failed');
      const queued = drainQueued(s.agent);
      if (queued.length) {
        s.done = this.run(s, queued);
      } else {
        s.running = false;
        this.emit({ projectId, running: false, usage: s.usage, execution: this.executionOf(s) });
      }
    }
    if (result === 'short') throw new RequestError(t('对话还很短，没有可以整理的较早部分'));
    if (result === 'failed') throw new RequestError(t('整理摘要没成功，先保持原样'));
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
          this.recordTrace(s, { type: 'model', ...this.traceUsage(e.message), response: e.message.content.filter((c) => c.type === 'text').map((c) => c.text).join(''), ...(e.message.errorMessage ? { error: traceError(e.message.errorMessage) } : {}), ok: !['aborted', 'error'].includes(e.message.stopReason) });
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
