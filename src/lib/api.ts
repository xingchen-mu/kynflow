import type {
  AgentCommand,
  AgentExperience,
  AgentSkillDetail,
  AgentSkillInfo,
  AgentSkillInput,
  AgentTaskGraph,
  AgentMemories,
  AgentMemory,
  AgentRunTrace,
  MemoryScope,
  ApprovalMode,
  AgentEventData,
  AgentExtension,
  ExtAgentEffort,
  ExtAgentEventData,
  ExtAgentId,
  ExtAgentInfo,
  ExtAgentMode,
  ExtAgentModelList,
  ExtAgentQuota,
  ExtAgentView,
  AgentSessionList,
  AgentStatus,
  AgentView,
  AssetInfo,
  Capabilities,
  CustomWorkflow,
  DreamResult,
  MemoryPromotion,
  ModelDownloadJob,
  ModelInstallInfo,
  ModelInstallPlan,
  ModelSource,
  PresetInfo,
  Project,
  ProjectSnapshotSummary,
  ProjectSummary,
  Series,
  Settings,
  Task,
  TaskRequest,
  WorkflowDraft,
} from '../../shared/types';
import { t } from '../i18n';
import { demoApi, demoSubscribeEvents, isDemo } from './demo';

export type WorkflowData = Omit<CustomWorkflow, 'id' | 'createdAt' | 'updatedAt'>;
export type AgentSettingsPatch = {
  agentModel?: string;
  agentBaseUrl?: string;
  agentApiKey?: string;
  clearAgentApiKey?: boolean;
  agentThinking?: string;
  agentApprovalMode?: ApprovalMode;
  /** null: back to the default. */
  agentContextWindow?: number | null;
  agentReasoning?: boolean;
  agentVision?: boolean;
  agentEmbeddingModel?: string;
  agentEmbeddingBaseUrl?: string;
  agentEmbeddingApiKey?: string;
  clearAgentEmbeddingApiKey?: boolean;
  agentAuxModel?: string;
  agentAuxBaseUrl?: string;
  agentAuxApiKey?: string;
  clearAgentAuxApiKey?: boolean;
  agentAuxVision?: boolean;
};
export type ModelSettingsPatch = {
  modelSource?: ModelSource;
  modelEndpoint?: string;
  hfToken?: string;
  clearHfToken?: boolean;
};

/** Identifies this tab's own board saves, so their change events are not merged back in. */
export const clientId = `tab-${crypto.randomUUID().slice(0, 8)}`;

/** A save refused because the board changed elsewhere; carries the current board. */
export class ConflictError extends Error {
  constructor(message: string, readonly project: Project) {
    super(message);
  }
}

export interface ProjectEvent {
  id: string;
  updatedAt: number;
  by: string;
  deleted?: boolean;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Error(t('无法连接本地服务，请确认 npm run dev 正在运行'));
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  const message = (data as { error?: string })?.error ?? t('请求失败 ({status})', { status: res.status });
  if (res.status === 409 && (data as { project?: Project })?.project) throw new ConflictError(message, (data as { project: Project }).project);
  if (!res.ok) throw new Error(message);
  return data as T;
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

/** The local server, or the static fixture when this is the demo build (see demo.ts). */
const realApi = {
  capabilities: (refresh = false) => request<Capabilities>(`/api/capabilities${refresh ? '?refresh=1' : ''}`),

  uploadAsset(file: Blob, name: string, size?: { width: number; height: number }) {
    const form = new FormData();
    form.append('file', file, name);
    form.append('name', name);
    if (size) {
      form.append('width', String(size.width));
      form.append('height', String(size.height));
    }
    return request<AssetInfo>('/api/assets', { method: 'POST', body: form });
  },
  assets: () => request<AssetInfo[]>('/api/assets'),
  deleteAsset: (id: string) => request<{ ok: true }>(`/api/assets/${id}`, { method: 'DELETE' }),

  setAssetSize: (id: string, width: number, height: number) =>
    request<{ ok: true }>(`/api/assets/${id}/size`, json('POST', { width, height })),

  createTask: (req: TaskRequest, id?: string) => request<Task>('/api/tasks', json('POST', { request: req, id })),
  cancelTask: (id: string) => request<Task>(`/api/tasks/${id}/cancel`, { method: 'POST' }),
  tasks: (ids: string[]) => request<Task[]>(`/api/tasks?ids=${ids.join(',')}`),
  /** Every task the server kept, for the task panel. */
  taskHistory: () => request<Task[]>('/api/tasks'),

  projects: () => request<ProjectSummary[]>('/api/projects'),
  createProject: (name?: string, seriesId?: string) => request<Project>('/api/projects', json('POST', { name, seriesId })),
  project: (id: string) => request<Project>(`/api/projects/${id}`),
  saveProject: (
    id: string,
    patch: Partial<Pick<Project, 'name' | 'items' | 'viewport' | 'seriesId'>> & { baseUpdatedAt?: number },
    keepalive = false,
  ) => {
    const init = json('PUT', patch);
    return request<{ updatedAt: number }>(`/api/projects/${id}`, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), 'X-Kynflow-Client': clientId },
      keepalive,
    });
  },
  /** Moves the board into a series, or out of one with null. */
  setProjectSeries: (id: string, seriesId: string | null) =>
    request<{ seriesId: string | null }>(`/api/projects/${id}/series`, { ...json('PUT', { seriesId }), headers: { 'X-Kynflow-Client': clientId } }),
  series: () => request<Series[]>('/api/series'),
  createSeries: (name?: string) => request<Series>('/api/series', json('POST', { name })),
  deleteProject: (id: string) => request<{ ok: true }>(`/api/projects/${id}`, { method: 'DELETE' }),
  projectSnapshots: (id: string) => request<ProjectSnapshotSummary[]>(`/api/projects/${id}/snapshots`),
  createSnapshot: (id: string, name?: string) => request<ProjectSnapshotSummary>(`/api/projects/${id}/snapshots`, json('POST', { name })),
  restoreSnapshot: (id: string, snapshotId: string) => request<Project>(`/api/projects/${id}/snapshots/${encodeURIComponent(snapshotId)}/restore`, { method: 'POST' }),
  branchProject: (id: string, snapshotId: string, name?: string) => request<Project>(`/api/projects/${id}/branches`, json('POST', { snapshotId, name })),
  /** Re-run the same edit from a final-cut item's stored clip list. */
  recompose: (id: string, itemId: string) => request<{ updatedAt: number; duration: number; cues: number }>(`/api/projects/${id}/recompose`, json('POST', { itemId })),

  settings: () => request<Settings>('/api/settings'),
  saveSettings: (patch: Omit<Partial<Settings>, keyof AgentSettingsPatch> & AgentSettingsPatch & ModelSettingsPatch) =>
    request<{ settings: Settings; capabilities: Capabilities }>('/api/settings', json('PUT', patch)),
  testComfy: (comfyUrl: string) =>
    request<{ ok: boolean; url?: string; version?: string; gpu?: string; error?: string }>('/api/settings/test', json('POST', { comfyUrl })),

  workflows: () => request<CustomWorkflow[]>('/api/workflows'),
  presets: () => request<PresetInfo[]>('/api/presets'),
  preset: (id: string) => request<CustomWorkflow & { template: string }>(`/api/presets/${encodeURIComponent(id)}`),
  draftWorkflow: (jsonData: unknown, name?: string) => request<WorkflowDraft>('/api/workflows/draft', json('POST', { json: jsonData, name })),
  workflowDraft: (id: string) => request<WorkflowDraft>(`/api/workflows/${id}/draft`),
  createWorkflow: (workflow: WorkflowData) => request<CustomWorkflow>('/api/workflows', json('POST', { workflow })),
  updateWorkflow: (id: string, workflow: WorkflowData) => request<CustomWorkflow>(`/api/workflows/${id}`, json('PUT', { workflow })),
  deleteWorkflow: (id: string) => request<{ ok: true }>(`/api/workflows/${id}`, { method: 'DELETE' }),

  taskFeedback: (projectId: string, taskId: string, body: { sessionId: string; revision: number; criterionId: string; signature: string; verdict: 'pass' | 'fail'; note: string }) => request<AgentTaskGraph>(`/api/agent/${projectId}/tasks/${taskId}/feedback`, json('POST', body)),
  agentTaskGraph: (projectId: string) => request<AgentTaskGraph>(`/api/agent/${projectId}/task-graph`),
  agentExperiences: (projectId: string) => request<AgentExperience[]>(`/api/agent/${projectId}/experiences`),
  confirmAgentExperience: (projectId: string, id: string, outcome: 'success' | 'failure') =>
    request<AgentExperience>(`/api/agent/${projectId}/experiences/${encodeURIComponent(id)}/confirm`, json('POST', { outcome })),
  agentTraces: (projectId: string, sessionId?: string) =>
    request<AgentRunTrace[]>(`/api/agent/${projectId}/traces${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  traceFeedback: (projectId: string, runId: string, body: { verdict: 'accepted' | 'rejected' | 'mixed'; comment?: string; assetIds?: string[] }) =>
    request<AgentRunTrace>(`/api/agent/${projectId}/traces/${encodeURIComponent(runId)}/feedback`, json('POST', body)),
  agentStatus: () => request<AgentStatus>('/api/agent/status'),
  agentExtensions: () => request<AgentExtension[]>('/api/agent/extensions'),
  extAgentsStatus: () => request<ExtAgentInfo[]>('/api/ext-agents/status'),
  extAgentModels: (agentId: ExtAgentId, refresh = false) =>
    request<ExtAgentModelList>(`/api/ext-agents/${agentId}/models${refresh ? '?refresh=1' : ''}`),
  extAgentQuota: (agentId: ExtAgentId, refresh = false) =>
    request<ExtAgentQuota>(`/api/ext-agents/${agentId}/quota${refresh ? '?refresh=1' : ''}`),
  connectExtAgentMcp: (agentId: ExtAgentId) =>
    request<{ ok: boolean; output: string; info: ExtAgentInfo }>(`/api/ext-agents/${agentId}/connect-mcp`, { method: 'POST' }),
  extAgent: (projectId: string, agentId: ExtAgentId) => request<ExtAgentView>(`/api/ext-agents/${projectId}/${agentId}`),
  sendExtAgent: (
    projectId: string,
    agentId: ExtAgentId,
    body: { text: string; selection: string[]; mode: ExtAgentMode; effort: ExtAgentEffort; model?: string },
  ) => request<{ ok: true }>(`/api/ext-agents/${projectId}/${agentId}/send`, json('POST', body)),
  abortExtAgent: (projectId: string, agentId: ExtAgentId) =>
    request<{ ok: true }>(`/api/ext-agents/${projectId}/${agentId}/abort`, { method: 'POST' }),
  newExtAgentSession: (projectId: string, agentId: ExtAgentId) =>
    request<ExtAgentView>(`/api/ext-agents/${projectId}/${agentId}/sessions`, { method: 'POST' }),
  openExtAgentSession: (projectId: string, agentId: ExtAgentId, sessionId: string) =>
    request<ExtAgentView>(`/api/ext-agents/${projectId}/${agentId}/sessions/${sessionId}/open`, { method: 'POST' }),
  deleteExtAgentSession: (projectId: string, agentId: ExtAgentId, sessionId: string) =>
    request<ExtAgentView>(`/api/ext-agents/${projectId}/${agentId}/sessions/${sessionId}`, { method: 'DELETE' }),
  agent: (projectId: string) => request<AgentView>(`/api/agent/${projectId}`),
  /** The board's conversations: the open one and the ones kept in history. */
  agentSessions: (projectId: string) => request<AgentSessionList>(`/api/agent/${projectId}/sessions`),
  /** Starts a new conversation, keeping the current one in history. */
  newAgentSession: (projectId: string) => request<AgentSessionList>(`/api/agent/${projectId}/sessions`, { method: 'POST' }),
  /** Opens a conversation from history; later messages continue it. */
  openAgentSession: (projectId: string, sessionId: string) =>
    request<AgentSessionList>(`/api/agent/${projectId}/sessions/${sessionId}/open`, { method: 'POST' }),
  /** Gives a conversation a name that stays as it grows. */
  renameAgentSession: (projectId: string, sessionId: string, title: string) =>
    request<AgentSessionList>(`/api/agent/${projectId}/sessions/${sessionId}`, {
      method: 'PATCH',
      body: JSON.stringify({ title }),
    }),
  /** Deletes a conversation; deleting the open one starts a new empty conversation. */
  deleteAgentSession: (projectId: string, sessionId: string) =>
    request<AgentSessionList>(`/api/agent/${projectId}/sessions/${sessionId}`, { method: 'DELETE' }),
  sendAgent: (projectId: string, body: { text: string; selection: string[]; view: { x: number; y: number }; skills?: string[] }) =>
    request<{ ok: true }>(`/api/agent/${projectId}`, json('POST', body)),
  abortAgent: (projectId: string) => request<{ ok: true }>(`/api/agent/${projectId}/abort`, { method: 'POST' }),
  clearAgent: (projectId: string) => request<{ ok: true }>(`/api/agent/${projectId}`, { method: 'DELETE' }),
  /** Condenses the conversation before the last message now; `focus`: what to keep in particular. */
  condenseAgent: (projectId: string, focus: string) => request<{ ok: true }>(`/api/agent/${projectId}/condense`, json('POST', { focus })),
  handoffAgent: (projectId: string, nextStage?: string) =>
    request<{ ok: true; dreamed: boolean; archivedCount: number }>(`/api/agent/${projectId}/handoff`, json('POST', { ...(nextStage ? { nextStage } : {}) })),
  /** Answers a question card; the answer goes to the assistant as the user's message. */
  answerAgent: (projectId: string, id: string, answer: string) => request<{ ok: true }>(`/api/agent/${projectId}/answer`, json('POST', { id, answer })),
  setAgentPlan: (projectId: string, on: boolean) => request<{ ok: true }>(`/api/agent/${projectId}/plan`, json('POST', { on })),
  /** Board and conversation back to just before a user message; returns its text to edit and send again. */
  rewindAgent: (projectId: string, id: string) => request<{ text: string }>(`/api/agent/${projectId}/rewind`, json('POST', { id })),
  agentSkills: () => request<AgentSkillInfo[]>('/api/agent/skills'),
  agentSkill: (id: string) => request<AgentSkillDetail>(`/api/agent/skills/${encodeURIComponent(id)}`),
  saveAgentSkill: (id: string, input: AgentSkillInput) =>
    request<AgentSkillDetail>(`/api/agent/skills/${encodeURIComponent(id)}`, json('PUT', input)),
  deleteAgentSkill: (id: string) =>
    request<{ ok: true }>(`/api/agent/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  agentCommands: () => request<AgentCommand[]>('/api/agent/commands'),
  agentMemory: (projectId: string) => request<AgentMemories>(`/api/agent/${projectId}/memory`),
  saveAgentMemory: (projectId: string, scope: MemoryScope, memory: AgentMemory) =>
    request<AgentMemory>(`/api/agent/${projectId}/memory`, json('PUT', { scope, memory })),
  /** Board settings several boards of the series share, which the series memory does not have yet. */
  memoryPromotions: (projectId: string) => request<MemoryPromotion[]>(`/api/agent/${projectId}/memory/promotions`),
  dreamAgentMemory: (projectId: string) => request<DreamResult>(`/api/agent/${projectId}/memory/dream`, { method: 'POST' }),
  saveAgentCommands: (commands: AgentCommand[]) => request<AgentCommand[]>('/api/agent/commands', json('PUT', commands)),
  /** What this page shows, for outside agents (MCP) to act on "the selected items". */
  presence: (body: { projectId: string; selection: string[]; view: { x: number; y: number } }) =>
    request<{ ok: true }>('/api/presence', json('PUT', body)),
  /** `prompts`: the card's prompts as the user left them (edited or not). */
  approveAgent: (projectId: string, id: string, ok: boolean, prompts?: string[]) =>
    request<{ ok: true }>(`/api/agent/${projectId}/approve`, json('POST', { id, ok, ...(prompts ? { prompts } : {}) })),

  modelInstall: () => request<ModelInstallInfo>('/api/models/install'),
  modelDownloads: () => request<ModelDownloadJob[]>('/api/models/downloads'),
  planModels: (names: string[]) => request<ModelInstallPlan>('/api/models/plan', json('POST', { names })),
  downloadModels: (names: string[]) => request<ModelDownloadJob[]>('/api/models/downloads', json('POST', { names })),
  cancelDownload: (id: string) => request<ModelDownloadJob>(`/api/models/downloads/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
};

export const api = (isDemo ? demoApi : realApi) as typeof realApi;

export interface EventHandlers {
  onTask(task: Task): void;
  onComfy(online: boolean): void;
  onHello(data: { comfyOnline: boolean; active: Task[] }): void;
  onProject(e: ProjectEvent): void;
  onAgent(e: AgentEventData): void;
  onExtAgent(e: ExtAgentEventData): void;
  /** Items an outside agent just made, to bring into view. */
  onReveal(e: { projectId: string; ids: string[] }): void;
  /** A model download started, moved on or ended. */
  onDownload(job: ModelDownloadJob): void;
  onConnection(ok: boolean): void;
}

/** Server-sent events; EventSource reconnects on its own. */
function realSubscribeEvents(h: EventHandlers): () => void {
  const es = new EventSource('/api/events');
  es.addEventListener('hello', (e) => {
    h.onConnection(true);
    h.onHello(JSON.parse((e as MessageEvent).data));
  });
  es.addEventListener('task', (e) => h.onTask(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('comfy', (e) => h.onComfy(JSON.parse((e as MessageEvent).data).online));
  es.addEventListener('project', (e) => h.onProject(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('agent', (e) => h.onAgent(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('ext-agent', (e) => h.onExtAgent(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('reveal', (e) => h.onReveal(JSON.parse((e as MessageEvent).data)));
  es.addEventListener('download', (e) => h.onDownload(JSON.parse((e as MessageEvent).data)));
  es.onerror = () => h.onConnection(false);
  return () => es.close();
}

export const subscribeEvents = isDemo ? demoSubscribeEvents : realSubscribeEvents;
