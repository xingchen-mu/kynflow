import type { Agent, AgentMessage, ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Models } from '@earendil-works/pi-ai';
import type {
  AgentEntry,
  AgentHarnessProfile,
  AgentPrompt,
  AgentQuestion,
  AgentSessionInfo,
  AgentTaskGraph,
  AgentTodo,
  AgentTraceEvent,
  AgentUsage,
} from '../../../shared/types.ts';
import type { Lang } from '../../../shared/i18n.ts';
import type { MemoryHit } from '../memory.ts';
import type { ToolFailure } from '../tool-errors.ts';
import type { Json } from '../tools/types.ts';
import type { RunController, RunLimits } from './run-controller.ts';

export interface AgentHubOptions {
  models?: Models;
  model?: string;
  auxModel?: string;
  compactAt?: number;
  clearAt?: number;
  /** Evaluation ablation; normal app sessions use enhanced. */
  profile?: AgentHarnessProfile;
  /** Stage-one control retains the original critic/context; normal sessions use targeted. */
  enhancement?: 'legacy' | 'targeted';
  /** Evaluation-only context ablation; production uses providers. */
  contextMode?: 'focused' | 'providers';
  generationEnvironment?: 'comfyui' | 'mock';
  /** Runner-supplied environment contract; absent in normal application sessions. */
  evaluationInstructions?: string;
  budget?: RunLimits;
  sessionGenerationLimit?: number;
  /** Enables automatic offline dreaming after runs/feedback; defaults to `!opts.models` so mock tests stay deterministic. */
  autoDream?: boolean;
}

export const DEFAULT_MODEL = 'deepseek/deepseek-flash';
export const THINKING = new Set<ThinkingLevel>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const ID = /^[\w-]{6,32}$/;
/** What the page knew at send time, prepended to the user's words; stripped again for the panel. */
export const CONTEXT = /^<canvas_context(?: selection="([^"]*)")?>[\s\S]*?<\/canvas_context>\n*/;
/** Something that happened without the user typing it (tasks finished, an approval); first line is for the panel. */
export const EVENT = /^<canvas_event>([\s\S]*)<\/canvas_event>$/;
/** The condensed early part of a long conversation. */
export const SUMMARY = /^<canvas_summary>[\s\S]*<\/canvas_summary>$/;
/** Lossless stage-boundary handoff card after a clean context reset. */
export const HANDOFF = /^<canvas_handoff>([\s\S]*?)<\/canvas_handoff>$/;
/** User turns (typed or events) kept word for word when a long conversation is condensed. */
export const KEEP_TURNS = 4;
/** Context size (tokens of the last request) at which the early conversation is condensed, for large windows. */
export const COMPACT_AT = 100_000;
/** The user's own messages carried word for word through condensing: each clipped, all within a budget. */
export const WORD_CHARS = 1500;
export const WORDS_BUDGET = 6000;
export const SAID = /<said>([\s\S]*?)<\/said>/g;
export const WORDS_HEAD = /\n*用户说过的原话（[^\n]*：\s*$/;
/** The latest tool calls keep their results and arguments when old ones are cleared. */
export const KEEP_RESULTS = 6;
/** Tool results and arguments shorter than this stay: little to gain. */
export const CLEAR_MIN_CHARS = 600;
/** Clearing rebuilds the cache from the first message it changes: only done when it frees this much text. */
export const CLEAR_WORTH = 12_000;
/** Starts what clearing leaves in place of a result or an argument. */
export const CLEARED = '[已清掉';
/** Context length assumed for an OpenAI-compatible endpoint that does not say. */
export const CUSTOM_CONTEXT = 128_000;
/** Runs started by finished tasks in a row, before it waits for the user. */
export const MAX_AUTO_RUNS = 40;
export const IMAGE_DROPPED = '[这张图片已从上下文中移除，需要时用 view_images 重新查看]';
export const MAX_MESSAGE = 8000;
/** Selected items described in full in each message; the rest are listed by id. */
export const MAX_DESCRIBED = 20;
/**
 * A tool called with the very same arguments this many times in a row means the model is going in
 * circles (it usually read something it already had). The call after that one is refused.
 */
export const SAME_CALL_LIMIT = 3;
/** Tools that may be called again with the same arguments on purpose, e.g. while waiting for slow video. */
export const REPEATABLE = new Set(['wait_for_items']);
export const GENERATES = new Set(['generate_image', 'generate_video', 'batch_generate_images', 'batch_generate_videos', 'run_workflow']);
/** Errors longer than this reach the model cut short; the whole text stays in the server log. */
export const MAX_ERROR_CHARS = 600;
/** A conversation id: on disk it is the part after `<projectId>.`. */
export const SESSION_ID = /^[\w-]{4,32}$/;
/** A conversation title in the history list. */
export const TITLE_CHARS = 30;
/** Tools without a row in the panel: the to-do list shows on its own. */
export const QUIET = new Set(['update_todos']);
export const ACTIVE = new Set(['queued', 'running']);
/** What condensing found worth remembering, after the summary. */
export const MEMORY_UPDATES = /<memory_updates>([\s\S]*?)<\/memory_updates>/;
export const AGENT_APPROVAL = '__kynflow_agent_approval';

/** Which conversation the board opens, and the ones kept in history. */
export interface SessionIndex {
  version: 1;
  current: { id: string; title: string; createdAt: number };
  /** Newest first. Only conversations with a user message are here. */
  items: AgentSessionInfo[];
}

export interface SavedSession {
  version?: number;
  messages?: AgentMessage[];
  usage?: AgentUsage;
  archived?: AgentEntry[];
  todos?: AgentTodo[];
  taskGraph?: AgentTaskGraph;
  activeSkills?: string[];
  activeSkillsScope?: string;
  generationReservations?: number;
  trace?: AgentTraceEvent[];
  traceDropped?: number;
  plan?: boolean;
  checkpoints?: Session['checkpoints'];
}

export interface Session {
  projectId: string;
  /** Which conversation of this board; files on disk are named after it. */
  sessionId: string;
  /** When this conversation started, as the history list shows it. */
  createdAt: number;
  /** A title the user gave; empty means it follows the first message. */
  title: string;
  agent: Agent;
  /** From send() until the run settles; a message arriving meanwhile steers the run. */
  running: boolean;
  /** The current run, including its final save. */
  done?: Promise<void>;
  /** Board point at the center of the user's view when they last sent a message. */
  view?: { x: number; y: number };
  selection?: string[];
  intent?: string;
  /** Aborted (and replaced) when a message arrives mid-run. */
  interrupt: AbortController;
  /** Streaming text waiting to be pushed (batched, so a fast model does not flood the event stream). */
  textTimer?: NodeJS.Timeout;
  pendingText?: AgentEntry;
  /** Tokens and estimated cost so far. */
  usage: AgentUsage;
  /** Panel rows of the part of the conversation that was condensed into a summary. */
  archived: AgentEntry[];
  /** Runs started by finished tasks since the user last wrote. */
  autoRuns: number;
  /** Tool calls of the current run, as `tool:arguments`, to spot a model going in circles. */
  calls: string[];
  /** The commercial-only setting the model was last told about. */
  commercial: boolean;
  /** The interface language the model was last told to answer in. */
  lang: Lang;
  /** The assistant's to-do list for the task at hand, as the panel shows it. */
  todos: AgentTodo[];
  taskGraph: AgentTaskGraph;
  activeSkills: string[];
  activeSkillsScope?: string;
  trace: AgentTraceEvent[];
  traceDropped: number;
  generationClaims: Set<string>;
  runId?: string;
  runStartedAt?: number;
  controller?: RunController;
  approvalControllers: Set<RunController>;
  generationReservations: number;
  toolFailures: Map<string, ToolFailure>;
  /** Plan mode: only reading and proposing until the user accepts a plan. */
  plan: boolean;
  /** The user switched plan mode off since the model last heard: the next message says so. */
  planOff?: boolean;
  /** Per user message (by timestamp): the board snapshot taken as it was sent, and the to-do list then. */
  checkpoints: Record<string, { snapshot: string; todos: AgentTodo[]; taskGraph?: AgentTaskGraph; activeSkills?: string[]; activeSkillsScope?: string }>;
  /** Condensed or cleared since the last request, whose size no longer says how full the context is. */
  contextStale?: boolean;
  /** The user edited the memory since the model last read it: the next message carries it. */
  memoryNotice?: boolean;
  harnessMemoryCache?: { key: string; hits: MemoryHit[] };
  lastTaskGraphJson?: string;
}

/** A batch the agent asked to hear about when it finishes (kept on disk, so a restart does not lose it). */
export interface Watch {
  projectId: string;
  sessionId?: string;
  runId?: string;
  what: string;
  items: { id: string; name?: string; taskId: string }[];
}

export interface ToolDetails {
  summary?: string;
  failure?: ToolFailure;
  items?: string[];
  taskBinding?: { id: string; attempt: number };
  /** `replaced`: a newer card of the same tool took its place before the user answered. */
  approval?: {
    title: string;
    detail: string;
    state: 'pending' | 'approved' | 'rejected' | 'replaced';
    payload: Json;
    frames?: string[];
    since?: number;
    confirm?: string;
    reject?: string;
    body?: string;
    prompts?: AgentPrompt[];
  };
  question?: AgentQuestion;
}
