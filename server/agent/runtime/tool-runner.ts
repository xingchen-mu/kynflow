import { access } from 'node:fs/promises';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  type ImageContent,
  type TSchema,
  type ToolResultMessage,
  Type,
} from '@earendil-works/pi-ai';
import type {
  AgentEventData,
  AgentHarnessProfile,
  AgentTask,
  AgentTaskGraph,
  AgentTraceEvent,
  AgentView,
  CanvasItem,
  Project,
  Task,
  VisualCritique,
} from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { RequestError } from '../../workflows/index.ts';
import { type CanvasDeps, readBoard } from '../board.ts';
import type { ExperienceStore } from '../experience.ts';
import { type MemoryStore, describeMemory } from '../memory.ts';
import { rankWorkflows } from '../router.ts';
import type { SkillEngine } from '../skills.ts';
import { changeTaskGraph, visualCriterionPass } from '../task-graph.ts';
import { ToolExecutionError, toolFailure } from '../tool-errors.ts';
import { toolSignal } from '../tool-policy.ts';
import type { CanvasTool, CritiqueRequest, Json, ToolContext, ToolOutput } from '../tools/types.ts';
import { traceError, traceValue } from '../trace/redact.ts';
import { defaultValidators } from '../verification.ts';
import { CRITIC_PROMPT, STRUCTURED_CRITIC_PROMPT, parseCritique, parseStructuredCritique } from '../visual-critic.ts';
import { compactError, editPrompts, resultEntry, traceUsage } from './messages.ts';
import type { ModelRuntime } from './models.ts';
import { RunController, type RunLimits } from './run-controller.ts';
import type { AgentSubmissions } from './submissions.ts';
import {
  ACTIVE,
  AGENT_APPROVAL,
  GENERATES,
  MAX_ERROR_CHARS,
  REPEATABLE,
  SAME_CALL_LIMIT,
  type Session,
  type ToolDetails,
} from './types.ts';

export interface ToolRunnerDeps {
  deps: CanvasDeps;
  profile?: AgentHarnessProfile;
  enhancement?: 'legacy' | 'targeted';
  modelRuntime: ModelRuntime;
  memory: () => MemoryStore;
  skills: SkillEngine;
  experience: ExperienceStore;
  labels: Map<string, CanvasTool>;
  submissions: AgentSubmissions;
  runLimits: RunLimits;
  sessionGenerationLimit: number;
  bumpMemoryVersion: () => void;
  availableToolNames: () => string[];
  seriesOf: (projectId: string) => Promise<string | undefined>;
  openSession: (projectId: string) => Promise<Session>;
  watch: (s: Session, what: string, items: CanvasItem[]) => void;
  unwatch: (s: Session, ids: string[]) => void;
  syncGraph: (s: Session, emitIfChanged?: boolean) => Promise<Project>;
  emitTaskGraph: (s: Session, items: CanvasItem[], onlyIfChanged?: boolean) => AgentTaskGraph;
  executionOf: (s: Session) => NonNullable<AgentView['execution']>;
  checkRunBudget: (s: Session) => void;
  addUsage: (s: Session, m: AssistantMessage) => void;
  recordTrace: (s: Session, event: Omit<AgentTraceEvent, 'id' | 'runId' | 'at'>, runId?: string) => void;
  traceGeneration: (s: Session, task: Task) => void;
  emit: (e: AgentEventData) => void;
  save: (s: Session) => Promise<void>;
  wake: (s: Session, text: string, sourceRunId?: string) => void;
  sendAnswer: (projectId: string, text: string) => Promise<void>;
}

export class ToolRunner {
  constructor(private readonly c: ToolRunnerDeps) {}

  async validateTask(s: Session, id: string) {
    const task = s.taskGraph.tasks.find((item) => item.id === id);
    if (!task) throw new ToolExecutionError('INVALID_ARGUMENT', '任务不存在');
    const board = await readBoard(this.c.deps, s.projectId);
    const results = await defaultValidators((target, criterion, items) => visualCriterionPass(target, criterion, items, this.c.enhancement === 'legacy')).validate(task, board.items, async (item) => {
      if (item.kind === 'text' || item.kind === 'prompt') return Boolean(item.text?.trim());
      const asset = item.asset && this.c.deps.assets.get(item.asset.id);
      if (!asset) return false;
      await access(this.c.deps.assets.path(asset));
      return true;
    });
    this.c.recordTrace(s, { type: 'validation', taskId: task.id, ok: results.every((result) => result.verdict === 'pass'), result: traceValue(results) });
    return results;
  }

  /** Separate request with images and criteria only: no creator dialogue or executable tools. */
  async critique(s: Session, request: CritiqueRequest, signal?: AbortSignal): Promise<VisualCritique> {
    const critic = this.c.modelRuntime.criticModel;
    if (!critic) throw new Error('独立视觉审查需要支持图片输入的模型');
    const criticName = `${critic.provider}/${critic.id}`;
    this.c.checkRunBudget(s);
    s.controller?.reserve('modelCalls');
    const structured = this.c.enhancement !== 'legacy';
    if (structured && !request.criteria?.length) throw new Error('独立审查需要逐条验收标准');
    const reply = await this.c.modelRuntime.models.completeSimple(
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
    this.c.addUsage(s, reply);
    this.c.recordTrace(s, {
      type: 'model',
      tool: 'visual_critic',
      model: criticName,
      ...traceUsage(reply),
      ok: !['error', 'aborted', 'length'].includes(reply.stopReason),
      ...(['error', 'aborted', 'length'].includes(reply.stopReason) ? { error: traceError(reply.errorMessage ?? `Critic ${reply.stopReason}`) } : {}),
    });
    this.c.emit({ projectId: s.projectId, usage: s.usage });
    if (['error', 'aborted', 'length'].includes(reply.stopReason)) throw new Error('独立审查未完成，本次没有记录通过结论');
    const text = reply.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    return structured ? parseStructuredCritique(text, { ...request, criteria: request.criteria!, model: criticName }) : parseCritique(text, { ...request, model: criticName });
  }

  /** Isolated multimodal analysis request: consumes raw images in a clean context and returns concise text. */
  async analyzeMedia(s: Session, request: { prompt: string; images: { data: string; mimeType: string }[] }, signal?: AbortSignal): Promise<string> {
    const analyst = this.c.modelRuntime.criticModel;
    if (!analyst) throw new Error('隔离画面分析需要支持图片输入的模型');
    const analystName = `${analyst.provider}/${analyst.id}`;
    this.c.checkRunBudget(s);
    s.controller?.reserve('modelCalls');
    const reply = await this.c.modelRuntime.models.completeSimple(
      analyst,
      {
        systemPrompt: '你是多模态素材分析员。仅依据输入图片与音视频时间轴客观拆解画面构图、人物特征、动作节奏、机位与台词/声音线索，给出简洁、结构化、可直接用于创作或分镜的中文摘要，不编造未看见的内容。',
        messages: [
          {
            role: 'user',
            timestamp: Date.now(),
            content: [
              { type: 'text', text: request.prompt },
              ...request.images.map((image): ImageContent => ({ type: 'image', ...image })),
            ],
          },
        ],
      },
      { signal: AbortSignal.any([...(signal ? [signal] : []), ...(s.controller ? [s.controller.signal] : []), AbortSignal.timeout(60000)]), maxTokens: 3000 },
    );
    this.c.addUsage(s, reply);
    this.c.recordTrace(s, {
      type: 'model',
      tool: 'analyze_media',
      model: analystName,
      ...traceUsage(reply),
      ok: !['error', 'aborted', 'length'].includes(reply.stopReason),
      ...(['error', 'aborted', 'length'].includes(reply.stopReason) ? { error: traceError(reply.errorMessage ?? `Analyze ${reply.stopReason}`) } : {}),
    });
    this.c.emit({ projectId: s.projectId, usage: s.usage });
    if (['error', 'aborted', 'length'].includes(reply.stopReason)) throw new Error('画面分析未完成');
    return reply.content.map((part) => (part.type === 'text' ? part.text : '')).join('').trim();
  }

  /** What a tool call can reach: the board, the user's view, progress and finish notices. */
  createContext(s: Session, extra: Partial<ToolContext> = {}): ToolContext {
    return {
      projectId: s.projectId,
      view: s.view,
      interrupt: s.interrupt.signal,
      ...(this.c.profile !== 'baseline'
        ? { workflowRanks: async (pool: Parameters<typeof rankWorkflows>[0]) => rankWorkflows(pool, this.c.deps.tasks.list(), await this.c.experience.list()) }
        : {}),
      harness: {
        enhancement: this.c.enhancement ?? 'targeted',
        sessionId: s.sessionId,
        graph: () => structuredClone(s.taskGraph),
        updateGraph: async (action) => {
          const board = await readBoard(this.c.deps, s.projectId);
          if (action.action === 'start' && this.c.deps.tasks.list().some((task) => ACTIVE.has(task.status) && task.agentOwner?.projectId === s.projectId && task.agentOwner.sessionId === s.sessionId && task.agentOwner.graphTaskId === action.id)) throw new ToolExecutionError('SUBMISSION_UNCONFIRMED', '该任务仍有已提交的 GPU 工作；先检查或取消，不能另开尝试重复生成');
          const validOutputs = new Set(s.taskGraph.tasks.flatMap((t) => t.outputs));
          const expired = new Set(s.taskGraph.tasks.flatMap((t) => t.previousOutputs ?? []).filter((id) => !validOutputs.has(id)));
          if (action.action === 'start' && s.taskGraph.tasks.find((t) => t.id === action.id)?.inputs.some((id) => expired.has(id))) throw new Error('任务输入引用了已失效的旧输出，先 plan 更新为上游当前输出');
          const validation = action.action === 'complete' ? await this.validateTask(s, action.id) : undefined;
          const next = changeTaskGraph(s.taskGraph, action, board.items, this.c.enhancement === 'legacy', validation);
          s.taskGraph = next;
          await this.c.save(s);
          this.c.emitTaskGraph(s, board.items);
          if (action.action === 'complete' || action.action === 'fail') {
            const task = next.tasks.find((item) => item.id === action.id)!;
            await this.c.experience.candidate(
              s.projectId,
              s.sessionId,
              task,
              board.items,
              s.runId,
              this.c.modelRuntime.modelName,
              s.trace.filter((event) => event.runId === s.runId && event.type === 'tool_end' && event.ok).map((event) => event.tool ?? ''),
              this.c.deps.tasks.list(board.items.filter((item) => task.outputs.includes(item.id) && item.taskId).map((item) => item.taskId!)).map((item) => item.workflowVersion).filter(Boolean).sort().join('/') || undefined,
            );
          }
          return structuredClone(next);
        },
        activateSkill: async (id) => {
          await this.c.skills.compose([id], this.c.availableToolNames());
          const scope = s.taskGraph.tasks.find((task) => ['running', 'reviewing', 'ready'].includes(task.status))?.id;
          s.activeSkills = [...(s.activeSkillsScope === scope ? s.activeSkills : []).filter((x) => x !== id), id].slice(-3);
          s.activeSkillsScope = scope;
          await this.c.save(s);
        },
        validateTask: (id) => this.validateTask(s, id),
        critique: (request, signal) => this.critique(s, request, signal),
        analyzeMedia: (request, signal) => this.analyzeMedia(s, request, signal),
      },
      notify: (what, items) => this.c.watch(s, what, items),
      seen: (ids) => this.c.unwatch(s, ids),
      todos: (list) => {
        s.todos = list;
        this.c.emit({ projectId: s.projectId, todos: list });
      },
      remember: async (ops) => {
        const result = await this.c.memory().apply(s.projectId, ops, await this.c.seriesOf(s.projectId), { kind: 'chat' });
        // The system prompt keeps the memory it opened with (for the cache); the next message carries the
        // fresh block, so the model does not keep working from entries it just replaced.
        if (result.done.length) {
          this.c.bumpMemoryVersion();
          s.memoryNotice = true;
        }
        return result;
      },
      rememberEntity: async (ops) => {
        const result = await this.c.memory().applyEntities(s.projectId, ops, await this.c.seriesOf(s.projectId));
        if (result.done.length) {
          this.c.bumpMemoryVersion();
          s.memoryNotice = true;
        }
        return result;
      },
      searchMemory: async (query) => this.c.memory().search(s.projectId, query, await this.c.seriesOf(s.projectId)),
      readMemory: async (id) => {
        const detail = await this.c.memory().detail(s.projectId, id, await this.c.seriesOf(s.projectId));
        return detail ? describeMemory(detail) : undefined;
      },
      ...extra,
    };
  }

  /** The user's answer to work a tool held for approval; `prompts`: the card's prompts as the user left them. */
  async approve(projectId: string, id: string, ok: boolean, prompts?: string[]) {
    const s = await this.c.openSession(projectId);
    const result = s.agent.state.messages.find((m) => m.role === 'toolResult' && m.toolCallId === id) as ToolResultMessage | undefined;
    const details = result?.details as ToolDetails | undefined;
    const approval = details?.approval;
    if (!result || !details || !approval) throw new RequestError(t('找不到这个确认请求'));
    if (approval.state !== 'pending') throw new RequestError(t('这个请求已经处理过了'));
    const tool = this.c.labels.get(result.toolName);
    const ownerRun = s.trace.find((event) => event.type === 'tool_start' && event.callId === id)?.runId;
    const show = () => this.c.emit({ projectId, entry: resultEntry(this.c.labels, id, result.toolName, result, Date.now()) });
    if (!ok) {
      this.c.recordTrace(s, { type: 'approval', tool: result.toolName, callId: id, ok: false, result: { decision: 'rejected' } }, ownerRun);
      approval.state = 'rejected';
      details.summary = t('没有确认');
      show();
      const binding = details.taskBinding;
      const task = binding && s.taskGraph.tasks.find((item) => item.id === binding.id && item.attempts === binding.attempt && item.status === 'running');
      if (task) await this.createContext(s).harness!.updateGraph({ action: 'fail', revision: s.taskGraph.revision, id: task.id, error: '用户拒绝了生成确认，请先调整方案' });
      await this.c.save(s);
      this.c.wake(s, t('用户没有确认「{title}」，这一步没有执行。\n先别接着做，问问用户想怎么调整。', { title: approval.title }));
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
    const approvalController = new RunController(`approval-${id}`, this.c.runLimits);
    s.approvalControllers.add(approvalController);
    try {
      if (GENERATES.has(result.toolName)) await this.c.syncGraph(s);
      const bound = details.taskBinding ? this.generationTask(s, details.taskBinding.id) : undefined;
      if (details.taskBinding && bound?.attempts !== details.taskBinding.attempt) throw new Error(t('此确认卡属于较早的任务尝试，不能执行；请按最新任务图重新提交'));
      const payload = approval.payload as Json;
      const operation = payload && typeof payload === 'object' && !Array.isArray(payload) && payload[AGENT_APPROVAL] === true ? payload : undefined;
      const edited = approval.prompts && prompts ? editPrompts((operation?.args ?? payload) as Json, approval.prompts, prompts) : [];
      const executionSignal = toolSignal(tool, [approvalController.signal]);
      const execute = async () => tool.approve
        ? await tool.approve(payload, this.createContext(s, { signal: executionSignal }))
        : operation
          ? await tool.run(operation.args as Record<string, unknown>, this.createContext(s, { signal: executionSignal }))
          : undefined;
      const perform = () => this.withSubmissionScope(s, bound, id, approvalController, ownerRun, execute, executionSignal);
      const out = GENERATES.has(result.toolName) ? await this.submitGeneration(s, bound, perform, ownerRun) : await perform();
      if (!out) throw new RequestError(t('这个请求已经不能执行了'));
      this.c.recordTrace(s, { type: 'approval', tool: result.toolName, callId: id, ok: true, items: out.items, result: traceValue({ decision: 'accepted', summary: out.summary }) }, ownerRun);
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
        await this.c.save(s);
      } finally {
        s.approvalControllers.delete(approvalController);
        approvalController.finish(approvalCompleted);
      }
    }
    if (accepted && !approvalController.signal.aborted) {
      s.plan = false;
      s.planOff = false;
      this.c.emit({ projectId, plan: false });
      await this.c.save(s);
      this.c.wake(
        s,
        this.c.profile !== 'baseline'
          ? t('用户确认了方案，计划模式已关闭。\n按方案开始做；多步依赖任务用 update_task_graph 建立并推进任务图即可（简单步骤可用 update_todos）。')
          : t('用户确认了方案，计划模式已关闭。\n按方案开始做；步骤多就先用 update_todos 列出来。'),
      );
    }
  }

  /** Questions the user wrote past instead of answering: no longer open. */
  skipQuestions(s: Session) {
    for (const m of s.agent.state.messages) {
      if (m.role !== 'toolResult') continue;
      const question = (m.details as ToolDetails | undefined)?.question;
      if (question?.state !== 'pending') continue;
      question.state = 'skipped';
      this.c.emit({ projectId: s.projectId, entry: resultEntry(this.c.labels, m.toolCallId, m.toolName, m as ToolResultMessage, Date.now()) });
    }
  }

  /** The user picked (or wrote) an answer to a question card: it goes to the assistant as their message. */
  async answer(projectId: string, id: string, answer: string) {
    const s = await this.c.openSession(projectId);
    const result = s.agent.state.messages.find((m) => m.role === 'toolResult' && m.toolCallId === id) as ToolResultMessage | undefined;
    const question = (result?.details as ToolDetails | undefined)?.question;
    if (!result || !question) throw new RequestError(t('找不到这个问题'));
    if (question.state === 'answered') throw new RequestError(t('这个问题已经回答过了'));
    const text = answer.trim().slice(0, 2000);
    if (!text) throw new RequestError(t('请输入内容'));
    question.state = 'answered';
    question.answer = text;
    this.c.emit({ projectId, entry: resultEntry(this.c.labels, id, result.toolName, result, Date.now()) });
    await this.c.sendAnswer(projectId, t('回答「{question}」：{answer}', { question: question.text, answer: text }));
  }

  wrapTool(def: CanvasTool, s: Session): AgentTool<TSchema, ToolDetails> {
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
        this.c.checkRunBudget(s);
        s.controller?.reserve('toolCalls');
        if (GENERATES.has(def.name)) await this.c.syncGraph(s);
        const argsObj = (args ?? {}) as Record<string, unknown>;
        const isReadOnlyCall = Boolean(def.readOnly) || (def.name === 'update_task_graph' && argsObj.action === 'read');
        const planAllowed = isReadOnlyCall || (def.name === 'update_task_graph' && argsObj.action === 'plan');
        if (s.plan && !planAllowed) throw new Error(t('现在是计划模式，不能执行「{label}」：先用 present_plan 把方案交给用户确认', { label: t(def.label) }));
        const bound = GENERATES.has(def.name) ? this.generationTask(s, argsObj.task_id) : undefined;
        const taskBinding = bound ? { id: bound.id, attempt: bound.attempts } : undefined;
        // Three times the same call in a row: the answer will not change, so tell the model to move on.
        const call = `${def.name}:${JSON.stringify(args)}`;
        const last = s.calls.slice(-(SAME_CALL_LIMIT - 1));
        if (!REPEATABLE.has(def.name) && last.length === SAME_CALL_LIMIT - 1 && last.every((entry) => entry === call)) {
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
        const review = this.c.modelRuntime.approvalMode !== 'risky' && def.prompts ? def.prompts(args as Record<string, unknown>).filter((p) => p.text.trim()) : [];
        // Tools with their own card (video batches, deleting) already ask, with more to say than this one.
        if (!isReadOnlyCall && !def.approve && (this.c.modelRuntime.approvalMode === 'always' || review.length)) {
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
            this.createContext(s, { signal: executionSignal, progress: (text) => onUpdate?.({ content: [{ type: 'text', text }], details: { summary: text } }) }),
          );
          const perform = () => this.withSubmissionScope(s, bound, _id, s.controller!, s.runId, execute, executionSignal);
          out = GENERATES.has(def.name) ? await this.submitGeneration(s, bound, perform) : await perform();
        } catch (err) {
          s.toolFailures.set(_id, toolFailure(err));
          const message = err instanceof Error ? err.message : String(err);
          if (bound && bound.status === 'running') await this.createContext(s).harness!.updateGraph({ action: 'fail', revision: s.taskGraph.revision, id: bound.id, error: message.slice(0, 1000) || '生成工具执行失败' });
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
      this.c.emit({ projectId: s.projectId, entry: resultEntry(this.c.labels, m.toolCallId, m.toolName, m as ToolResultMessage, Date.now()) });
    }
  }

  private async traceOutputs(s: Session, out: ToolOutput, runId = s.runId) {
    if (!out.items?.length || out.approval) return;
    const board = await readBoard(this.c.deps, s.projectId);
    const items = board.items.filter((i) => out.items!.includes(i.id) && i.taskId);
    const taskIds = items.map((i) => i.taskId!);
    if (taskIds.length) this.c.recordTrace(s, { type: 'generation_queued', items: items.map((i) => i.id), taskIds, retry: items.some((i) => i.retryOf) }, runId);
    for (const task of this.c.deps.tasks.list(taskIds)) if (!ACTIVE.has(task.status)) this.c.traceGeneration(s, task);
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

  private withSubmissionScope<T>(s: Session, task: AgentTask | undefined, callId: string, controller: RunController, runId: string | undefined, perform: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.c.submissions.within(
      {
        controller,
        callId,
        signal,
        owner: { projectId: s.projectId, sessionId: s.sessionId, runId: runId ?? controller.id, ...(task ? { graphTaskId: task.id, attempt: task.attempts } : {}) },
        reserveSessionGeneration: async () => {
          if (s.generationReservations >= this.c.sessionGenerationLimit) throw new ToolExecutionError('BUDGET_EXCEEDED', '本次会话的生成提交预算已用完；请报告已有结果并由用户调整方案');
          s.generationReservations++;
          await this.c.save(s);
          this.c.emit({ projectId: s.projectId, execution: this.c.executionOf(s) });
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
    await this.createContext(s).harness!.updateGraph({ action: 'outputs', revision: s.taskGraph.revision, id, outputs: out.items });
  }
}
