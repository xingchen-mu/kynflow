import { create } from 'zustand';
import type {
  ExtAgentEffort,
  ExtAgentEntry,
  ExtAgentEventData,
  ExtAgentId,
  ExtAgentInfo,
  ExtAgentMode,
  ExtAgentModelOption,
  ExtAgentQuota,
  ExtAgentSessionInfo,
} from '../../shared/types';
import { t } from '../i18n';
import { api } from '../lib/api';
import { savePending } from '../projects/sync';
import { toast, useStore } from '../store';

const AGENT_KEY = 'kynflow:ext-agent-id';
const MODE_KEY = 'kynflow:ext-agent-mode';
const EFFORTS_KEY = 'kynflow:ext-agent-efforts';
const MODEL_KEY = 'kynflow:ext-agent-models';

function savedAgent(): ExtAgentId {
  const v = localStorage.getItem(AGENT_KEY);
  return v === 'codex' || v === 'claude' || v === 'agy' ? v : 'agy';
}

function savedMode(): ExtAgentMode {
  const v = localStorage.getItem(MODE_KEY);
  return v === 'auto' || v === 'acceptEdits' || v === 'plan' || v === 'bypass' ? v : 'auto';
}

function savedEfforts(): Partial<Record<ExtAgentId, ExtAgentEffort>> {
  try {
    return JSON.parse(localStorage.getItem(EFFORTS_KEY) ?? '{}') as Partial<Record<ExtAgentId, ExtAgentEffort>>;
  } catch {
    return {};
  }
}

function savedModels(): Partial<Record<ExtAgentId, string>> {
  try {
    return JSON.parse(localStorage.getItem(MODEL_KEY) ?? '{}') as Partial<Record<ExtAgentId, string>>;
  } catch {
    return {};
  }
}

export interface ExtAgentState {
  agents: ExtAgentInfo[] | null;
  statusLoading: boolean;
  connectingMcp: boolean;
  agentId: ExtAgentId;
  mode: ExtAgentMode;
  efforts: Partial<Record<ExtAgentId, ExtAgentEffort>>;
  models: Partial<Record<ExtAgentId, string>>;
  modelLists: Partial<Record<ExtAgentId, ExtAgentModelOption[]>>;
  modelsLoading: Partial<Record<ExtAgentId, boolean>>;
  quotas: Partial<Record<ExtAgentId, ExtAgentQuota>>;
  quotaLoading: Partial<Record<ExtAgentId, boolean>>;
  projectId: string | null;
  sessionId: string;
  cliSessionId?: string;
  entries: ExtAgentEntry[];
  running: boolean;
  sessions: ExtAgentSessionInfo[];
  loadingView: boolean;
  draft: string;
  historyOpen: boolean;
  setupOpen: boolean;
}

export const useExtAgent = create<ExtAgentState>(() => ({
  agents: null,
  statusLoading: false,
  connectingMcp: false,
  agentId: savedAgent(),
  mode: savedMode(),
  efforts: savedEfforts(),
  models: savedModels(),
  modelLists: {},
  modelsLoading: {},
  quotas: {},
  quotaLoading: {},
  projectId: null,
  sessionId: '',
  cliSessionId: undefined,
  entries: [],
  running: false,
  sessions: [],
  loadingView: false,
  draft: '',
  historyOpen: false,
  setupOpen: false,
}));

export function setExtMode(mode: ExtAgentMode) {
  localStorage.setItem(MODE_KEY, mode);
  useExtAgent.setState({ mode });
}

export function setExtEffort(agentId: ExtAgentId, effort: ExtAgentEffort) {
  const efforts = { ...useExtAgent.getState().efforts, [agentId]: effort };
  localStorage.setItem(EFFORTS_KEY, JSON.stringify(efforts));
  useExtAgent.setState({ efforts });
}

export function setExtModel(agentId: ExtAgentId, model: string) {
  const st = useExtAgent.getState();
  const models = { ...st.models, [agentId]: model };
  localStorage.setItem(MODEL_KEY, JSON.stringify(models));
  const list = st.modelLists[agentId] ?? [];
  const chosen = list.find((m) => m.id === model || Object.values(m.effortVariants ?? {}).includes(model));
  const currentEffort = st.efforts[agentId] ?? 'default';
  if (chosen?.efforts && currentEffort !== 'default' && !chosen.efforts.includes(currentEffort)) {
    const efforts = { ...st.efforts, [agentId]: 'default' };
    localStorage.setItem(EFFORTS_KEY, JSON.stringify(efforts));
    useExtAgent.setState({ models, efforts });
    return;
  }
  useExtAgent.setState({ models });
}

export async function loadExtModels(agentId = useExtAgent.getState().agentId, refresh = false) {
  if (!refresh && useExtAgent.getState().modelLists[agentId]?.length) return;
  useExtAgent.setState((s) => ({ modelsLoading: { ...s.modelsLoading, [agentId]: true } }));
  try {
    const res = await api.extAgentModels(agentId, refresh);
    useExtAgent.setState((s) => ({
      modelLists: { ...s.modelLists, [agentId]: res.models },
      modelsLoading: { ...s.modelsLoading, [agentId]: false },
    }));
    if (res.error && refresh) toast(res.error, 'error');
  } catch (err) {
    useExtAgent.setState((s) => ({ modelsLoading: { ...s.modelsLoading, [agentId]: false } }));
    if (refresh) toast((err as Error).message, 'error');
  }
}

export async function loadExtQuota(agentId = useExtAgent.getState().agentId, refresh = false) {
  if (!refresh && useExtAgent.getState().quotas[agentId]) return;
  useExtAgent.setState((s) => ({ quotaLoading: { ...s.quotaLoading, [agentId]: true } }));
  try {
    const quota = await api.extAgentQuota(agentId, refresh);
    useExtAgent.setState((s) => ({
      quotas: { ...s.quotas, [agentId]: quota },
      quotaLoading: { ...s.quotaLoading, [agentId]: false },
    }));
    if (quota.error && refresh) toast(quota.error, 'error');
  } catch (err) {
    useExtAgent.setState((s) => ({ quotaLoading: { ...s.quotaLoading, [agentId]: false } }));
    if (refresh) toast((err as Error).message, 'error');
  }
}

export async function loadExtStatus(pickInstalled = false) {
  useExtAgent.setState({ statusLoading: true });
  try {
    const agents = await api.extAgentsStatus();
    const current = useExtAgent.getState().agentId;
    const next =
      pickInstalled && !agents.some((a) => a.id === current && a.installed)
        ? (agents.find((a) => a.installed)?.id ?? current)
        : current;
    if (next !== current) localStorage.setItem(AGENT_KEY, next);
    useExtAgent.setState({ agents, statusLoading: false, agentId: next });
    if (next !== current) void refreshExtAgent();
  } catch (err) {
    useExtAgent.setState({ agents: [], statusLoading: false });
    toast(t('检测外部智能体失败：{message}', { message: (err as Error).message }), 'error');
  }
}

export async function refreshExtAgent() {
  const projectId = useStore.getState().projectId;
  const agentId = useExtAgent.getState().agentId;
  if (!projectId) return;
  useExtAgent.setState({ loadingView: true });
  try {
    const view = await api.extAgent(projectId, agentId);
    if (useStore.getState().projectId !== projectId || useExtAgent.getState().agentId !== agentId) return;
    useExtAgent.setState({
      projectId,
      agentId,
      sessionId: view.sessionId,
      cliSessionId: view.cliSessionId,
      entries: view.entries,
      running: view.running,
      sessions: view.sessions,
      loadingView: false,
    });
  } catch (err) {
    useExtAgent.setState({ loadingView: false, entries: [], running: false, sessions: [] });
    toast((err as Error).message, 'error');
  }
}

export async function selectExtAgent(agentId: ExtAgentId) {
  if (useExtAgent.getState().agentId === agentId && useExtAgent.getState().projectId === useStore.getState().projectId) return;
  localStorage.setItem(AGENT_KEY, agentId);
  useExtAgent.setState({ agentId, entries: [], sessionId: '', cliSessionId: undefined, running: false, sessions: [] });
  await refreshExtAgent();
}

export async function connectExtMcp(agentId = useExtAgent.getState().agentId) {
  useExtAgent.setState({ connectingMcp: true });
  try {
    const res = await api.connectExtAgentMcp(agentId);
    useExtAgent.setState((s) => ({
      connectingMcp: false,
      agents: s.agents ? s.agents.map((a) => (a.id === agentId ? res.info : a)) : [res.info],
    }));
    if (res.ok) toast(t('已将 Kynflow MCP 接入 {name}', { name: res.info.name }), 'success');
    else toast(res.output || t('接入 MCP 失败'), 'error');
  } catch (err) {
    useExtAgent.setState({ connectingMcp: false });
    toast((err as Error).message, 'error');
  }
}

export async function sendExtText(textRaw: string) {
  const text = textRaw.trim();
  const projectId = useStore.getState().projectId;
  const selection = useStore.getState().selection;
  const { agentId, mode, efforts, models, modelLists } = useExtAgent.getState();
  if (!text || !projectId) return;
  const effort = efforts[agentId] ?? 'default';
  let model = models[agentId]?.trim() || undefined;
  if (agentId === 'agy' && model && effort !== 'default') {
    const fam = (modelLists[agentId] ?? []).find((m) => m.id === model || Object.values(m.effortVariants ?? {}).includes(model!));
    if (fam?.effortVariants?.[effort]) model = fam.effortVariants[effort];
  }
  useExtAgent.setState({ draft: '' });
  try {
    await savePending();
    await api.sendExtAgent(projectId, agentId, {
      text,
      selection,
      mode,
      effort,
      ...(model ? { model } : {}),
    });
  } catch (err) {
    toast((err as Error).message, 'error');
    useExtAgent.setState((s) => (!s.draft ? { draft: text } : {}));
  }
}

export async function sendExt() {
  return sendExtText(useExtAgent.getState().draft);
}

export async function abortExt() {
  const { projectId, agentId } = useExtAgent.getState();
  if (!projectId) return;
  await api.abortExtAgent(projectId, agentId).catch((err) => toast((err as Error).message, 'error'));
}

export async function newExtSession() {
  const projectId = useStore.getState().projectId;
  const { agentId, running } = useExtAgent.getState();
  if (!projectId || running) return;
  try {
    const view = await api.newExtAgentSession(projectId, agentId);
    useExtAgent.setState({
      sessionId: view.sessionId,
      cliSessionId: view.cliSessionId,
      entries: view.entries,
      running: view.running,
      sessions: view.sessions,
    });
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

export async function openExtSession(sessionId: string): Promise<boolean> {
  const projectId = useStore.getState().projectId;
  const { agentId, sessionId: current, running } = useExtAgent.getState();
  if (!projectId || running || !sessionId || sessionId === current) return false;
  try {
    const view = await api.openExtAgentSession(projectId, agentId, sessionId);
    useExtAgent.setState({
      sessionId: view.sessionId,
      cliSessionId: view.cliSessionId,
      entries: view.entries,
      running: view.running,
      sessions: view.sessions,
    });
    return true;
  } catch (err) {
    toast((err as Error).message, 'error');
    return false;
  }
}

export async function deleteExtSession(sessionId: string) {
  const projectId = useStore.getState().projectId;
  const { agentId } = useExtAgent.getState();
  if (!projectId || !confirm(t('删除这段对话？'))) return;
  try {
    const view = await api.deleteExtAgentSession(projectId, agentId, sessionId);
    useExtAgent.setState({
      sessionId: view.sessionId,
      cliSessionId: view.cliSessionId,
      entries: view.entries,
      running: view.running,
      sessions: view.sessions,
    });
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

export function onExtAgentEvent(e: ExtAgentEventData) {
  const s = useExtAgent.getState();
  const activeProject = useStore.getState().projectId;
  if (e.projectId !== activeProject || e.agentId !== s.agentId) return;

  if (e.reset) {
    useExtAgent.setState({
      sessionId: e.sessionId,
      running: Boolean(e.running),
      ...(e.sessions ? { sessions: e.sessions } : {}),
    });
    void refreshExtAgent();
    return;
  }

  const patch: Partial<ExtAgentState> = {};
  if (e.sessions) patch.sessions = e.sessions;
  if (e.sessionId !== s.sessionId) {
    useExtAgent.setState(patch);
    return;
  }
  if (e.running !== undefined) patch.running = e.running;
  if (e.cliSessionId !== undefined) patch.cliSessionId = e.cliSessionId;
  if (e.entry) {
    const i = s.entries.findIndex((x) => x.id === e.entry!.id);
    if (i >= 0) {
      patch.entries = s.entries.map((x, j) => (j === i ? e.entry! : x));
    } else if (
      (e.entry.kind === 'tool' || e.entry.kind === 'event') &&
      s.entries.length > 0 &&
      s.entries[s.entries.length - 1].kind === 'assistant'
    ) {
      patch.entries = [...s.entries.slice(0, -1), e.entry, s.entries[s.entries.length - 1]];
    } else {
      patch.entries = [...s.entries, e.entry];
    }
  }
  useExtAgent.setState(patch);
  if (e.running === false && s.running === true && e.agentId === 'codex') {
    void loadExtQuota(e.agentId, true);
  }
}
