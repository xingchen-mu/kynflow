import { create } from 'zustand';
import { builtinCommand, expandCommand, parseCommand } from '../../shared/commands';
import { viewportCenter } from '../../shared/geometry';
import type {
  AgentCommand,
  AgentContext,
  AgentEntry,
  AgentEventData,
  AgentExtension,
  AgentSessionInfo,
  AgentSkillInfo,
  AgentStatus,
  AgentTaskGraph,
  AgentTodo,
  AgentUsage,
  AgentView,
} from '../../shared/types';
import { revealItems } from '../canvas/view';
import { t } from '../i18n';
import { api } from '../lib/api';
import { savePending } from '../projects/sync';
import { toast, useStore } from '../store';

export const WIDTH_KEY = 'kynflow:agent-width';
const SOURCE_KEY = 'kynflow:agent-source';

export type AgentSource = 'builtin' | 'extensions';

export const SOURCES: { id: AgentSource; label: string }[] = [
  { id: 'builtin', label: t('内置助手') },
  { id: 'extensions', label: t('外部智能体') },
];

function savedSource(): AgentSource {
  // Older builds had one tab per external assistant; they all live in the extension list now.
  return localStorage.getItem(SOURCE_KEY) === 'builtin' || !localStorage.getItem(SOURCE_KEY) ? 'builtin' : 'extensions';
}

export function setSource(source: AgentSource) {
  useAgent.setState({ source });
  localStorage.setItem(SOURCE_KEY, source);
}

/** Tools whose results are new board items worth bringing into view. */
const CREATES = new Set(['generate_image', 'generate_video', 'run_workflow']);

export interface AgentState {
  open: boolean;
  source: AgentSource;
  status: AgentStatus | null;
  /** Board the conversation belongs to. */
  projectId: string | null;
  entries: AgentEntry[];
  running: boolean;
  usage: AgentUsage;
  draft: string;
  todos: AgentTodo[];
  taskGraph: AgentTaskGraph | null;
  execution: AgentView['execution'] | null;
  /** Plan mode: the assistant reads and proposes until a plan is accepted. */
  plan: boolean;
  context: AgentContext | null;
  /** The user's saved /commands. */
  commands: AgentCommand[];
  /** Built-in and user-created creative skills. */
  skills: AgentSkillInfo[];
  /** Skill ids explicitly mounted for the next message (up to 3). */
  pickedSkills: string[];
  /** Outside assistants detected on this machine, null until loaded. */
  extensions: AgentExtension[] | null;
  extensionsLoading: boolean;
  /** The "condense now" bar: what to keep in particular, and whether it is running. */
  condense: { focus: string; busy: boolean } | null;
  /** The conversation the panel is showing. */
  sessionId: string;
  /** The board's other conversations, newest first. */
  sessions: AgentSessionInfo[];
}

export const useAgent = create<AgentState>(() => ({
  open: true,
  source: savedSource(),
  status: null,
  projectId: null,
  entries: [],
  running: false,
  usage: { tokens: 0, cost: 0 },
  draft: '',
  todos: [],
  taskGraph: null,
  execution: null,
  plan: false,
  context: null,
  commands: [],
  skills: [],
  pickedSkills: [],
  extensions: null,
  extensionsLoading: false,
  condense: null,
  sessionId: '',
  sessions: [],
}));

export function toggleAgent(open = !useAgent.getState().open) {
  useAgent.setState({ open });
}

/** Opens the panel with a replication brief ready to send; selected items go along as the references. */
export function startReplication() {
  toggleAgent(true);
  useAgent.setState({
    draft: t('帮我复刻这条爆款内容：先读 viral_replication 手册，再按里面的步骤拆解我选的参考素材。拆解、一致性锁和分段方案先给我看，确认后再出图、再生成视频。'),
  });
}

/** Loads the open board's conversation (on opening the panel, switching boards and reconnecting). */
export async function refreshAgent() {
  const projectId = useStore.getState().projectId;
  if (!projectId || !useAgent.getState().open) return;
  try {
    const [status, view, list] = await Promise.all([api.agentStatus(), api.agent(projectId), api.agentSessions(projectId)]);
    if (useStore.getState().projectId !== projectId) return;
    useAgent.setState({
      status,
      projectId,
      entries: view.entries,
      running: view.running,
      usage: view.usage,
      todos: view.todos,
      taskGraph: view.taskGraph ?? null,
      execution: view.execution ?? null,
      plan: view.plan,
      context: view.context,
      sessionId: view.sessionId,
      sessions: list.sessions,
    });
  } catch (err) {
    useAgent.setState({
      status: { ready: false, model: '', vision: false, reason: (err as Error).message },
      projectId,
      entries: [],
      running: false,
      usage: { tokens: 0, cost: 0 },
      todos: [],
      taskGraph: null,
      execution: null,
      plan: false,
      context: null,
      sessionId: '',
      sessions: [],
    });
  }
}

export async function loadCommands() {
  try {
    useAgent.setState({ commands: await api.agentCommands() });
  } catch {
    /* server offline */
  }
}

export async function loadSkills() {
  try {
    const skills = await api.agentSkills();
    const known = new Set(skills.map((s) => s.id));
    useAgent.setState((s) => ({
      skills,
      pickedSkills: s.pickedSkills.filter((id) => known.has(id)),
    }));
  } catch {
    /* server offline */
  }
}

/** Re-scans this machine for installed assistants and their MCP config. */
export async function loadExtensions() {
  useAgent.setState({ extensionsLoading: true });
  try {
    useAgent.setState({ extensions: await api.agentExtensions(), extensionsLoading: false });
  } catch (err) {
    useAgent.setState({ extensions: [], extensionsLoading: false });
    toast(t('检测本机助手失败：{message}', { message: (err as Error).message }), 'error');
  }
}

export function onAgentEvent(e: AgentEventData) {
  const s = useAgent.getState();
  if (e.projectId !== s.projectId) return;
  if (e.reset) {
    useAgent.setState({
      entries: [],
      running: false,
      usage: { tokens: 0, cost: 0 },
      todos: [],
      taskGraph: null,
      execution: null,
      plan: false,
      context: null,
      pickedSkills: [],
      ...(e.sessionId ? { sessionId: e.sessionId } : {}),
    });
    void refreshAgent();
    return;
  }
  const patch: Partial<AgentState> = {};
  if (e.running !== undefined) patch.running = e.running;
  if (e.usage) patch.usage = e.usage;
  if (e.todos) patch.todos = e.todos;
  if (e.taskGraph) patch.taskGraph = e.taskGraph;
  if (e.execution !== undefined) patch.execution = e.execution;
  if (e.plan !== undefined) patch.plan = e.plan;
  if (e.context !== undefined) patch.context = e.context;
  const entry = e.entry;
  if (entry) {
    const i = s.entries.findIndex((x) => x.id === entry.id);
    patch.entries = i >= 0 ? s.entries.map((x, j) => (j === i ? entry : x)) : [...s.entries, entry];
    if (entry.kind === 'tool' && entry.status === 'done' && entry.items?.length && CREATES.has(entry.tool)) void revealItems(entry.items);
  }
  useAgent.setState(patch);
}

/** Sends the input, running it first when it is a /command. */
export async function send() {
  const { draft, commands, plan } = useAgent.getState();
  const text = draft.trim();
  const command = parseCommand(text);
  if (command) {
    const builtin = builtinCommand(command.name);
    if (builtin) {
      useAgent.setState({ draft: '' });
      if (builtin === 'new') return newSession();
      if (builtin === 'condense') return condenseNow(command.rest);
      if (builtin === 'handoff') return handoffNow(command.rest);
      // /plan alone switches it; with words after it, switches it on and sends them.
      await setPlan(command.rest ? true : !plan);
      return command.rest ? sendText(command.rest) : undefined;
    }
    const own = commands.find((c) => c.name.toLowerCase() === command.name.toLowerCase());
    if (own) return sendText(expandCommand(own, command.rest));
  }
  return sendText(text);
}

export async function sendText(text: string) {
  const { projectId, selection, viewport, screen } = useStore.getState();
  if (!text || !projectId) return;
  const picked = useAgent.getState().pickedSkills;
  useAgent.setState({ draft: '', pickedSkills: [] });
  try {
    // The agent reads the board from the server: let it see what was just added or moved.
    await savePending();
    await api.sendAgent(projectId, {
      text,
      selection,
      view: viewportCenter(viewport, screen.w, screen.h - 160),
      ...(picked.length ? { skills: picked } : {}),
    });
  } catch (err) {
    toast((err as Error).message, 'error');
    useAgent.setState((s) => ({
      ...(!s.draft ? { draft: text } : {}),
      ...(picked.length && !s.pickedSkills.length ? { pickedSkills: picked } : {}),
    }));
  }
}

export async function stop() {
  const { projectId } = useAgent.getState();
  if (projectId) await api.abortAgent(projectId).catch((err) => toast((err as Error).message, 'error'));
}

/** Gives a conversation a name; Enter saves it in the history list. */
export async function renameSession(sessionId: string, title: string): Promise<boolean> {
  const { projectId } = useAgent.getState();
  if (!projectId || !title.trim()) return false;
  try {
    await api.renameAgentSession(projectId, sessionId, title.trim());
    await refreshAgent();
    return true;
  } catch (err) {
    toast((err as Error).message, 'error');
    return false;
  }
}

/** Deletes a conversation. Deleting the open one starts a new empty conversation. */
export async function deleteSession(sessionId: string): Promise<void> {
  const { projectId } = useAgent.getState();
  if (!projectId || !confirm(t('删除这段对话？'))) return;
  try {
    await api.deleteAgentSession(projectId, sessionId);
    await refreshAgent();
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

/** Starts a new conversation; the current one stays in the board's history. */
export async function newSession() {
  const { projectId, running } = useAgent.getState();
  if (!projectId || running) return;
  try {
    await api.newAgentSession(projectId);
    await refreshAgent();
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

/** Opens one of the board's past conversations and continues it. */
export async function openSession(sessionId: string): Promise<boolean> {
  const { projectId, sessionId: current, running } = useAgent.getState();
  if (!projectId || running || !sessionId || sessionId === current) return false;
  try {
    await api.openAgentSession(projectId, sessionId);
    await refreshAgent();
    return true;
  } catch (err) {
    toast((err as Error).message, 'error');
    return false;
  }
}

export async function setPlan(on: boolean) {
  const { projectId } = useAgent.getState();
  if (!projectId) return;
  try {
    await api.setAgentPlan(projectId, on);
    useAgent.setState({ plan: on });
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

/** Condenses the earlier conversation now, keeping `focus` in particular. */
export async function condenseNow(focus: string) {
  const { projectId } = useAgent.getState();
  if (!projectId) return;
  useAgent.setState({ condense: { focus, busy: true } });
  try {
    await api.condenseAgent(projectId, focus);
    await refreshAgent();
    useAgent.setState({ condense: null });
  } catch (err) {
    toast((err as Error).message, 'error');
    useAgent.setState((s) => ({ condense: s.condense ? { ...s.condense, busy: false } : null }));
  }
}

/** Stage-boundary lossless context reset & handoff into the next stage. */
export async function handoffNow(nextStage?: string) {
  const { projectId, running } = useAgent.getState();
  if (!projectId || running) return;
  try {
    await api.handoffAgent(projectId, nextStage?.trim() || undefined);
    await refreshAgent();
    toast(t('已完成阶段交接并重置上下文'), 'success');
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

/** Board and conversation back to just before a message, which comes back into the input to edit. */
export async function rewind(id: string) {
  const { projectId } = useAgent.getState();
  if (!projectId) return;
  if (!confirm(t('回到发这条消息之前？画布和对话都会恢复到那时：之后的改动都会撤掉（包括你自己做的），还在生成的任务会取消，花掉的费用不会退。现在的画布会先存一个快照，后悔了可以在「项目快照」里恢复。'))) return;
  try {
    const { text } = await api.rewindAgent(projectId, id);
    await refreshAgent();
    useAgent.setState({ draft: text });
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

export async function answerQuestion(id: string, answer: string) {
  const { projectId } = useAgent.getState();
  if (!projectId) return;
  try {
    await savePending();
    await api.answerAgent(projectId, id, answer);
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}
