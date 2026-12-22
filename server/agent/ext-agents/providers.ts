import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ExtAgentEffort, ExtAgentId, ExtAgentInfo, ExtAgentMode } from '../../../shared/types.ts';
import { config } from '../../config.ts';
import { findCliBinary, hasKynflowMcp, MCP_URL } from '../extensions.ts';

export const EXT_AGENT_IDS: ExtAgentId[] = ['agy', 'codex', 'claude'];

export interface ExtAgentSpec {
  id: ExtAgentId;
  name: string;
  bin: string;
  install: string;
  configPath: string;
  configs: string[];
  mcpAutoInject: boolean;
  connectArgs: (mcpUrl: string) => string[];
  connectCommand: (mcpUrl: string) => string;
}

const home = homedir();

export const EXT_AGENT_SPECS: Record<ExtAgentId, ExtAgentSpec> = {
  agy: {
    id: 'agy',
    name: 'agy',
    bin: 'agy',
    install: '',
    configPath: '~/.gemini/config/mcp_config.json',
    configs: [join(home, '.gemini', 'config', 'mcp_config.json')],
    mcpAutoInject: false,
    connectArgs: (url) => ['mcp', 'add', '--type', 'http', 'kynflow', url],
    connectCommand: (url) => `agy mcp add --type http kynflow ${url}`,
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    bin: 'codex',
    install: 'npm install -g @openai/codex',
    configPath: '~/.codex/config.toml',
    configs: [join(home, '.codex', 'config.toml')],
    mcpAutoInject: true,
    connectArgs: (url) => ['mcp', 'add', 'kynflow', '--url', url],
    connectCommand: (url) => `codex mcp add kynflow --url ${url}`,
  },
  claude: {
    id: 'claude',
    name: 'Claude',
    bin: 'claude',
    install: 'npm install -g @anthropic-ai/claude-code',
    configPath: '~/.claude.json',
    configs: [join(home, '.claude.json'), join(config.appRoot, '.mcp.json')],
    mcpAutoInject: true,
    connectArgs: (url) => ['mcp', 'add', '--transport', 'http', 'kynflow', url],
    connectCommand: (url) => `claude mcp add --transport http kynflow ${url}`,
  },
};

export function isExtAgentId(value: string): value is ExtAgentId {
  return value === 'agy' || value === 'codex' || value === 'claude';
}

export function detectExtAgents(mcpUrl = MCP_URL): ExtAgentInfo[] {
  return EXT_AGENT_IDS.map((id) => {
    const spec = EXT_AGENT_SPECS[id];
    const installed = Boolean(findCliBinary(spec.bin));
    const mcpConfigured = spec.configs.some(hasKynflowMcp);
    return {
      id,
      name: spec.name,
      bin: spec.bin,
      installed,
      mcpConfigured,
      mcpAutoInject: spec.mcpAutoInject,
      mcpConnectCommand: spec.connectCommand(mcpUrl),
      configPath: spec.configPath,
      install: spec.install,
    };
  });
}

export interface CommandOptions {
  agentId: ExtAgentId;
  prompt: string;
  cliSessionId?: string;
  mode: ExtAgentMode;
  effort: ExtAgentEffort;
  model?: string;
  mcpUrl: string;
  mcpConfigured: boolean;
  disabledCodexMcpServers?: string[];
}

export interface BuiltCommand {
  args: string[];
  stdin?: string;
}

export const KYNFLOW_READONLY_MCP_TOOLS = [
  'get_context',
  'list_boards',
  'read_board',
  'read_guide',
  'view_images',
  'view_video_frames',
  'review_items',
  'inspect_clips',
  'analyze_media',
  'list_workflows',
  'wait_for_items',
];

export const KYNFLOW_WRITE_MCP_TOOLS = [
  'create_board',
  'record_review',
  'generate_image',
  'generate_video',
  'run_workflow',
  'batch_generate_images',
  'batch_generate_videos',
  'cancel_items',
  'write_note',
  'assemble_video',
  'delete_items',
  'move_items',
  'arrange_items',
  'update_items',
  'save_snapshot',
  'capture_frame',
  'crop_image',
  'mark_layout',
];

const AGY_PLAN_MCP_ALLOW = KYNFLOW_READONLY_MCP_TOOLS.map((t) => `mcp(kynflow/${t})`);
const AGY_PLAN_MCP_DENY = KYNFLOW_WRITE_MCP_TOOLS.map((t) => `mcp(kynflow/${t})`);

export function listOtherCodexMcpServers(configPath = EXT_AGENT_SPECS.codex.configs[0]): string[] {
  let text = '';
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const re = /^\s*\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))(?:\.[^\]]+)?\]\s*(?:#.*)?$/;
  for (const line of text.split(/\r?\n/)) {
    const m = re.exec(line);
    if (!m) continue;
    const name = m[1] ?? m[2];
    if (name && name !== 'kynflow') seen.add(name);
  }
  return [...seen];
}

function clampEffortForAgy(effort: ExtAgentEffort): string | null {
  if (!effort || effort === 'default') return null;
  if (/^(none|low|medium|high|xhigh|max)$/i.test(effort)) return effort.toLowerCase();
  return null;
}

export function buildCliCommand(opts: CommandOptions): BuiltCommand {
  const { agentId, prompt, cliSessionId, mode, effort, model, mcpUrl, mcpConfigured, disabledCodexMcpServers } = opts;

  if (agentId === 'agy') {
    const args = ['--output-format', 'stream-json'];
    if (mode === 'bypass') args.push('--dangerously-skip-permissions');
    else if (mode === 'plan') args.push('--mode', 'plan', '--settings', JSON.stringify({ permissions: { allow: AGY_PLAN_MCP_ALLOW, deny: AGY_PLAN_MCP_DENY } }));
    else if (mode === 'acceptEdits') args.push('--mode', 'accept-edits', '--settings', JSON.stringify({ permissions: { allow: ['mcp(kynflow/*)'] } }));
    else args.push('--mode', 'auto', '--settings', JSON.stringify({ permissions: { allow: ['mcp(kynflow/*)'] } }));

    const trimmedModel = model?.trim() ?? '';
    const modelEncodesEffort = /-(none|low|medium|high|xhigh|max)$/i.test(trimmedModel);
    const mappedEffort = modelEncodesEffort ? null : clampEffortForAgy(effort);
    if (mappedEffort) args.push('--effort', mappedEffort);
    if (trimmedModel) args.push('--model', trimmedModel);
    if (cliSessionId) args.push('--conversation', cliSessionId);
    // Go flag package requires `--print=<prompt>` so subsequent flags aren't swallowed as the prompt.
    args.push(`--print=${prompt}`);
    return { args };
  }

  if (agentId === 'codex') {
    const isResume = Boolean(cliSessionId);
    const args = isResume ? ['exec', 'resume', '--json', '--skip-git-repo-check'] : ['exec', '--json', '--skip-git-repo-check'];
    if (mode === 'bypass') {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (mode === 'plan') {
      if (isResume) args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"');
      else args.push('-s', 'read-only', '-c', 'approval_policy="never"');
      args.push('-c', `mcp_servers.kynflow.enabled_tools=${JSON.stringify(KYNFLOW_READONLY_MCP_TOOLS)}`);
    } else if (mode === 'acceptEdits') {
      if (isResume) args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"');
      else args.push('-s', 'workspace-write', '-c', 'approval_policy="never"');
    } else {
      if (isResume) args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approvals_reviewer="auto_review"');
      else args.push('--approve-for-me');
    }
    args.push(
      '-c', 'features.plugins=false',
      '-c', 'features.remote_plugin=false',
      '-c', 'features.apps=false',
      '-c', 'features.hooks=false',
      '-c', 'features.shell_snapshot=false',
      '-c', 'notify=[]',
    );
    for (const srv of disabledCodexMcpServers ?? []) {
      if (!srv || srv === 'kynflow') continue;
      const key = /^[A-Za-z0-9_-]+$/.test(srv) ? srv : JSON.stringify(srv);
      args.push('-c', `mcp_servers.${key}.enabled=false`);
    }
    if (effort !== 'default') args.push('-c', `model_reasoning_effort="${effort}"`);
    if (model?.trim()) args.push('-m', model.trim());
    if (!mcpConfigured) args.push('-c', `mcp_servers.kynflow.url=${JSON.stringify(mcpUrl)}`);
    if (isResume && cliSessionId) args.push(cliSessionId);
    args.push('-');
    return { args, stdin: prompt };
  }

  // Claude Code
  const mcpConfig = JSON.stringify({ mcpServers: { kynflow: { type: 'http', url: mcpUrl } } });
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--mcp-config',
    mcpConfig,
  ];
  if (mode === 'bypass') {
    args.push('--permission-mode', 'bypassPermissions');
  } else if (mode === 'plan') {
    args.push(
      '--permission-mode',
      'plan',
      '--allowedTools',
      KYNFLOW_READONLY_MCP_TOOLS.map((t) => `mcp__kynflow__${t}`).join(','),
      '--disallowedTools',
      KYNFLOW_WRITE_MCP_TOOLS.map((t) => `mcp__kynflow__${t}`).join(','),
    );
  } else if (mode === 'acceptEdits') {
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', 'mcp__kynflow__*');
  } else {
    args.push('--permission-mode', 'auto', '--allowedTools', 'mcp__kynflow__*');
  }
  if (effort !== 'default') args.push('--effort', effort);
  if (model?.trim()) args.push('--model', model.trim());
  if (cliSessionId) args.push('--resume', cliSessionId);
  return { args, stdin: prompt };
}

export type ParsedChunk =
  | { kind: 'session'; id: string }
  | { kind: 'text_delta'; text: string }
  | { kind: 'text_full'; text: string }
  | { kind: 'tool_start'; id: string; name: string; input?: string }
  | { kind: 'tool_end'; id: string; name?: string; output?: string; isError?: boolean; exitCode?: number; durationMs?: number }
  | { kind: 'error'; message: string }
  | { kind: 'event'; text: string }
  | { kind: 'turn_done' };

export function compactText(value: unknown, limit = 600): string {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      const b = asObj(block);
      if (!b) return '';
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      return '';
    })
    .filter(Boolean)
    .join('');
}

function parseClaudeLine(obj: Record<string, unknown>): ParsedChunk[] {
  const out: ParsedChunk[] = [];
  const sessionId = typeof obj.session_id === 'string' ? obj.session_id : undefined;
  if (sessionId) out.push({ kind: 'session', id: sessionId });

  const type = String(obj.type ?? '');
  if (type === 'stream_event') {
    const ev = asObj(obj.event);
    const delta = asObj(ev?.delta);
    if (ev?.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
      out.push({ kind: 'text_delta', text: delta.text });
    }
    return out;
  }

  if (type === 'assistant') {
    const msg = asObj(obj.message);
    const content = msg?.content;
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const block of content) {
        const b = asObj(block);
        if (!b) continue;
        if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
        else if (b.type === 'tool_use') {
          const id = String(b.id ?? b.name ?? 'tool');
          out.push({ kind: 'tool_start', id, name: String(b.name ?? 'tool'), input: compactText(b.input, 400) });
        }
      }
      if (obj.is_api_error_message) {
        out.push({ kind: 'error', message: texts.join('') || 'Claude API error' });
      } else if (texts.length) {
        out.push({ kind: 'text_full', text: texts.join('') });
      }
    }
    return out;
  }

  if (type === 'user') {
    const msg = asObj(obj.message);
    const content = msg?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const b = asObj(block);
        if (b?.type === 'tool_result') {
          const id = String(b.tool_use_id ?? 'tool');
          const resultText = typeof b.content === 'string' ? b.content : extractTextBlocks(b.content) || compactText(b.content, 500);
          out.push({ kind: 'tool_end', id, output: compactText(resultText, 500), isError: Boolean(b.is_error) });
        }
      }
    }
    return out;
  }

  if (type === 'result') {
    if (obj.is_error) {
      out.push({ kind: 'error', message: compactText(obj.result ?? obj.error ?? 'Execution failed', 500) });
    } else if (typeof obj.result === 'string' && obj.result) {
      out.push({ kind: 'text_full', text: obj.result });
    }
    out.push({ kind: 'turn_done' });
    return out;
  }

  if (type === 'error') {
    out.push({ kind: 'error', message: compactText(asObj(obj.error)?.message ?? obj.message ?? obj.error ?? 'Unknown error', 500) });
  }
  return out;
}

function parseCodexLine(obj: Record<string, unknown>): ParsedChunk[] {
  const out: ParsedChunk[] = [];
  const type = String(obj.type ?? '');
  if (type === 'thread.started' && typeof obj.thread_id === 'string') {
    out.push({ kind: 'session', id: obj.thread_id });
    return out;
  }
  if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
    const item = asObj(obj.item);
    if (!item) return out;
    const itemType = String(item.type ?? '');
    const id = String(item.id ?? itemType);
    if (itemType === 'agent_message' && typeof item.text === 'string') {
      if (item.phase === 'commentary') out.push({ kind: 'event', text: item.text });
      else out.push({ kind: 'text_full', text: item.text });
      return out;
    }
    if (itemType === 'reasoning') return out;
    if (itemType === 'error') {
      out.push({ kind: 'error', message: compactText(item.message ?? item.text ?? 'Codex error', 500) });
      return out;
    }
    if (itemType === 'command_execution' || itemType === 'mcp_tool_call' || itemType === 'file_change' || itemType === 'web_search') {
      const name =
        itemType === 'mcp_tool_call'
          ? String(item.tool ? `${item.server ? `${item.server}.` : ''}${item.tool}` : 'mcp')
          : itemType === 'command_execution'
            ? 'shell'
            : itemType;
      const input =
        itemType === 'command_execution'
          ? compactText(item.command, 400)
          : itemType === 'mcp_tool_call'
            ? compactText(item.arguments, 400)
            : compactText(item.changes ?? item.query ?? '', 400);
      if (type === 'item.started' || type === 'item.updated') {
        out.push({ kind: 'tool_start', id, name, input });
      } else {
        const mcpText = itemType === 'mcp_tool_call' ? extractTextBlocks(asObj(item.result)?.content) : '';
        const output =
          itemType === 'command_execution'
            ? compactText(item.aggregated_output, 500)
            : mcpText
              ? compactText(mcpText, 500)
              : compactText(item.result ?? item.error ?? '', 500);
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : undefined;
        const failed = item.status === 'failed' || (exitCode !== undefined && exitCode !== 0) || Boolean(item.error);
        out.push({ kind: 'tool_end', id, name, output, isError: failed, ...(exitCode !== undefined ? { exitCode } : {}) });
      }
      return out;
    }
  }
  if (type === 'turn.completed') {
    out.push({ kind: 'turn_done' });
    return out;
  }
  if (type === 'turn.failed' || type === 'error') {
    out.push({ kind: 'error', message: compactText(asObj(obj.error)?.message ?? obj.message ?? 'Codex error', 500) });
    if (type === 'turn.failed') out.push({ kind: 'turn_done' });
  }
  return out;
}

function parseAgyLine(obj: Record<string, unknown>): ParsedChunk[] {
  const out: ParsedChunk[] = [];
  const stepUpdate = asObj(obj.step_update);
  const resultObj = asObj(obj.result);
  const sid =
    typeof obj.conversation_id === 'string'
      ? obj.conversation_id
      : typeof obj.session_id === 'string'
        ? obj.session_id
        : typeof stepUpdate?.conversation_id === 'string'
          ? stepUpdate.conversation_id
          : typeof resultObj?.conversation_id === 'string'
            ? resultObj.conversation_id
            : typeof asObj(obj.conversation)?.id === 'string'
              ? String(asObj(obj.conversation)?.id)
              : undefined;
  if (sid) out.push({ kind: 'session', id: sid });

  const type = String(obj.type ?? obj.event ?? '');
  if (type === 'stream_event') return parseClaudeLine(obj);

  // Real agy 1.6+ stream-json format: {"event":"step_update","step_update":{...}}
  if (type === 'step_update' && stepUpdate) {
    const stepType = String(stepUpdate.step_type ?? '');
    const state = String(stepUpdate.state ?? '').toUpperCase();
    if (stepType === 'agent_response') {
      if (typeof stepUpdate.text_delta === 'string' && stepUpdate.text_delta) {
        out.push({ kind: 'text_delta', text: stepUpdate.text_delta });
      } else if (typeof stepUpdate.text === 'string' && stepUpdate.text) {
        out.push({ kind: 'text_full', text: stepUpdate.text });
      }
      return out;
    }
    if (stepType === 'user_input' || stepType === 'system_message' || stepType === 'thinking' || !stepType) {
      return out;
    }
    // Tool execution / sub-step events.
    const toolInfo = asObj(stepUpdate.tool_info);
    const params = asObj(toolInfo?.parameters);
    const rawToolName = String(stepUpdate.tool_name ?? toolInfo?.name ?? stepUpdate.name ?? stepType);
    const isMcpCall = rawToolName === 'call_mcp_tool' && typeof params?.ToolName === 'string';
    const toolId = String(stepUpdate.tool_call_id ?? stepUpdate.id ?? stepUpdate.step_index ?? stepType);
    const toolName = isMcpCall ? `${params?.ServerName ? `${String(params.ServerName)}.` : ''}${String(params!.ToolName)}` : rawToolName;
    const rawInput = isMcpCall
      ? params?.Arguments
      : (toolInfo?.parameters ?? stepUpdate.input ?? stepUpdate.arguments ?? stepUpdate.args ?? stepUpdate.tool_input);
    const rawOutput =
      asObj(toolInfo?.error)?.message ??
      toolInfo?.output ??
      toolInfo?.result ??
      stepUpdate.output ??
      stepUpdate.result ??
      stepUpdate.tool_output ??
      stepUpdate.error;
    const toolInput = compactText(rawInput, 400);
    const toolOutput = compactText(rawOutput, 500);
    const exitCode = typeof stepUpdate.exit_code === 'number' ? stepUpdate.exit_code : undefined;
    const durationMs = typeof stepUpdate.duration_seconds === 'number' ? Math.round(stepUpdate.duration_seconds * 1000) : undefined;
    if (state === 'DONE' || state === 'ERROR' || state === 'FAILED') {
      out.push({
        kind: 'tool_end',
        id: toolId,
        name: toolName,
        ...(toolOutput ? { output: toolOutput } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        isError: state === 'ERROR' || state === 'FAILED' || (exitCode !== undefined && exitCode !== 0) || Boolean(stepUpdate.error || toolInfo?.error),
      });
    } else if (state === 'ACTIVE' || state === 'RUNNING' || state === 'PENDING') {
      out.push({ kind: 'tool_start', id: toolId, name: toolName, ...(toolInput ? { input: toolInput } : {}) });
    }
    return out;
  }

  if (type === 'text' || type === 'delta' || type === 'content_delta') {
    if (typeof obj.text === 'string') out.push({ kind: 'text_delta', text: obj.text });
    else if (typeof obj.delta === 'string') out.push({ kind: 'text_delta', text: obj.delta });
    return out;
  }

  if (type === 'assistant' || type === 'message') {
    if (typeof obj.text === 'string' && obj.text) {
      out.push({ kind: 'text_full', text: obj.text });
    } else {
      const chunks = parseClaudeLine({ ...obj, type: 'assistant' });
      out.push(...chunks.filter((c) => c.kind !== 'session'));
    }
    return out;
  }

  if (type === 'tool_use' || type === 'tool_call') {
    const id = String(obj.id ?? obj.tool_call_id ?? obj.name ?? 'tool');
    out.push({ kind: 'tool_start', id, name: String(obj.name ?? obj.tool ?? 'tool'), input: compactText(obj.input ?? obj.arguments ?? obj.args, 400) });
    return out;
  }

  if (type === 'tool_result') {
    const id = String(obj.tool_use_id ?? obj.tool_call_id ?? obj.id ?? 'tool');
    out.push({ kind: 'tool_end', id, output: compactText(obj.output ?? obj.result ?? obj.content, 500), isError: Boolean(obj.is_error || obj.error) });
    return out;
  }

  if (type === 'result') {
    const status = String(resultObj?.status ?? obj.status ?? '').toUpperCase();
    const isErr = Boolean(obj.is_error || resultObj?.is_error || status === 'ERROR' || status === 'FAILED' || resultObj?.error);
    const response =
      typeof resultObj?.response === 'string' && resultObj.response
        ? resultObj.response
        : typeof obj.result === 'string' && obj.result
          ? obj.result
          : typeof obj.response === 'string' && obj.response
            ? obj.response
            : '';
    const denied = Array.isArray(resultObj?.denied_actions) ? resultObj.denied_actions : [];
    if (isErr) {
      out.push({ kind: 'error', message: compactText(resultObj?.error ?? obj.error ?? response ?? 'agy failed', 500) });
    } else if (response) {
      out.push({ kind: 'text_full', text: response });
      out.push({ kind: 'turn_done' });
    } else if (denied.length > 0) {
      const names = denied.map((d) => String(asObj(d)?.display_name ?? asObj(d)?.action ?? 'tool')).join(', ');
      out.push({ kind: 'error', message: `工具权限被拒绝（${names}），可切换到「跳过审批」或检查 CLI 权限配置` });
      out.push({ kind: 'turn_done' });
    } else {
      out.push({ kind: 'turn_done' });
    }
    return out;
  }

  if (type === 'error') {
    out.push({ kind: 'error', message: compactText(asObj(obj.error)?.message ?? obj.message ?? obj.error ?? 'agy error', 500) });
    return out;
  }

  // Generic fallback for unknown JSON shapes that carry a direct response string.
  if (typeof obj.delta === 'string' && obj.delta) out.push({ kind: 'text_delta', text: obj.delta });
  else if (typeof obj.response === 'string' && obj.response) out.push({ kind: 'text_full', text: obj.response });
  return out;
}

export function parseStreamLine(agentId: ExtAgentId, rawLine: string): ParsedChunk[] {
  const line = rawLine.trim();
  if (!line) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    if (/^(jetski:|error:|\[claude-code:|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})/i.test(line)) return [];
    return [{ kind: 'text_delta', text: `${rawLine}\n` }];
  }
  const obj = asObj(parsed);
  if (!obj) return [];
  if (agentId === 'claude') return parseClaudeLine(obj);
  if (agentId === 'codex') return parseCodexLine(obj);
  return parseAgyLine(obj);
}
