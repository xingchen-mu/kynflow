import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import type { ExtAgentEffort, ExtAgentId, ExtAgentMode } from '../../../shared/types.ts';
import {
  KYNFLOW_READONLY_MCP_TOOLS,
  type ParsedChunk,
  buildCliCommand,
  compactText,
  extractTextBlocks,
  parseStreamLine,
} from './providers.ts';

export interface WorkerTurnRequest {
  agentId: ExtAgentId;
  projectId: string;
  sessionId: string;
  cliSessionId?: string;
  prompt: string;
  mode: ExtAgentMode;
  effort: ExtAgentEffort;
  model?: string;
  mcpUrl: string;
  mcpConfigured: boolean;
  cwd: string;
  bin: string;
  env: NodeJS.ProcessEnv;
  disabledCodexMcpServers?: string[];
}

export interface WorkerTurnSink {
  onChunk: (chunk: ParsedChunk) => void;
}

export interface WorkerTurnHandle {
  abort: () => Promise<void>;
  done: Promise<{ error?: string; aborted?: boolean }>;
}

export interface WarmOptions {
  bin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  mcpUrl: string;
  mcpConfigured: boolean;
  disabledCodexMcpServers?: string[];
}

export class WorkerStartupUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerStartupUnsupportedError';
  }
}

const TRANSIENT_AGY_RE = /Eligibility check failed.*EOF|invalid model selection.*not recognized as a known model/i;
const ACP_TRANSIENT_MODEL_CHUNK_RE = /^\s*⚠?\s*failed to construct executor:\s*plan model not specified/i;
const IDLE_TIMEOUT_MS = 15 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;
const ACP_IDLE_TURN_TIMEOUT_MS = 15 * 60_000;

export function isKynflowMcpServer(name: unknown): boolean {
  return typeof name === 'string' && /^kynflow(?:_[a-f0-9]+)?$/i.test(name);
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function killGracefully(proc: ChildProcess, graceMs = 800, forceMs = 1500) {
  const sendTerm = () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGTERM');
      } catch {
        /* already exited */
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL');
          } catch {
            /* already exited */
          }
        }
      }, forceMs);
      killTimer.unref?.();
      proc.once('close', () => clearTimeout(killTimer));
    }
  };
  if (graceMs <= 0) {
    sendTerm();
    return;
  }
  const termTimer = setTimeout(sendTerm, graceMs);
  termTimer.unref?.();
  proc.once('close', () => clearTimeout(termTimer));
}

function mcpDisabledArgs(servers: string[] | undefined): string[] {
  const args: string[] = [];
  for (const srv of servers ?? []) {
    if (!srv || srv === 'kynflow') continue;
    const key = /^[A-Za-z0-9_-]+$/.test(srv) ? srv : JSON.stringify(srv);
    args.push('-c', `mcp_servers.${key}.enabled=false`);
  }
  return args;
}

class JsonRpcStdio {
  readonly proc: ChildProcess;
  private readonly rl: Interface;
  private nextId = 1;
  private readonly pending = new Map<number | string, { res: (v: unknown) => void; rej: (e: Error) => void; timer?: NodeJS.Timeout }>();
  private closed = false;
  stderr = '';

  constructor(
    bin: string,
    args: string[],
    opts: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      onNotification: (method: string, params: Record<string, unknown>) => void;
      onServerRequest: (id: number | string, method: string, params: Record<string, unknown>) => void;
      onClose: (err?: Error) => void;
    },
  ) {
    this.proc = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        const obj = asObj(parsed);
        if (!obj) return;
        msg = obj;
      } catch {
        return;
      }
      const hasId = msg.id !== undefined && msg.id !== null;
      const method = typeof msg.method === 'string' ? msg.method : undefined;
      if (hasId && !method) {
        const key = msg.id as number | string;
        const p = this.pending.get(key);
        if (!p) return;
        this.pending.delete(key);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error !== undefined) {
          const errObj = asObj(msg.error);
          p.rej(new Error(typeof errObj?.message === 'string' ? errObj.message : compactText(msg.error, 300)));
        } else {
          p.res(msg.result);
        }
        return;
      }
      if (hasId && method) {
        opts.onServerRequest(msg.id as number | string, method, asObj(msg.params) ?? {});
        return;
      }
      if (method) {
        opts.onNotification(method, asObj(msg.params) ?? {});
      }
    });
    this.proc.stderr?.on('data', (d) => {
      this.stderr += String(d);
      if (this.stderr.length > 4000) this.stderr = this.stderr.slice(-4000);
    });
    const finish = (err?: Error) => {
      if (this.closed) return;
      this.closed = true;
      this.rl.close();
      const tail = this.stderr.trim().split('\n').slice(-4).join('\n');
      const finalErr = err ?? new Error(tail || 'Worker process exited');
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.rej(finalErr);
      }
      this.pending.clear();
      opts.onClose(finalErr);
    };
    this.proc.on('error', (err) => finish(err));
    this.proc.on('close', (code) => {
      const tail = this.stderr.trim().split('\n').slice(-4).join('\n');
      finish(new Error(tail || `Worker process exited (code ${code ?? 'unknown'})`));
    });
  }

  get alive(): boolean {
    return !this.closed && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Worker process is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          reject(new Error(`RPC timeout: ${method}`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { res: resolve as (v: unknown) => void, rej: reject, timer });
      try {
        this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params: Record<string, unknown>) {
    if (this.closed) return;
    try {
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      /* closing */
    }
  }

  reply(id: number | string, result: Record<string, unknown>) {
    if (this.closed) return;
    try {
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
    } catch {
      /* closing */
    }
  }

  replyError(id: number | string, code: number, message: string) {
    if (this.closed) return;
    try {
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
    } catch {
      /* closing */
    }
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.rl.close();
    const err = new Error('Worker disposed');
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.rej(err);
    }
    this.pending.clear();
    try {
      this.proc.stdin?.end();
    } catch {
      /* already closed */
    }
    killGracefully(this.proc, 0, 1500);
  }
}

interface CodexActiveTurn {
  threadId: string;
  turnId: string;
  mode: ExtAgentMode;
  itemPhases: Map<string, string | null>;
  sink: WorkerTurnSink;
  aborted: boolean;
  settled: boolean;
  resolve: (result: { error?: string; aborted?: boolean }) => void;
}

function codexModeParams(mode: ExtAgentMode, cwd: string): {
  approvalPolicy: 'never' | 'on-request';
  approvalsReviewer?: 'auto_review';
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  sandboxPolicy: Record<string, unknown>;
} {
  if (mode === 'bypass') {
    return {
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
    };
  }
  if (mode === 'plan') {
    return {
      approvalPolicy: 'never',
      sandbox: 'read-only',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    };
  }
  if (mode === 'acceptEdits') {
    return {
      approvalPolicy: 'never',
      sandbox: 'workspace-write',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [cwd],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
    };
  }
  return {
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    sandbox: 'workspace-write',
    sandboxPolicy: {
      type: 'workspaceWrite',
      writableRoots: [cwd],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    },
  };
}

class CodexAppServerWorker {
  private client: JsonRpcStdio | null = null;
  private isPlan = false;
  private readyPromise: Promise<void> | null = null;
  private readonly loadedThreads = new Set<string>();
  private activeTurn: CodexActiveTurn | null = null;

  get busy(): boolean {
    return this.activeTurn !== null;
  }

  private async ensureReady(opts: WarmOptions, isPlan: boolean): Promise<JsonRpcStdio> {
    if (this.client?.alive && this.isPlan === isPlan && this.readyPromise) {
      await this.readyPromise;
      return this.client;
    }
    this.dispose();
    this.isPlan = isPlan;
    const args = [
      '-c', 'features.plugins=false',
      '-c', 'features.remote_plugin=false',
      '-c', 'features.apps=false',
      '-c', 'features.hooks=false',
      '-c', 'features.shell_snapshot=false',
      '-c', 'notify=[]',
      ...mcpDisabledArgs(opts.disabledCodexMcpServers),
      ...(opts.mcpUrl ? ['-c', `mcp_servers.kynflow.url=${JSON.stringify(opts.mcpUrl)}`] : []),
      ...(isPlan ? ['-c', `mcp_servers.kynflow.enabled_tools=${JSON.stringify(KYNFLOW_READONLY_MCP_TOOLS)}`] : []),
      'app-server',
    ];
    const client = new JsonRpcStdio(opts.bin, args, {
      cwd: opts.cwd,
      env: opts.env,
      onNotification: (method, params) => this.handleNotification(method, params),
      onServerRequest: (id, method, params) => this.handleServerRequest(client, id, method, params),
      onClose: (err) => {
        if (this.client === client) {
          this.client = null;
          this.readyPromise = null;
          this.loadedThreads.clear();
        }
        const turn = this.activeTurn;
        if (turn && !turn.settled) {
          turn.settled = true;
          this.activeTurn = null;
          if (turn.aborted) turn.resolve({ aborted: true });
          else turn.resolve({ error: err?.message ?? 'Codex app-server exited' });
        }
      },
    });
    this.client = client;
    this.readyPromise = (async () => {
      try {
        await client.rpc('initialize', { clientInfo: { name: 'kynflow', version: '0.3.0' }, capabilities: {} }, HANDSHAKE_TIMEOUT_MS);
        client.notify('initialized', {});
      } catch (err) {
        if (this.client === client) this.dispose();
        throw new WorkerStartupUnsupportedError(`Codex app-server initialize failed: ${(err as Error).message}`);
      }
    })();
    await this.readyPromise;
    return client;
  }

  private handleServerRequest(client: JsonRpcStdio, id: number | string, method: string, params: Record<string, unknown>) {
    const mode = this.activeTurn?.mode ?? (this.isPlan ? 'plan' : 'auto');
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      client.reply(id, { decision: mode === 'plan' ? 'decline' : 'accept' });
      return;
    }
    if (method === 'mcpServer/elicitation/request') {
      client.reply(
        id,
        mode === 'plan'
          ? { action: 'decline', content: null, _meta: null }
          : { action: 'accept', content: {}, _meta: null },
      );
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      client.reply(id, { permissions: mode === 'plan' ? {} : (asObj(params.permissions) ?? {}), scope: 'turn' });
      return;
    }
    client.replyError(id, -32601, 'Method not supported');
  }

  private handleNotification(method: string, params: Record<string, unknown>) {
    const turn = this.activeTurn;
    if (!turn || turn.settled) return;

    if (method === 'item/started') {
      const item = asObj(params.item);
      if (!item) return;
      const type = String(item.type ?? '');
      const id = String(item.id ?? type);
      if (type === 'agentMessage') {
        turn.itemPhases.set(id, typeof item.phase === 'string' ? item.phase : null);
        return;
      }
      if (type === 'commandExecution') {
        turn.sink.onChunk({ kind: 'tool_start', id, name: 'shell', input: compactText(item.command, 400) });
      } else if (type === 'mcpToolCall') {
        const name = String(item.tool ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool)}` : 'mcp');
        turn.sink.onChunk({ kind: 'tool_start', id, name, input: compactText(item.arguments, 400) });
      } else if (type === 'fileChange') {
        turn.sink.onChunk({ kind: 'tool_start', id, name: 'file_change', input: compactText(item.changes, 400) });
      } else if (type === 'webSearch') {
        turn.sink.onChunk({ kind: 'tool_start', id, name: 'web_search', input: compactText(item.query, 400) });
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const itemId = String(params.itemId ?? '');
      const delta = params.delta;
      if (turn.itemPhases.get(itemId) !== 'commentary' && typeof delta === 'string' && delta) {
        turn.sink.onChunk({ kind: 'text_delta', text: delta });
      }
      return;
    }

    if (method === 'item/completed') {
      const item = asObj(params.item);
      if (!item) return;
      const type = String(item.type ?? '');
      const id = String(item.id ?? type);
      if (type === 'agentMessage') {
        if (item.phase === 'commentary') {
          if (typeof item.text === 'string' && item.text) turn.sink.onChunk({ kind: 'event', text: item.text });
        } else if (typeof item.text === 'string' && item.text) {
          turn.sink.onChunk({ kind: 'text_full', text: item.text });
        }
        return;
      }
      const durationMs = typeof item.durationMs === 'number' ? item.durationMs : undefined;
      if (type === 'commandExecution') {
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined;
        const failed = item.status === 'failed' || (exitCode !== undefined && exitCode !== 0);
        turn.sink.onChunk({
          kind: 'tool_end',
          id,
          name: 'shell',
          output: compactText(item.aggregatedOutput ?? '', 500),
          isError: failed,
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      } else if (type === 'mcpToolCall') {
        const name = String(item.tool ? `${item.server ? `${String(item.server)}.` : ''}${String(item.tool)}` : 'mcp');
        const mcpText = extractTextBlocks(asObj(item.result)?.content);
        const errMsg = asObj(item.error)?.message;
        const output = mcpText
          ? compactText(mcpText, 500)
          : typeof errMsg === 'string' && errMsg
            ? compactText(errMsg, 500)
            : compactText(item.result ?? item.error ?? '', 500);
        const failed = item.status === 'failed' || Boolean(item.error);
        turn.sink.onChunk({
          kind: 'tool_end',
          id,
          name,
          output,
          isError: failed,
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      } else if (type === 'fileChange') {
        turn.sink.onChunk({
          kind: 'tool_end',
          id,
          name: 'file_change',
          output: compactText(item.changes, 500),
          isError: item.status === 'failed',
        });
      } else if (type === 'webSearch') {
        turn.sink.onChunk({
          kind: 'tool_end',
          id,
          name: 'web_search',
          output: compactText(item.query, 500),
          isError: false,
        });
      }
      return;
    }

    if (method === 'error') {
      if (params.willRetry === false || params.willRetry === undefined) {
        const msg = compactText(asObj(params.error)?.message ?? params.message ?? 'Codex error', 500);
        turn.sink.onChunk({ kind: 'error', message: msg });
      }
      return;
    }

    if (method === 'turn/completed') {
      const turnObj = asObj(params.turn);
      const status = String(turnObj?.status ?? '');
      const errMsg = asObj(turnObj?.error)?.message;
      if (status === 'failed' && errMsg) {
        turn.sink.onChunk({ kind: 'error', message: compactText(errMsg, 500) });
      }
      turn.settled = true;
      this.activeTurn = null;
      turn.resolve({ aborted: turn.aborted || status === 'interrupted' });
    }
  }

  async warm(opts: WarmOptions): Promise<void> {
    if (this.activeTurn) return;
    await this.ensureReady(opts, this.client?.alive ? this.isPlan : false);
  }

  async runTurn(req: WorkerTurnRequest, sink: WorkerTurnSink): Promise<WorkerTurnHandle> {
    const client = await this.ensureReady(
      {
        bin: req.bin,
        cwd: req.cwd,
        env: req.env,
        mcpUrl: req.mcpUrl,
        mcpConfigured: req.mcpConfigured,
        disabledCodexMcpServers: req.disabledCodexMcpServers,
      },
      req.mode === 'plan',
    );
    const modeCfg = codexModeParams(req.mode, req.cwd);
    const commonThreadParams: Record<string, unknown> = {
      cwd: req.cwd,
      model: req.model || null,
      approvalPolicy: modeCfg.approvalPolicy,
      ...(modeCfg.approvalsReviewer ? { approvalsReviewer: modeCfg.approvalsReviewer } : {}),
      sandbox: modeCfg.sandbox,
    };

    const startFreshThread = async (): Promise<string> => {
      const res = await client.rpc<{ thread?: { id?: string }; threadId?: string }>('thread/start', commonThreadParams, HANDSHAKE_TIMEOUT_MS);
      const tid = String(res?.thread?.id ?? res?.threadId ?? '');
      if (!tid) throw new Error('Codex thread/start returned no thread id');
      this.loadedThreads.add(tid);
      sink.onChunk({ kind: 'session', id: tid });
      return tid;
    };

    let threadId: string;
    if (!req.cliSessionId) {
      threadId = await startFreshThread();
    } else if (!this.loadedThreads.has(req.cliSessionId)) {
      try {
        const res = await client.rpc<{ thread?: { id?: string }; threadId?: string }>(
          'thread/resume',
          { threadId: req.cliSessionId, ...commonThreadParams, excludeTurns: true },
          HANDSHAKE_TIMEOUT_MS,
        );
        threadId = String(res?.thread?.id ?? res?.threadId ?? req.cliSessionId);
        this.loadedThreads.add(threadId);
        if (threadId !== req.cliSessionId) sink.onChunk({ kind: 'session', id: threadId });
      } catch {
        threadId = await startFreshThread();
      }
    } else {
      threadId = req.cliSessionId;
    }

    let resolveDone!: (result: { error?: string; aborted?: boolean }) => void;
    const done = new Promise<{ error?: string; aborted?: boolean }>((resolve) => {
      resolveDone = resolve;
    });
    const turn: CodexActiveTurn = {
      threadId,
      turnId: '',
      mode: req.mode,
      itemPhases: new Map(),
      sink,
      aborted: false,
      settled: false,
      resolve: resolveDone,
    };
    this.activeTurn = turn;

    const sendInterrupt = () => {
      if (!turn.turnId) return;
      void client.rpc('turn/interrupt', { threadId: turn.threadId, turnId: turn.turnId }, 5000).catch(() => {});
    };

    client
      .rpc<{ turn?: { id?: string }; turnId?: string }>(
        'turn/start',
        {
          threadId,
          input: [{ type: 'text', text: req.prompt }],
          cwd: req.cwd,
          model: req.model || null,
          effort: req.effort !== 'default' ? req.effort : null,
          approvalPolicy: modeCfg.approvalPolicy,
          ...(modeCfg.approvalsReviewer ? { approvalsReviewer: modeCfg.approvalsReviewer } : {}),
          sandboxPolicy: modeCfg.sandboxPolicy,
        },
        HANDSHAKE_TIMEOUT_MS,
      )
      .then((res) => {
        turn.turnId = String(res?.turn?.id ?? res?.turnId ?? '');
        if (turn.aborted && !turn.settled) sendInterrupt();
      })
      .catch((err) => {
        if (turn.settled) return;
        turn.settled = true;
        if (this.activeTurn === turn) this.activeTurn = null;
        turn.resolve(turn.aborted ? { aborted: true } : { error: (err as Error).message });
      });

    const abort = async () => {
      if (turn.settled) return;
      turn.aborted = true;
      sendInterrupt();
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            if (!turn.settled) {
              turn.settled = true;
              if (this.activeTurn === turn) this.activeTurn = null;
              this.dispose();
              turn.resolve({ aborted: true });
            }
            resolve();
          }, 2000);
          t.unref?.();
        }),
      ]);
    };

    return { abort, done };
  }

  dispose() {
    const old = this.client;
    this.client = null;
    this.readyPromise = null;
    this.loadedThreads.clear();
    old?.dispose();
  }
}

export interface AcpPermissionOption {
  optionId: string;
  kind?: string;
}

export interface AcpPermissionParams {
  toolCall?: {
    name?: string;
    kind?: string;
    args?: Record<string, unknown>;
    rawInput?: Record<string, unknown>;
  };
  options?: AcpPermissionOption[];
}

export function evaluateAgyPermission(
  mode: ExtAgentMode,
  params: AcpPermissionParams,
): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  const options = Array.isArray(params.options) ? params.options : [];
  const allowOpt = options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? options[0];
  const rejectOpt = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
  const allowResp = allowOpt
    ? { outcome: { outcome: 'selected' as const, optionId: allowOpt.optionId } }
    : { outcome: { outcome: 'cancelled' as const } };
  const rejectResp = rejectOpt
    ? { outcome: { outcome: 'selected' as const, optionId: rejectOpt.optionId } }
    : { outcome: { outcome: 'cancelled' as const } };

  if (mode === 'bypass') return allowResp;

  const toolCall = params.toolCall;
  const name = String(toolCall?.name ?? '');
  const args = asObj(toolCall?.args) ?? asObj(toolCall?.rawInput) ?? {};
  const kind = String(toolCall?.kind ?? '');

  if (name === 'call_mcp_tool' && isKynflowMcpServer(args.ServerName)) {
    const toolName = String(args.ToolName ?? '');
    if (mode === 'plan') return KYNFLOW_READONLY_MCP_TOOLS.includes(toolName) ? allowResp : rejectResp;
    return allowResp;
  }

  if (mode === 'plan') {
    return kind === 'read' || /^(read|view|list|find|grep|search)/i.test(name) ? allowResp : rejectResp;
  }
  if (mode === 'acceptEdits') {
    return kind === 'read' || kind === 'edit' ? allowResp : rejectResp;
  }
  return kind !== 'delete' ? allowResp : rejectResp;
}

interface AgyActiveTurn {
  sessionId: string;
  mode: ExtAgentMode;
  sink: WorkerTurnSink;
  aborted: boolean;
  settled: boolean;
  emittedRealOutput: boolean;
  transientModelError: boolean;
  attempt: number;
  idleTimer?: NodeJS.Timeout;
  touch: () => void;
  clearTimer: () => void;
  resolve: (result: { error?: string; aborted?: boolean }) => void;
}

class AgyAcpWorker {
  private client: JsonRpcStdio | null = null;
  private readyPromise: Promise<void> | null = null;
  private readonly loadedSessions = new Set<string>();
  private readonly sessionState = new Map<string, { model?: string; mode?: string; thoughtLevel?: string }>();
  private activeTurn: AgyActiveTurn | null = null;
  private readonly turnIdleTimeoutMs: number;

  constructor(opts: { turnIdleTimeoutMs?: number } = {}) {
    this.turnIdleTimeoutMs = opts.turnIdleTimeoutMs ?? ACP_IDLE_TURN_TIMEOUT_MS;
  }

  get busy(): boolean {
    return this.activeTurn !== null;
  }

  private async ensureReady(opts: Pick<WarmOptions, 'bin' | 'cwd' | 'env'>): Promise<JsonRpcStdio> {
    if (this.client?.alive && this.readyPromise) {
      await this.readyPromise;
      return this.client;
    }
    this.dispose();
    const client = new JsonRpcStdio(opts.bin, ['acp'], {
      cwd: opts.cwd,
      env: opts.env,
      onNotification: (method, params) => this.handleNotification(method, params),
      onServerRequest: (id, method, params) => this.handleServerRequest(client, id, method, params),
      onClose: (err) => {
        if (this.client === client) {
          this.client = null;
          this.readyPromise = null;
          this.loadedSessions.clear();
          this.sessionState.clear();
        }
        const turn = this.activeTurn;
        if (turn && !turn.settled) {
          turn.clearTimer();
          turn.settled = true;
          this.activeTurn = null;
          if (turn.aborted) turn.resolve({ aborted: true });
          else turn.resolve({ error: err?.message ?? 'agy acp exited' });
        }
      },
    });
    this.client = client;
    this.readyPromise = (async () => {
      try {
        await client.rpc(
          'initialize',
          { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'kynflow', version: '0.3.0' } },
          HANDSHAKE_TIMEOUT_MS,
        );
      } catch (err) {
        if (this.client === client) this.dispose();
        throw new WorkerStartupUnsupportedError(`agy acp initialize failed: ${(err as Error).message}`);
      }
    })();
    await this.readyPromise;
    return client;
  }

  private handleServerRequest(client: JsonRpcStdio, id: number | string, method: string, params: Record<string, unknown>) {
    if (method === 'session/request_permission') {
      const turn = this.activeTurn;
      if (turn && !turn.settled && (typeof params.sessionId !== 'string' || params.sessionId === turn.sessionId)) {
        turn.touch();
      }
      const mode = turn?.mode ?? 'auto';
      client.reply(id, evaluateAgyPermission(mode, params as AcpPermissionParams));
      return;
    }
    client.replyError(id, -32601, 'Method not supported');
  }

  private handleNotification(method: string, params: Record<string, unknown>) {
    const turn = this.activeTurn;
    if (!turn || turn.settled || method !== 'session/update') return;
    if (typeof params.sessionId === 'string' && params.sessionId !== turn.sessionId) return;
    turn.touch();
    const update = asObj(params.update);
    if (!update) return;
    const kind = String(update.sessionUpdate ?? '');

    if (kind === 'agent_message_chunk') {
      const content = asObj(update.content);
      if (content?.type === 'text' && typeof content.text === 'string' && content.text) {
        if (!turn.emittedRealOutput && ACP_TRANSIENT_MODEL_CHUNK_RE.test(content.text)) {
          turn.transientModelError = true;
          return;
        }
        turn.emittedRealOutput = true;
        turn.sink.onChunk({ kind: 'text_delta', text: content.text });
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      turn.emittedRealOutput = true;
      const args = asObj(update.args) ?? asObj(update.rawInput) ?? {};
      const rawName = String(update.name ?? update.title ?? 'tool');
      const isMcp = rawName === 'call_mcp_tool' && typeof args.ToolName === 'string';
      const serverLabel = isKynflowMcpServer(args.ServerName) ? 'kynflow' : String(args.ServerName ?? '');
      const name = isMcp ? `${serverLabel ? `${serverLabel}.` : ''}${String(args.ToolName)}` : rawName;
      const input = compactText(isMcp ? args.Arguments : (update.args ?? update.rawInput), 400);
      const id = String(update.toolCallId ?? update.id ?? name);
      const status = String(update.status ?? '');
      if (kind === 'tool_call' || status === 'in_progress' || status === 'pending') {
        turn.sink.onChunk({ kind: 'tool_start', id, name, ...(input ? { input } : {}) });
      }
      if (status === 'completed' || status === 'failed' || status === 'error') {
        const output = compactText(update.rawOutput ?? update.content, 500);
        turn.sink.onChunk({
          kind: 'tool_end',
          id,
          name,
          ...(output ? { output } : {}),
          isError: status === 'failed' || status === 'error',
        });
      }
    }
  }

  async warm(opts: Pick<WarmOptions, 'bin' | 'cwd' | 'env'>): Promise<void> {
    if (this.activeTurn) return;
    await this.ensureReady(opts);
  }

  async runTurn(req: WorkerTurnRequest, sink: WorkerTurnSink): Promise<WorkerTurnHandle> {
    const client = await this.ensureReady({ bin: req.bin, cwd: req.cwd, env: req.env });
    const mcpServers = [{ type: 'http', name: 'kynflow', url: req.mcpUrl, headers: [] }];

    const createSession = async (): Promise<string> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await client.rpc<{ sessionId?: string }>('session/new', { cwd: req.cwd, mcpServers }, 30_000);
          const sid = String(res?.sessionId ?? '');
          if (!sid) throw new Error('agy acp session/new returned no sessionId');
          this.loadedSessions.add(sid);
          sink.onChunk({ kind: 'session', id: sid });
          return sid;
        } catch (err) {
          if (attempt === 0 && TRANSIENT_AGY_RE.test((err as Error).message)) {
            await new Promise((r) => setTimeout(r, 1200));
            continue;
          }
          throw err;
        }
      }
      throw new Error('agy acp session/new failed');
    };

    let sid: string;
    if (req.cliSessionId && this.loadedSessions.has(req.cliSessionId)) {
      sid = req.cliSessionId;
    } else if (req.cliSessionId) {
      try {
        const res = await client.rpc<{ sessionId?: string }>(
          'session/resume',
          { sessionId: req.cliSessionId, cwd: req.cwd, mcpServers },
          30_000,
        );
        sid = String(res?.sessionId || req.cliSessionId);
        this.loadedSessions.add(sid);
        if (sid !== req.cliSessionId) sink.onChunk({ kind: 'session', id: sid });
      } catch {
        sid = await createSession();
      }
    } else {
      sid = await createSession();
    }

    const state = this.sessionState.get(sid) ?? {};
    const acpMode = req.mode === 'plan' ? 'plan' : req.mode === 'acceptEdits' ? 'accept-edits' : 'auto';
    if (state.mode !== acpMode) {
      try {
        await client.rpc('session/set_mode', { sessionId: sid, modeId: acpMode }, 10_000);
        state.mode = acpMode;
      } catch {
        /* retry next turn */
      }
    }
    if (req.model && state.model !== req.model) {
      try {
        await client.rpc('session/set_model', { sessionId: sid, modelId: req.model }, 10_000);
        state.model = req.model;
      } catch {
        /* retry next turn */
      }
    }
    const modelEncodesEffort = /-(none|low|medium|high|xhigh|max)$/i.test(req.model ?? '');
    if (req.effort && req.effort !== 'default' && !modelEncodesEffort && state.thoughtLevel !== req.effort) {
      try {
        await client.rpc('session/set_config_option', { sessionId: sid, configId: 'thought_level', value: req.effort }, 10_000);
        state.thoughtLevel = req.effort;
      } catch {
        /* retry next turn */
      }
    }
    this.sessionState.set(sid, state);

    let resolveDone!: (result: { error?: string; aborted?: boolean }) => void;
    const done = new Promise<{ error?: string; aborted?: boolean }>((resolve) => {
      resolveDone = resolve;
    });
    const turn: AgyActiveTurn = {
      sessionId: sid,
      mode: req.mode,
      sink,
      aborted: false,
      settled: false,
      emittedRealOutput: false,
      transientModelError: false,
      attempt: 0,
      clearTimer: () => {
        if (turn.idleTimer) {
          clearTimeout(turn.idleTimer);
          turn.idleTimer = undefined;
        }
      },
      touch: () => {
        turn.clearTimer();
        if (turn.settled || this.turnIdleTimeoutMs <= 0) return;
        turn.idleTimer = setTimeout(() => {
          if (turn.settled) return;
          turn.clearTimer();
          turn.settled = true;
          if (this.activeTurn === turn) this.activeTurn = null;
          client.notify('session/cancel', { sessionId: sid });
          const fallback = setTimeout(() => {
            if (this.client === client && !this.activeTurn) this.dispose();
          }, 3000);
          fallback.unref?.();
          turn.resolve({ error: 'ACP 会话长时间无响应，已自动取消' });
        }, this.turnIdleTimeoutMs);
        turn.idleTimer.unref?.();
      },
      resolve: resolveDone,
    };
    this.activeTurn = turn;

    const retryDelayMs = Math.min(1500, Math.max(50, Math.floor(this.turnIdleTimeoutMs / 2)));
    const runPrompt = (attempt: number) => {
      turn.attempt = attempt;
      turn.transientModelError = false;
      turn.touch();
      client
        .rpc<{ stopReason?: string }>('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: req.prompt }] }, 0)
        .then(async (res) => {
          if (turn.settled) return;
          turn.clearTimer();
          if (turn.transientModelError && !turn.emittedRealOutput) {
            delete state.model;
            this.sessionState.set(sid, state);
            if (attempt === 0 && !turn.aborted) {
              turn.sink.onChunk({ kind: 'event', text: '模型初始化波动，正在自动重试…' });
              await new Promise((r) => setTimeout(r, retryDelayMs));
              if (turn.settled || turn.aborted || !client.alive) {
                if (!turn.settled) {
                  turn.settled = true;
                  if (this.activeTurn === turn) this.activeTurn = null;
                  turn.resolve({ aborted: turn.aborted, ...(turn.aborted ? {} : { error: '模型初始化失败（代理连接波动），请稍后重试' }) });
                }
                return;
              }
              if (req.model) {
                try {
                  await client.rpc('session/set_model', { sessionId: sid, modelId: req.model }, 10_000);
                  state.model = req.model;
                  this.sessionState.set(sid, state);
                } catch {
                  /* retry again on next turn */
                }
              }
              if (turn.settled || turn.aborted || !client.alive) {
                if (!turn.settled) {
                  turn.settled = true;
                  if (this.activeTurn === turn) this.activeTurn = null;
                  turn.resolve({ aborted: turn.aborted, ...(turn.aborted ? {} : { error: '模型初始化失败（代理连接波动），请稍后重试' }) });
                }
                return;
              }
              runPrompt(1);
              return;
            }
            turn.settled = true;
            if (this.activeTurn === turn) this.activeTurn = null;
            turn.resolve({ error: '模型初始化失败（代理连接波动），请稍后重试' });
            return;
          }
          turn.settled = true;
          if (this.activeTurn === turn) this.activeTurn = null;
          turn.resolve({ aborted: turn.aborted || res?.stopReason === 'cancelled' });
        })
        .catch((err) => {
          turn.clearTimer();
          if (turn.settled) return;
          turn.settled = true;
          if (this.activeTurn === turn) this.activeTurn = null;
          turn.resolve(turn.aborted ? { aborted: true } : { error: (err as Error).message });
        });
    };

    runPrompt(0);

    const abort = async () => {
      if (turn.settled) return;
      turn.clearTimer();
      turn.aborted = true;
      client.notify('session/cancel', { sessionId: sid });
      await Promise.race([
        done,
        new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            if (!turn.settled) {
              turn.clearTimer();
              turn.settled = true;
              if (this.activeTurn === turn) this.activeTurn = null;
              this.dispose();
              turn.resolve({ aborted: true });
            }
            resolve();
          }, 2000);
          t.unref?.();
        }),
      ]);
    };

    return { abort, done };
  }

  dispose() {
    this.activeTurn?.clearTimer();
    const old = this.client;
    this.client = null;
    this.readyPromise = null;
    this.loadedSessions.clear();
    this.sessionState.clear();
    old?.dispose();
  }
}

interface ClaudeActiveTurn {
  sink: WorkerTurnSink;
  sawError: boolean;
  aborted: boolean;
  settled: boolean;
  resolve: (result: { error?: string; aborted?: boolean }) => void;
}

class ClaudeStreamWorker {
  private proc: ChildProcess | null = null;
  private rl: Interface | null = null;
  private profileKey = '';
  private stderr = '';
  private activeTurn: ClaudeActiveTurn | null = null;

  get busy(): boolean {
    return this.activeTurn !== null;
  }

  private ensureProcess(req: WorkerTurnRequest): ChildProcess {
    const key = JSON.stringify([req.projectId, req.sessionId, req.mode, req.model ?? '', req.effort, req.mcpUrl]);
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null && this.profileKey === key) {
      return this.proc;
    }
    this.dispose();
    const base = buildCliCommand({
      agentId: 'claude',
      prompt: req.prompt,
      cliSessionId: req.cliSessionId,
      mode: req.mode,
      effort: req.effort,
      model: req.model,
      mcpUrl: req.mcpUrl,
      mcpConfigured: req.mcpConfigured,
    });
    const args = [base.args[0], '--input-format', 'stream-json', ...base.args.slice(1)];
    const proc = spawn(req.bin, args, {
      cwd: req.cwd,
      env: req.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    this.profileKey = key;
    this.stderr = '';

    const rl = createInterface({ input: proc.stdout! });
    this.rl = rl;
    rl.on('line', (line) => {
      const turn = this.activeTurn;
      if (!turn || turn.settled) return;
      const chunks = parseStreamLine('claude', line);
      let sawTurnDone = false;
      for (const chunk of chunks) {
        if (chunk.kind === 'error') turn.sawError = true;
        if (chunk.kind === 'turn_done') sawTurnDone = true;
        else turn.sink.onChunk(chunk);
      }
      if (sawTurnDone) {
        turn.settled = true;
        this.activeTurn = null;
        turn.resolve({ aborted: turn.aborted });
      }
    });
    proc.stderr?.on('data', (d) => {
      this.stderr += String(d);
      if (this.stderr.length > 4000) this.stderr = this.stderr.slice(-4000);
    });
    const onExit = (err?: Error, code?: number | null) => {
      if (this.proc === proc) {
        this.proc = null;
        this.rl?.close();
        this.rl = null;
        this.profileKey = '';
      }
      const turn = this.activeTurn;
      if (turn && !turn.settled) {
        turn.settled = true;
        this.activeTurn = null;
        if (turn.aborted) {
          turn.resolve({ aborted: true });
        } else if (turn.sawError) {
          turn.resolve({});
        } else {
          const tail = this.stderr.trim().split('\n').slice(-6).join('\n');
          turn.resolve({ error: err?.message ?? (tail || `Claude exited (code ${code ?? 'unknown'})`) });
        }
      }
    };
    proc.on('error', (err) => onExit(err));
    proc.on('close', (code) => onExit(undefined, code));
    return proc;
  }

  async runTurn(req: WorkerTurnRequest, sink: WorkerTurnSink): Promise<WorkerTurnHandle> {
    const proc = this.ensureProcess(req);
    let resolveDone!: (result: { error?: string; aborted?: boolean }) => void;
    const done = new Promise<{ error?: string; aborted?: boolean }>((resolve) => {
      resolveDone = resolve;
    });
    const turn: ClaudeActiveTurn = {
      sink,
      sawError: false,
      aborted: false,
      settled: false,
      resolve: resolveDone,
    };
    this.activeTurn = turn;
    try {
      proc.stdin?.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: req.prompt } })}\n`);
    } catch (err) {
      turn.settled = true;
      this.activeTurn = null;
      this.dispose();
      resolveDone({ error: (err as Error).message });
    }
    const abort = async () => {
      if (turn.settled) return;
      turn.aborted = true;
      this.dispose();
      if (!turn.settled) {
        turn.settled = true;
        this.activeTurn = null;
        turn.resolve({ aborted: true });
      }
    };
    return { abort, done };
  }

  dispose() {
    const oldProc = this.proc;
    const oldRl = this.rl;
    this.proc = null;
    this.rl = null;
    this.profileKey = '';
    oldRl?.close();
    if (oldProc) {
      try {
        oldProc.stdin?.end();
      } catch {
        /* already closed */
      }
      killGracefully(oldProc, 0, 1500);
    }
  }
}

export class PersistentWorkerPool {
  private readonly codex = new CodexAppServerWorker();
  private readonly agy: AgyAcpWorker;
  private readonly claude = new ClaudeStreamWorker();
  private readonly disabledAgents = new Set<ExtAgentId>();
  private readonly warming = new Set<ExtAgentId>();
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(opts: { acpTurnIdleTimeoutMs?: number } = {}) {
    this.agy = new AgyAcpWorker({ turnIdleTimeoutMs: opts.acpTurnIdleTimeoutMs });
  }

  isDisabled(agentId: ExtAgentId): boolean {
    return this.disabledAgents.has(agentId);
  }

  private bumpIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.codex.busy && !this.agy.busy && !this.claude.busy) {
        this.dispose();
      } else {
        this.bumpIdleTimer();
      }
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref?.();
  }

  warm(agentId: ExtAgentId, opts: WarmOptions): void {
    if (this.disabledAgents.has(agentId) || this.warming.has(agentId)) return;
    if (agentId !== 'codex' && agentId !== 'agy') return;
    this.warming.add(agentId);
    this.bumpIdleTimer();
    const task = agentId === 'codex' ? this.codex.warm(opts) : this.agy.warm(opts);
    void task
      .catch((err) => {
        if (err instanceof WorkerStartupUnsupportedError) this.disabledAgents.add(agentId);
      })
      .finally(() => {
        this.warming.delete(agentId);
      });
  }

  async runTurn(req: WorkerTurnRequest, sink: WorkerTurnSink): Promise<WorkerTurnHandle> {
    if (this.disabledAgents.has(req.agentId)) {
      throw new WorkerStartupUnsupportedError(`${req.agentId} persistent worker disabled`);
    }
    this.bumpIdleTimer();
    try {
      if (req.agentId === 'codex') return await this.codex.runTurn(req, sink);
      if (req.agentId === 'agy') return await this.agy.runTurn(req, sink);
      return await this.claude.runTurn(req, sink);
    } catch (err) {
      if (err instanceof WorkerStartupUnsupportedError) {
        this.disabledAgents.add(req.agentId);
      }
      throw err;
    }
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.codex.dispose();
    this.agy.dispose();
    this.claude.dispose();
  }
}
