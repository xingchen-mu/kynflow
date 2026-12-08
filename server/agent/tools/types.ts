import {
  type AgentPrompt,
  type AgentTaskGraph,
  type AgentTodo,
  type AgentValidationResult,
  type CanvasItem,
  type TaskRequest,
  type VisualCritique,
  type VisualCriterion,
  type VisualDimension,
  type WorkflowLike,
} from '../../../shared/types.ts';
import type { EntityOp, MemoryHit, MemoryOp, MemoryQuery } from '../memory.ts';
import type { WorkflowRank } from '../router.ts';
import type { TaskGraphAction } from '../task-graph.ts';

export interface CritiqueRequest {
  objective: string;
  thresholds: Partial<Record<VisualDimension, number>>;
  referenceIds: string[];
  labels: string[];
  images: { data: string; mimeType: string }[];
  criteria?: VisualCriterion[];
  coverage?: 'image' | 'sampled_video';
}

/** Per call: which board, and where the user was looking when they asked. */
export interface ToolContext {
  projectId: string;
  /** Internal harness operations are deliberately absent from external MCP calls. */
  harness?: {
    enhancement: 'legacy' | 'targeted';
    sessionId: string;
    graph(): AgentTaskGraph;
    updateGraph(action: TaskGraphAction): Promise<AgentTaskGraph>;
    activateSkill(id: string): Promise<void>;
    validateTask(id: string): Promise<AgentValidationResult[]>;
    critique(request: CritiqueRequest, signal?: AbortSignal): Promise<VisualCritique>;
    analyzeMedia?: (request: { prompt: string; images: { data: string; mimeType: string }[] }, signal?: AbortSignal) => Promise<string>;
  };
  workflowRanks?: (pool: WorkflowLike[]) => Promise<WorkflowRank[]>;
  /** Board point at the center of the user's view; new unlinked items go there. */
  view?: { x: number; y: number };
  signal?: AbortSignal;
  /** Fires when the user sends another message during the run; long waits end early so it is read. */
  interrupt?: AbortSignal;
  /** Short progress line for the panel while the call runs. */
  progress?: (text: string) => void;
  /** Wake the agent with a summary once all these tasks have finished. */
  notify?: (what: string, items: CanvasItem[]) => void;
  /** The agent already knows how these items ended (it waited or cancelled): no notice about them. */
  seen?: (ids: string[]) => void;
  /** Replaces the to-do list the panel shows. */
  todos?: (list: AgentTodo[]) => void;
  /** Changes the board's or the user's memory. */
  remember?: (ops: MemoryOp[]) => Promise<{ done: string[]; refused: string[] }>;
  /** Adds, updates or archives a board entity (a character, place, prop or look). */
  rememberEntity?: (ops: EntityOp[]) => Promise<{ done: string[]; refused: string[] }>;
  /** Finds memory by words, entity or scope. */
  searchMemory?: (query: MemoryQuery) => Promise<MemoryHit[]>;
  /** One entry or entity in full, with provenance; undefined when there is no such id. */
  readMemory?: (id: string) => Promise<string | undefined>;
}

export interface ToolOutput {
  /** What the model reads. */
  text: string;
  images?: { data: string; mimeType: string }[];
  /** One line for the panel. */
  summary: string;
  /** Board items to show with the call. */
  items?: string[];
  /**
   * Hold the work until the user agrees in the panel; then `approve(payload)` runs it. `frames`: first
   * frames (or other items) the card shows; `since`: when it was made, so frames redone later replace them;
   * `confirm` / `reject`: the buttons' labels, when not 开始 / 不要; `body`: Markdown on the card (a plan).
   */
  approval?: {
    title: string;
    detail: string;
    payload: Json;
    frames?: string[];
    since?: number;
    confirm?: string;
    reject?: string;
    body?: string;
    prompts?: AgentPrompt[];
  };
  /** Options for the user to click in the panel; the answer comes back as their next message. */
  question?: { text: string; options: { label: string; description?: string }[]; multiple?: boolean };
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A canvas operation, independent of the agent runtime (plain JSON Schema parameters). */
export interface CanvasTool<A = Record<string, unknown>> {
  name: string;
  /** Short name for the panel (Chinese source text, shown through t). */
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Only offered to models that can see images. */
  vision?: boolean;
  /** Changes nothing (outside agents may run these without asking). */
  readOnly?: boolean;
  /** Pure read-only tool with no session, card, or persistent file side effects; safe to run concurrently. */
  parallelSafe?: boolean;
  /** Cancels or removes things. */
  destructive?: boolean;
  /** What a call is doing, from its arguments. */
  describe(args: A): string;
  /** The prompts a call would generate from, shown to the user to read and edit first (approval mode `prompts`). */
  prompts?(args: A): AgentPrompt[];
  run(args: A, ctx: ToolContext): Promise<ToolOutput>;
  /** Does the work `run` asked approval for. */
  approve?(payload: Json, ctx: ToolContext): Promise<ToolOutput>;
}

/**
 * `panel`: the in-app assistant, which is woken when batches finish and asks for approval in the panel.
 * `mcp`: an outside agent (Claude Code, Codex…), which waits with wait_for_items and asks its user itself.
 */
export type ToolHost = 'panel' | 'mcp';

export const tool = <A>(def: CanvasTool<A>) => def as unknown as CanvasTool;

export const ids = (description: string, max?: number) => ({
  type: 'array',
  items: { type: 'string' },
  description,
  ...(max ? { maxItems: max } : {}),
});

export const clip = (s: string, max = 40) => (s.length > max ? `${s.slice(0, max)}…` : s);

export const chunk = <T,>(xs: T[], size: number): T[][] => Array.from({ length: Math.ceil(xs.length / size) }, (_, i) => xs.slice(i * size, (i + 1) * size));

export const VIDEO_DURATIONS = [3, 5, 8, 10];
export const snapDuration = (s: number | undefined) => VIDEO_DURATIONS.reduce((best, d) => (Math.abs(d - (Number(s) || 5)) < Math.abs(best - (Number(s) || 5)) ? d : best));
export const MAX_BATCH = 40;
export const MAX_LISTED = 300;
export const VIEWABLE = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** Videos review_items looks at in one call (three frames each). */
export const MAX_REVIEW_CLIPS = 8;
/** Moved items whose old positions a result lists, so the model can put them back. */
export const MAX_RESTORE = 100;

/** Where an item sits on the board and how large it is shown there. */
export const placed = (i: CanvasItem) => ` · 在画布 (${i.x},${i.y})，显示 ${i.w}×${i.h}`;

/** The board cannot undo what the assistant moved: the result lists where things were. */
export const formerly = (items: CanvasItem[]) =>
  items.length > MAX_RESTORE
    ? `（共 ${items.length} 个，太多了，没有记下原位置）`
    : `原位置（用户要放回去时，用 move_items 的 positions 照这些坐标放回）：${items.map((i) => `\`${i.id}\` (${i.x},${i.y})`).join('，')}`;

/** Generation settings of an item, without the prompt and asset ids. */
export function settingsOf(req: TaskRequest | undefined): string {
  if (!req) return '';
  const { prompt: _p, images: _i, videos: _v, ...rest } = req as Record<string, unknown>;
  return ` · 参数：${JSON.stringify(rest)}`;
}
