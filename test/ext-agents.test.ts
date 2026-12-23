import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import type { CanvasItem, ExtAgentEventData, Task } from '../shared/types.ts';
import { hasKynflowMcp } from '../server/agent/extensions.ts';
import { compressForMcp } from '../server/agent/media.ts';
import { parseAgyModels, readCodexModels } from '../server/agent/ext-agents/models.ts';
import { parseAgyQuota, readCodexQuota } from '../server/agent/ext-agents/quota.ts';
import {
  KYNFLOW_READONLY_MCP_TOOLS,
  buildCliCommand,
  listOtherCodexMcpServers,
  parseStreamLine,
} from '../server/agent/ext-agents/providers.ts';
import { ExtAgentHub } from '../server/agent/ext-agents/runner.ts';
import { evaluateAgyPermission, isKynflowMcpServer } from '../server/agent/ext-agents/workers.ts';

test('hasKynflowMcp ignores project paths and matches real MCP entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-mcp-check-'));
  try {
    const tomlProjectOnly = join(dir, 'project.toml');
    writeFileSync(tomlProjectOnly, '[projects."/Users/me/Desktop/kynflow"]\ntrust_level = "trusted"\n');
    assert.equal(hasKynflowMcp(tomlProjectOnly), false);

    const tomlMcp = join(dir, 'mcp.toml');
    writeFileSync(tomlMcp, '[mcp_servers.kynflow]\nurl = "http://127.0.0.1:8787/mcp"\n');
    assert.equal(hasKynflowMcp(tomlMcp), true);

    const jsonEmpty = join(dir, 'empty.json');
    writeFileSync(jsonEmpty, JSON.stringify({ mcpServers: { other: {} }, note: 'kynflow' }));
    assert.equal(hasKynflowMcp(jsonEmpty), false);

    const jsonMcp = join(dir, 'mcp.json');
    writeFileSync(jsonMcp, JSON.stringify({ mcpServers: { kynflow: { type: 'http', url: 'http://127.0.0.1:8787/mcp' } } }));
    assert.equal(hasKynflowMcp(jsonMcp), true);

    const jsonLocalProjectMcp = join(dir, 'local-project-mcp.json');
    writeFileSync(
      jsonLocalProjectMcp,
      JSON.stringify({ projects: { [process.cwd()]: { mcpServers: { kynflow: { type: 'http', url: 'http://127.0.0.1:8787/mcp' } } } } }),
    );
    assert.equal(hasKynflowMcp(jsonLocalProjectMcp), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listOtherCodexMcpServers parses bare and quoted TOML server names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-codex-cfg-'));
  try {
    const file = join(dir, 'config.toml');
    writeFileSync(
      file,
      [
        '[mcp_servers]',
        '[mcp_servers.node_repl]',
        'command = "node"',
        '[mcp_servers.node_repl.env]',
        'FOO = "1"',
        '[mcp_servers.wx-mini-mcp]',
        'command = "npx"',
        '[mcp_servers."my.custom"]',
        'url = "http://127.0.0.1:9999/mcp"',
        '[mcp_servers.kynflow]',
        'url = "http://127.0.0.1:8787/mcp"',
        '[projects."/tmp/mcp_servers.fake"]',
        'trust_level = "trusted"',
      ].join('\n'),
    );
    assert.deepEqual(listOtherCodexMcpServers(file), ['node_repl', 'wx-mini-mcp', 'my.custom']);
    assert.deepEqual(listOtherCodexMcpServers(join(dir, 'missing.toml')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildCliCommand builds exact flags for agy, codex, and claude', () => {
  const agy = buildCliCommand({
    agentId: 'agy',
    prompt: 'hello board',
    cliSessionId: 'conv-1',
    mode: 'plan',
    effort: 'high',
    model: 'gemini-3',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(agy.args.includes('--output-format'));
  assert.ok(agy.args.includes('stream-json'));
  assert.ok(agy.args.includes('--mode') && agy.args.includes('plan'));
  assert.ok(agy.args.includes('--settings'));
  const agyPlanSettings = JSON.parse(agy.args[agy.args.indexOf('--settings') + 1]) as { permissions: { allow: string[]; deny: string[] } };
  assert.ok(agyPlanSettings.permissions.allow.includes('mcp(kynflow/get_context)'));
  assert.ok(agyPlanSettings.permissions.allow.includes('mcp(kynflow/review_items)'));
  assert.ok(agyPlanSettings.permissions.allow.includes('mcp(kynflow/wait_for_items)'));
  assert.ok(!agyPlanSettings.permissions.allow.includes('mcp(kynflow/*)'));
  assert.ok(agyPlanSettings.permissions.deny.includes('mcp(kynflow/write_note)'));
  assert.ok(agyPlanSettings.permissions.deny.includes('mcp(kynflow/delete_items)'));
  assert.ok(agy.args.includes('--effort') && agy.args.includes('high'));
  assert.ok(agy.args.includes('--model') && agy.args.includes('gemini-3'));
  assert.ok(agy.args.includes('--conversation') && agy.args.includes('conv-1'));
  assert.equal(agy.args[agy.args.length - 1], '--print=hello board');
  assert.equal(agy.stdin, undefined);

  const agyAuto = buildCliCommand({
    agentId: 'agy',
    prompt: 'auto board',
    mode: 'auto',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  const agyAutoSettings = JSON.parse(agyAuto.args[agyAuto.args.indexOf('--settings') + 1]) as { permissions: { allow: string[] } };
  assert.deepEqual(agyAutoSettings.permissions.allow, ['mcp(kynflow/*)']);

  const agyAccept = buildCliCommand({
    agentId: 'agy',
    prompt: 'edit board',
    mode: 'acceptEdits',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  const agyAcceptSettings = JSON.parse(agyAccept.args[agyAccept.args.indexOf('--settings') + 1]) as { permissions: { allow: string[] } };
  assert.deepEqual(agyAcceptSettings.permissions.allow, ['mcp(kynflow/*)']);

  const agyBypass = buildCliCommand({
    agentId: 'agy',
    prompt: 'bypass board',
    mode: 'bypass',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(!agyBypass.args.includes('--settings'));
  assert.ok(agyBypass.args.includes('--dangerously-skip-permissions'));

  const codexNew = buildCliCommand({
    agentId: 'codex',
    prompt: 'draw a cat',
    mode: 'auto',
    effort: 'medium',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: false,
    disabledCodexMcpServers: ['node_repl', 'wx-mini-mcp', 'kynflow'],
  });
  assert.deepEqual(codexNew.args.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', '--approve-for-me']);
  assert.ok(codexNew.args.includes('features.plugins=false'));
  assert.ok(codexNew.args.includes('features.remote_plugin=false'));
  assert.ok(codexNew.args.includes('features.apps=false'));
  assert.ok(codexNew.args.includes('features.hooks=false'));
  assert.ok(codexNew.args.includes('features.shell_snapshot=false'));
  assert.ok(codexNew.args.includes('notify=[]'));
  assert.ok(codexNew.args.includes('mcp_servers.node_repl.enabled=false'));
  assert.ok(codexNew.args.includes('mcp_servers.wx-mini-mcp.enabled=false'));
  assert.ok(!codexNew.args.includes('mcp_servers.kynflow.enabled=false'));
  assert.ok(codexNew.args.some((a) => a.includes('mcp_servers.kynflow.url="http://127.0.0.1:8787/mcp"')));
  assert.equal(codexNew.args[codexNew.args.length - 1], '-');
  assert.equal(codexNew.stdin, 'draw a cat');

  const codexAutoResume = buildCliCommand({
    agentId: 'codex',
    prompt: 'continue',
    cliSessionId: 'thread-auto',
    mode: 'auto',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(codexAutoResume.args.includes('sandbox_mode="workspace-write"'));
  assert.ok(codexAutoResume.args.includes('approvals_reviewer="auto_review"'));

  const codexAcceptNew = buildCliCommand({
    agentId: 'codex',
    prompt: 'edit',
    mode: 'acceptEdits',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(codexAcceptNew.args.includes('-s') && codexAcceptNew.args.includes('workspace-write'));
  assert.ok(codexAcceptNew.args.includes('approval_policy="never"'));

  const codexAcceptResume = buildCliCommand({
    agentId: 'codex',
    prompt: 'edit again',
    cliSessionId: 'thread-edit',
    mode: 'acceptEdits',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(codexAcceptResume.args.includes('sandbox_mode="workspace-write"'));
  assert.ok(codexAcceptResume.args.includes('approval_policy="never"'));

  const codexPlanNew = buildCliCommand({
    agentId: 'codex',
    prompt: 'plan only',
    mode: 'plan',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(codexPlanNew.args.includes('-s') && codexPlanNew.args.includes('read-only'));
  assert.ok(codexPlanNew.args.includes('approval_policy="never"'));
  const planToolsNew = codexPlanNew.args.find((a) => a.startsWith('mcp_servers.kynflow.enabled_tools=')) ?? '';
  assert.ok(planToolsNew.includes('"get_context"') && !planToolsNew.includes('"write_note"'));

  const codexConfiguredOverride = buildCliCommand({
    agentId: 'codex',
    prompt: 'desktop port',
    mode: 'auto',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:60214/mcp',
    mcpConfigured: true,
  });
  assert.ok(codexConfiguredOverride.args.includes('mcp_servers.kynflow.url="http://127.0.0.1:60214/mcp"'));

  const codexResume = buildCliCommand({
    agentId: 'codex',
    prompt: 'refine it',
    cliSessionId: 'thread-99',
    mode: 'plan',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.deepEqual(codexResume.args.slice(0, 3), ['exec', 'resume', '--json']);
  assert.ok(codexResume.args.includes('sandbox_mode="read-only"'));
  assert.ok(codexResume.args.includes('approval_policy="never"'));
  assert.ok(codexResume.args.includes(`mcp_servers.kynflow.enabled_tools=${JSON.stringify(KYNFLOW_READONLY_MCP_TOOLS)}`));
  assert.ok(codexResume.args.includes('thread-99'));
  assert.ok(!codexResume.args.includes('-s'));

  const claude = buildCliCommand({
    agentId: 'claude',
    prompt: 'inspect board',
    cliSessionId: 'sess-7',
    mode: 'bypass',
    effort: 'low',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: false,
  });
  assert.ok(claude.args.includes('--mcp-config'));
  assert.ok(claude.args.includes('--permission-mode') && claude.args.includes('bypassPermissions'));
  assert.ok(claude.args.includes('--resume') && claude.args.includes('sess-7'));
  assert.equal(claude.stdin, 'inspect board');

  const claudeAuto = buildCliCommand({
    agentId: 'claude',
    prompt: 'auto',
    mode: 'auto',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.equal(claudeAuto.args[claudeAuto.args.indexOf('--allowedTools') + 1], 'mcp__kynflow__*');

  const claudeAccept = buildCliCommand({
    agentId: 'claude',
    prompt: 'accept',
    mode: 'acceptEdits',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.equal(claudeAccept.args[claudeAccept.args.indexOf('--allowedTools') + 1], 'mcp__kynflow__*');

  const claudePlan = buildCliCommand({
    agentId: 'claude',
    prompt: 'plan',
    mode: 'plan',
    effort: 'default',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  const claudeAllowed = claudePlan.args[claudePlan.args.indexOf('--allowedTools') + 1] ?? '';
  const claudeDisallowed = claudePlan.args[claudePlan.args.indexOf('--disallowedTools') + 1] ?? '';
  assert.ok(claudeAllowed.includes('mcp__kynflow__get_context') && !claudeAllowed.includes('mcp__kynflow__write_note'));
  assert.ok(
    claudeDisallowed.includes('mcp__kynflow__write_note') &&
      claudeDisallowed.includes('mcp__kynflow__generate_image') &&
      claudeDisallowed.includes('mcp__kynflow__delete_items'),
  );
});

test('parseStreamLine parses claude, codex, and agy JSONL events', () => {
  assert.deepEqual(
    parseStreamLine('claude', JSON.stringify({ type: 'stream_event', session_id: 'c1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } })),
    [
      { kind: 'session', id: 'c1' },
      { kind: 'text_delta', text: 'Hi' },
    ],
  );

  assert.deepEqual(parseStreamLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 't1' })), [{ kind: 'session', id: 't1' }]);
  assert.deepEqual(
    parseStreamLine('codex', JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done!' } })),
    [{ kind: 'text_full', text: 'Done!' }],
  );
  assert.deepEqual(
    parseStreamLine(
      'codex',
      JSON.stringify({ type: 'item.completed', item: { id: 'cmd1', type: 'command_execution', command: 'ls -la', aggregated_output: 'ok', exit_code: 0 } }),
    ),
    [{ kind: 'tool_end', id: 'cmd1', name: 'shell', output: 'ok', isError: false, exitCode: 0 }],
  );

  assert.deepEqual(
    parseStreamLine('agy', JSON.stringify({ type: 'tool_use', conversation_id: 'a1', id: 'u1', name: 'get_context', input: {} })),
    [
      { kind: 'session', id: 'a1' },
      { kind: 'tool_start', id: 'u1', name: 'get_context', input: '{}' },
    ],
  );

  // Real agy 1.6+ stream-json format (`event: "step_update"` and nested `result.response`).
  assert.deepEqual(
    parseStreamLine(
      'agy',
      JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'a2', step_index: 13, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'OK' },
      }),
    ),
    [
      { kind: 'session', id: 'a2' },
      { kind: 'text_delta', text: 'OK' },
    ],
  );
  assert.deepEqual(
    parseStreamLine('agy', JSON.stringify({ event: 'result', result: { conversation_id: 'a2', status: 'SUCCESS', response: 'OK\n' } })),
    [
      { kind: 'session', id: 'a2' },
      { kind: 'text_full', text: 'OK\n' },
      { kind: 'turn_done' },
    ],
  );
  assert.deepEqual(
    parseStreamLine('agy', JSON.stringify({ event: 'result', result: { conversation_id: 'a2', status: 'ERROR', error: 'quota exceeded' } })),
    [
      { kind: 'session', id: 'a2' },
      { kind: 'error', message: 'quota exceeded' },
    ],
  );

  // Real agy step_update tool_info schema (including call_mcp_tool -> kynflow.get_context).
  assert.deepEqual(
    parseStreamLine(
      'agy',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'a3',
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'kynflow', ToolName: 'get_context', Arguments: { verbose: true } } },
        },
      }),
    ),
    [
      { kind: 'session', id: 'a3' },
      { kind: 'tool_start', id: '2', name: 'kynflow.get_context', input: JSON.stringify({ verbose: true }, null, 2) },
    ],
  );
  assert.deepEqual(
    parseStreamLine(
      'agy',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'a3',
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          duration_seconds: 0.228,
          tool_info: {
            name: 'call_mcp_tool',
            parameters: { ServerName: 'kynflow', ToolName: 'get_context', Arguments: {} },
            output: 'board info',
          },
        },
      }),
    ),
    [
      { kind: 'session', id: 'a3' },
      { kind: 'tool_end', id: '2', name: 'kynflow.get_context', output: 'board info', durationMs: 228, isError: false },
    ],
  );
  assert.deepEqual(
    parseStreamLine(
      'agy',
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'a3',
          step_index: 2,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'call_mcp_tool',
          tool_info: {
            name: 'call_mcp_tool',
            parameters: { ServerName: 'kynflow', ToolName: 'get_context', Arguments: {} },
            error: { type: 'TOOL_ERROR', message: 'permission denied' },
          },
        },
      }),
    ),
    [
      { kind: 'session', id: 'a3' },
      { kind: 'tool_end', id: '2', name: 'kynflow.get_context', output: 'permission denied', isError: true },
    ],
  );
  assert.deepEqual(
    parseStreamLine(
      'agy',
      JSON.stringify({
        event: 'result',
        result: { conversation_id: 'a3', status: 'SUCCESS', response: '', denied_actions: [{ action: 'mcp', display_name: 'McpTool' }] },
      }),
    ),
    [
      { kind: 'session', id: 'a3' },
      { kind: 'error', message: '工具权限被拒绝（McpTool），可切换到「跳过审批」或检查 CLI 权限配置' },
      { kind: 'turn_done' },
    ],
  );

  // turn_done markers for early turn finalization (prevents Codex post-turn hangs).
  assert.deepEqual(parseStreamLine('codex', JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 } })), [{ kind: 'turn_done' }]);
  assert.deepEqual(parseStreamLine('codex', JSON.stringify({ type: 'turn.failed', error: { message: 'boom' } })), [
    { kind: 'error', message: 'boom' },
    { kind: 'turn_done' },
  ]);
  assert.deepEqual(parseStreamLine('claude', JSON.stringify({ type: 'result', session_id: 'c3', result: 'Done' })), [
    { kind: 'session', id: 'c3' },
    { kind: 'text_full', text: 'Done' },
    { kind: 'turn_done' },
  ]);

  // Codex commentary & readable MCP tool result.
  assert.deepEqual(
    parseStreamLine(
      'codex',
      JSON.stringify({ type: 'item.completed', item: { id: 'm0', type: 'agent_message', phase: 'commentary', text: 'Checking board' } }),
    ),
    [{ kind: 'event', text: 'Checking board' }],
  );
  assert.deepEqual(
    parseStreamLine(
      'codex',
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'mcp1',
          type: 'mcp_tool_call',
          server: 'kynflow',
          tool: 'get_context',
          arguments: {},
          result: { content: [{ type: 'text', text: 'Canvas: Demo' }] },
          status: 'completed',
        },
      }),
    ),
    [{ kind: 'tool_end', id: 'mcp1', name: 'kynflow.get_context', output: 'Canvas: Demo', isError: false }],
  );

  // Claude assistant API error message must become error (not duplicate assistant text).
  assert.deepEqual(
    parseStreamLine(
      'claude',
      JSON.stringify({
        type: 'assistant',
        session_id: 'c2',
        is_api_error_message: true,
        message: { content: [{ type: 'text', text: 'API Error: 402 Insufficient Balance' }] },
      }),
    ),
    [
      { kind: 'session', id: 'c2' },
      { kind: 'error', message: 'API Error: 402 Insufficient Balance' },
    ],
  );

  // Diagnostic non-JSON stdout noise must be ignored.
  assert.deepEqual(parseStreamLine('agy', 'jetski: no output produced — tool denied'), []);
  assert.deepEqual(parseStreamLine('agy', 'error: Eligibility check failed: EOF'), []);
  assert.deepEqual(parseStreamLine('claude', '[claude-code:unrecognized_model] {"model":"x"}'), []);
  assert.deepEqual(parseStreamLine('codex', '2026-12-22T09:15:09.435977Z ERROR codex_models_manager: timed out'), []);
});

test('ExtAgentHub finishes immediately on codex turn.completed even if CLI hangs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-ext-hang-'));
  const pidFile = join(dir, 'child.pid');
  const sentAtFile = join(dir, 'sent-at');
  const fakeCodex = join(dir, 'fake-codex');
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't-hang' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'FAST_OK', phase: 'final_answer' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
fs.writeFileSync(${JSON.stringify(sentAtFile)}, String(Date.now()));
const timer = setTimeout(() => {}, 30000);
process.on('SIGTERM', () => { clearTimeout(timer); process.exit(0); });
`,
  );
  chmodSync(fakeCodex, 0o755);

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    codexConfigPath: join(dir, 'missing.toml'),
    resolveBin: () => fakeCodex,
    checkMcp: () => true,
  });

  try {
    const t0 = Date.now();
    await hub.send('proj_hang', 'codex', { text: 'hi', mode: 'plan' });
    let done = await hub.view('proj_hang', 'codex');
    while (done.running && Date.now() - t0 < 10000) {
      await new Promise((r) => setTimeout(r, 25));
      done = await hub.view('proj_hang', 'codex');
    }
    const doneAt = Date.now();
    assert.equal(done.running, false);
    const sentAt = Number(readFileSync(sentAtFile, 'utf8'));
    assert.ok(doneAt - sentAt < 3000, `expected completion soon after turn.completed (<3000ms), got ${doneAt - sentAt}ms`);
    assert.ok(doneAt - t0 < 15000, `expected total elapsed <15000ms, got ${doneAt - t0}ms`);
    assert.equal(done.cliSessionId, 't-hang');
    assert.ok(done.entries.some((e) => e.kind === 'assistant' && e.text === 'FAST_OK'));
  } finally {
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'));
      if (pid > 0) process.kill(pid, 'SIGTERM');
    } catch {
      /* already exited */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExtAgentHub retries once on transient agy startup error and cleans empty placeholders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-ext-retry-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const counterFile = join(dir, 'count');
  const fakeAgy = join(dir, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('fs');
const count = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(counterFile)}, String(count + 1));
if (count === 0) {
  console.log(JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'invalid model selection (--model "gemini-helium-medium" --effort ""): model gemini-helium-medium is not recognized as a known model or custom model in settings' } }));
  process.exit(1);
}
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-retry-1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'RETRY_OK' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-retry-1', status: 'SUCCESS', response: 'RETRY_OK' } }));
`,
  );
  chmodSync(fakeAgy, 0o755);

  // Seed an orphaned empty assistant entry on disk.
  writeFileSync(
    join(dataDir, 'proj_clean__agy.json'),
    JSON.stringify({
      current: 's1',
      sessions: [
        {
          id: 's1',
          agentId: 'agy',
          title: 'old',
          createdAt: 1,
          updatedAt: 1,
          entries: [
            { id: 'u1', kind: 'user', text: 'hi', at: 1 },
            { id: 'a_empty', kind: 'assistant', text: '', at: 2 },
          ],
        },
      ],
    }),
  );

  const events: ExtAgentEventData[] = [];
  const hub = new ExtAgentHub((e) => events.push(e), {
    dataDir,
    resolveBin: () => fakeAgy,
    checkMcp: () => true,
  });

  const waitIdle = async (projectId: string) => {
    for (let i = 0; i < 250; i++) {
      const v = await hub.view(projectId, 'agy');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error('timed out waiting for fake agy retry');
  };

  try {
    const cleaned = await hub.view('proj_clean', 'agy');
    assert.equal(cleaned.entries.length, 1);
    assert.equal(cleaned.entries[0].kind, 'user');

    await hub.send('proj_retry', 'agy', { text: 'test retry', mode: 'auto', model: 'gemini-helium-medium' });
    const done = await waitIdle('proj_retry');
    assert.equal(Number(readFileSync(counterFile, 'utf8')), 2);
    assert.equal(done.cliSessionId, 'agy-retry-1');
    assert.ok(done.entries.some((e) => e.kind === 'event' && e.text.includes('重试')));
    assert.ok(done.entries.some((e) => e.kind === 'assistant' && e.text === 'RETRY_OK' && !e.error));
    assert.ok(existsSync(join(dataDir, 'proj_retry__agy.json')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExtAgentHub streams output, persists cliSessionId, and resumes turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-ext-hub-'));
  const fakeBin = join(dir, 'fake-claude');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
let input = '';
process.stdin.on('data', (d) => input += d);
process.stdin.on('end', () => {
  const resumed = args.includes('--resume');
  console.log(JSON.stringify({ type: 'system', session_id: 'cli-sess-42' }));
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'get_context', input: { ok: true } }] } }));
  console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'board ready' }] } }));
  console.log(JSON.stringify({ type: 'result', session_id: 'cli-sess-42', result: (resumed ? 'RESUMED:' : 'FIRST:') + input.trim() }));
});
`,
  );
  chmodSync(fakeBin, 0o755);

  const events: ExtAgentEventData[] = [];
  const hub = new ExtAgentHub((e) => events.push(e), {
    dataDir: join(dir, 'data'),
    resolveBin: () => fakeBin,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('proj1', 'claude');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake cli');
  };

  try {
    await hub.send('proj1', 'claude', { text: 'hello' });
    const first = await waitIdle();
    assert.equal(first.cliSessionId, 'cli-sess-42');
    assert.ok(first.entries.some((e) => e.kind === 'tool' && e.name === 'get_context' && e.status === 'done'));
    assert.ok(first.entries.some((e) => e.kind === 'assistant' && e.text.includes('FIRST:hello')));

    await hub.send('proj1', 'claude', { text: 'again' });
    const second = await waitIdle();
    assert.ok(second.entries.some((e) => e.kind === 'assistant' && e.text.includes('RESUMED:again')));
    assert.ok(events.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseAgyModels and readCodexModels parse real CLI model listings and efforts', () => {
  const agy = parseAgyModels(
    'Fetching available models...\n' +
      'gemini-4-neon-low\tGemini Neon (Low)\n' +
      'gemini-4-neon-high\tGemini Neon (High)\n' +
      'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n' +
      'gemini-pro-orchestrator-neon\tOrchestrator (Neon)\n',
  );
  assert.deepEqual(agy, [
    {
      id: 'gemini-4-neon-high',
      label: 'Gemini Neon',
      group: 'Gemini',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      effortVariants: { low: 'gemini-4-neon-low', high: 'gemini-4-neon-high' },
    },
    {
      id: 'claude-opus-5-5-high',
      label: 'Claude Opus 5.5',
      group: 'Claude',
      efforts: ['high'],
      defaultEffort: 'high',
      effortVariants: { high: 'claude-opus-5-5-high' },
    },
    {
      id: 'gemini-pro-orchestrator-neon',
      label: 'Orchestrator (Neon)',
      group: 'Orchestrator',
    },
  ]);

  // agy command should not duplicate --effort when model ID already encodes it.
  const agyCmd = buildCliCommand({
    agentId: 'agy',
    prompt: 'hi',
    mode: 'auto',
    effort: 'low',
    model: 'gemini-4-neon-high',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: true,
  });
  assert.ok(!agyCmd.args.includes('--effort'));

  const dir = mkdtempSync(join(tmpdir(), 'kynflow-codex-models-'));
  try {
    const file = join(dir, 'models_cache.json');
    writeFileSync(
      file,
      JSON.stringify({
        models: [
          {
            slug: 'gpt-6.3-astra',
            display_name: 'GPT-6.3-Astra',
            visibility: 'list',
            default_reasoning_level: 'low',
            supported_reasoning_levels: ['low', 'high', 'ultra', 'persistent'],
          },
          { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide' },
        ],
      }),
    );
    assert.deepEqual(readCodexModels(file), [
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        efforts: ['low', 'high', 'ultra', 'persistent'],
        defaultEffort: 'low',
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseAgyQuota and readCodexQuota parse 5h and weekly limits', () => {
  const agy = parseAgyQuota(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'g-w', window: 'weekly', remaining_fraction: 0.21, reset_time: '2026-12-27T16:58:08Z' },
                { id: 'g-5h', window: '5h', remaining_fraction: 0.84, reset_time: '2026-12-22T10:45:22Z' },
              ],
            },
          ],
        },
      },
    }),
  );
  assert.equal(agy.length, 2);
  assert.equal(agy[0].window, 'weekly');
  assert.equal(agy[0].remainingFraction, 0.21);
  assert.equal(agy[1].window, '5h');
  assert.equal(agy[1].remainingFraction, 0.84);

  const dir = mkdtempSync(join(tmpdir(), 'kynflow-codex-quota-'));
  try {
    const file = join(dir, 'rollout.jsonl');
    writeFileSync(
      file,
      `${JSON.stringify({
        timestamp: '2026-12-22T08:00:00Z',
        payload: {
          rate_limits: {
            plan_type: 'plus',
            primary: { used_percent: 50, window_minutes: 300, resets_at: 1797936057 },
            secondary: { used_percent: 61, window_minutes: 10080, resets_at: 1798344405 },
          },
        },
      })}\n`,
    );
    const codex = readCodexQuota(dir);
    assert.equal(codex.plan, 'plus');
    assert.equal(codex.buckets.length, 2);
    assert.equal(codex.buckets[0].window, '5h');
    assert.equal(codex.buckets[0].remainingFraction, 0.5);
    assert.equal(codex.buckets[1].window, 'weekly');
    assert.ok(Math.abs(codex.buckets[1].remainingFraction - 0.39) < 1e-6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evaluateAgyPermission enforces all four modes for Kynflow MCP and local tools', () => {
  const opts = [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'reject', kind: 'reject_once' },
  ];
  const mcpCall = (toolName: string) => ({
    toolCall: { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'kynflow', ToolName: toolName, Arguments: {} } },
    options: opts,
  });
  const localCall = (name: string, kind: string) => ({ toolCall: { name, kind, args: {} }, options: opts });
  const outcomeOf = (mode: 'auto' | 'acceptEdits' | 'plan' | 'bypass', params: Parameters<typeof evaluateAgyPermission>[1]) => {
    const res = evaluateAgyPermission(mode, params).outcome;
    return res.outcome === 'selected' ? res.optionId : 'cancelled';
  };

  assert.equal(outcomeOf('bypass', mcpCall('delete_items')), 'allow');
  assert.equal(outcomeOf('bypass', localCall('rm', 'delete')), 'allow');

  assert.equal(outcomeOf('plan', mcpCall('get_context')), 'allow');
  assert.equal(outcomeOf('plan', mcpCall('write_note')), 'reject');
  assert.equal(outcomeOf('plan', mcpCall('delete_items')), 'reject');
  assert.equal(outcomeOf('plan', localCall('read_file', 'read')), 'allow');
  assert.equal(outcomeOf('plan', localCall('edit_file', 'edit')), 'reject');
  assert.equal(outcomeOf('plan', localCall('run_command', 'execute')), 'reject');

  assert.equal(outcomeOf('acceptEdits', mcpCall('write_note')), 'allow');
  assert.equal(outcomeOf('acceptEdits', localCall('read_file', 'read')), 'allow');
  assert.equal(outcomeOf('acceptEdits', localCall('edit_file', 'edit')), 'allow');
  assert.equal(outcomeOf('acceptEdits', localCall('run_command', 'execute')), 'reject');
  assert.equal(outcomeOf('acceptEdits', localCall('rm', 'delete')), 'reject');

  assert.equal(outcomeOf('auto', mcpCall('write_note')), 'allow');
  assert.equal(outcomeOf('auto', localCall('run_command', 'execute')), 'allow');
  assert.equal(outcomeOf('auto', localCall('rm', 'delete')), 'reject');

  assert.equal(isKynflowMcpServer('kynflow'), true);
  assert.equal(isKynflowMcpServer('kynflow_ecbd4955'), true);
  assert.equal(isKynflowMcpServer('other_1234'), false);
  const hashedMcpCall = (toolName: string) => ({
    toolCall: { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: 'kynflow_ecbd4955', ToolName: toolName, Arguments: {} } },
    options: opts,
  });
  assert.equal(outcomeOf('plan', hashedMcpCall('get_context')), 'allow');
  assert.equal(outcomeOf('plan', hashedMcpCall('write_note')), 'reject');
  assert.equal(outcomeOf('acceptEdits', hashedMcpCall('write_note')), 'allow');
});

test('ExtAgentHub reuses persistent codex app-server across turns and restarts for plan mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-codex-app-'));
  const logFile = join(dir, 'events.jsonl');
  const fakeCodex = join(dir, 'fake-codex');
  writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const rec = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), ...entry }) + '\\n');
let turnN = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (!msg.method) return;
  rec({ method: msg.method, id: msg.id });
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake' } }));
  } else if (msg.method === 'thread/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } }));
  } else if (msg.method === 'thread/resume') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: msg.params.threadId } } }));
  } else if (msg.method === 'turn/start') {
    turnN++;
    const tid = 'turn-' + turnN;
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'c' + tid, type: 'agentMessage', phase: 'commentary' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'c' + tid, delta: 'IGNORE_COMMENTARY' } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'c' + tid, type: 'agentMessage', phase: 'commentary', text: 'Checking' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'mcp' + tid, type: 'mcpToolCall', server: 'kynflow', tool: 'get_context', arguments: {} } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'mcp' + tid, type: 'mcpToolCall', server: 'kynflow', tool: 'get_context', status: 'completed', durationMs: 12, result: { content: [{ type: 'text', text: 'Board OK' }] } } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/started', params: { item: { id: 'a' + tid, type: 'agentMessage', phase: 'final_answer' } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'a' + tid, delta: 'PID:' + process.pid + ':' } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'a' + tid, delta: tid } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: tid, status: 'completed' } } }));
  }
});
`,
  );
  chmodSync(fakeCodex, 0o755);

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    codexConfigPath: join(dir, 'missing.toml'),
    persistent: true,
    resolveBin: () => fakeCodex,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('p_codex', 'codex');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake codex app-server');
  };

  try {
    await hub.send('p_codex', 'codex', { text: 'one', mode: 'auto', model: 'gpt-6.3-astra', effort: 'low' });
    const v1 = await waitIdle();
    assert.equal(v1.cliSessionId, 'thr-1');
    const a1 = v1.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a1 && a1.kind === 'assistant' && a1.text.includes(':turn-1') && !a1.text.includes('IGNORE_COMMENTARY'));
    assert.ok(v1.entries.some((e) => e.kind === 'event' && e.text === 'Checking'));
    assert.ok(v1.entries.some((e) => e.kind === 'tool' && e.name === 'kynflow.get_context' && e.output === 'Board OK'));

    await hub.send('p_codex', 'codex', { text: 'two', mode: 'auto', model: 'gpt-6.3-astra', effort: 'low' });
    const v2 = await waitIdle();
    const a2 = v2.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a2 && a2.kind === 'assistant' && a2.text.includes(':turn-2'));

    await hub.send('p_codex', 'codex', { text: 'three', mode: 'plan', model: 'gpt-6.3-astra', effort: 'low' });
    const v3 = await waitIdle();
    const a3 = v3.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a3 && a3.kind === 'assistant' && a3.text.includes(':turn-1'));

    const records = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { pid: number; argv: string[]; method: string });
    const starts = records.filter((r) => r.method === 'thread/start');
    const resumes = records.filter((r) => r.method === 'thread/resume');
    const turns = records.filter((r) => r.method === 'turn/start');
    assert.equal(starts.length, 1);
    assert.equal(resumes.length, 1);
    assert.equal(turns[0].pid, turns[1].pid);
    assert.notEqual(turns[1].pid, turns[2].pid);
    assert.ok(turns[2].argv.some((a) => a.startsWith('mcp_servers.kynflow.enabled_tools=')));
  } finally {
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExtAgentHub reuses persistent agy acp worker across mode switches and enforces permissions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-agy-acp-'));
  const logFile = join(dir, 'acp.jsonl');
  const fakeAgy = join(dir, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const rec = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, ...entry }) + '\\n');
let permWaiter = null;
let promptCount = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method && permWaiter) {
    const fn = permWaiter; permWaiter = null; fn(msg.result); return;
  }
  rec({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } }));
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/prompt') {
    promptCount++;
    const toolName = promptCount === 1 ? 'get_context' : 'write_note';
    const serverName = promptCount === 1 ? 'kynflow_ecbd4955' : 'kynflow';
    const callId = 'c-' + promptCount;
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: callId, name: 'call_mcp_tool', args: { ServerName: serverName, ToolName: toolName, Arguments: {} }, status: 'in_progress' } } }));
    permWaiter = (result) => {
      const choice = result?.outcome?.optionId ?? 'cancelled';
      rec({ permTool: toolName, choice });
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'call_mcp_tool', args: { ServerName: serverName, ToolName: toolName, Arguments: {} }, status: 'completed', rawOutput: choice } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP:' + process.pid + ':' + choice } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
    };
    console.log(JSON.stringify({ jsonrpc: '2.0', id: 900 + promptCount, method: 'session/request_permission', params: { sessionId: msg.params.sessionId, toolCall: { name: 'call_mcp_tool', kind: 'execute', args: { ServerName: serverName, ToolName: toolName, Arguments: {} } }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } }));
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    persistent: true,
    resolveBin: () => fakeAgy,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('p_agy', 'agy');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake agy acp');
  };

  try {
    await hub.send('p_agy', 'agy', { text: 'read', mode: 'auto', model: 'gemini-helium-medium' });
    const v1 = await waitIdle();
    assert.equal(v1.cliSessionId, 'acp-sess-1');
    const a1 = v1.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a1 && a1.kind === 'assistant' && a1.text.endsWith(':allow'));
    assert.ok(v1.entries.some((e) => e.kind === 'tool' && e.name === 'kynflow.get_context' && e.status === 'done'));

    await hub.send('p_agy', 'agy', { text: 'write', mode: 'plan', model: 'gemini-helium-medium' });
    const v2 = await waitIdle();
    const a2 = v2.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a2 && a2.kind === 'assistant' && a2.text.endsWith(':reject'));
    assert.ok(a1 && a1.kind === 'assistant' && a1.text.split(':')[1] === a2.text.split(':')[1]);
  } finally {
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExtAgentHub resets agy acp inactivity watchdog on updates and cancels on silence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-agy-idle-'));
  const logFile = join(dir, 'idle.jsonl');
  const fakeAgy = join(dir, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const rec = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
let promptN = 0;
let pendingId = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  rec({ method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-idle-1' } }));
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/cancel') {
    if (pendingId !== null) {
      const id = pendingId;
      pendingId = null;
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } }));
    }
  } else if (msg.method === 'session/prompt') {
    promptN++;
    if (promptN === 1) {
      let ticks = 0;
      const iv = setInterval(() => {
        ticks++;
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'tick ' + ticks } } } }));
        if (ticks === 5) {
          clearInterval(iv);
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ALIVE_OK' } } } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
        }
      }, 150);
    } else {
      pendingId = msg.id;
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'hung-tool', name: 'call_mcp_tool', args: { ServerName: 'kynflow_ecbd4955', ToolName: 'get_context', Arguments: {} }, status: 'in_progress' } } }));
    }
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    persistent: true,
    acpTurnIdleTimeoutMs: 600,
    resolveBin: () => fakeAgy,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('p_idle', 'agy');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake agy watchdog');
  };

  try {
    await hub.send('p_idle', 'agy', { text: 'stay alive', mode: 'auto', model: 'gemini-helium-medium' });
    const v1 = await waitIdle();
    const a1 = v1.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a1 && a1.kind === 'assistant' && a1.text === 'ALIVE_OK' && !a1.error);

    await hub.send('p_idle', 'agy', { text: 'go silent', mode: 'auto', model: 'gemini-helium-medium' });
    const v2 = await waitIdle();
    const a2 = v2.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a2 && a2.kind === 'assistant' && a2.error?.includes('长时间无响应'));
    const hungTool = v2.entries.find((e) => e.kind === 'tool' && e.id === 'tool-hung-tool');
    assert.ok(hungTool && hungTool.kind === 'tool' && hungTool.status === 'error');

    let sawCancel = false;
    let methods: (string | undefined)[] = [];
    for (let i = 0; i < 200; i++) {
      try {
        const records = readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l) as { method?: string };
            } catch {
              return null;
            }
          });
        methods = records.map((r) => r?.method);
        if (records.some((r) => r?.method === 'session/cancel')) {
          sawCancel = true;
          break;
        }
      } catch {
        /* log file not flushed yet */
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(sawCancel, `expected session/cancel in log, saw: ${JSON.stringify(methods)}`);
  } finally {
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExtAgentHub retries agy acp transient plan-model warning and re-applies set_model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-agy-model-retry-'));
  const logFile = join(dir, 'retry.jsonl');
  const fakeAgy = join(dir, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
const rec = (entry) => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n');
let promptN = 0;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  rec({ method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-retry-1' } }));
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/prompt') {
    promptN++;
    if (promptN === 1) {
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\\n' } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
    } else {
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MODEL_RETRY_OK' } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
    }
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    persistent: true,
    acpTurnIdleTimeoutMs: 1000,
    resolveBin: () => fakeAgy,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('p_mretry', 'agy');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake agy model retry');
  };

  try {
    await hub.send('p_mretry', 'agy', { text: 'hello', mode: 'auto', model: 'gemini-helium-medium' });
    const v = await waitIdle();
    const a = v.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a && a.kind === 'assistant' && a.text === 'MODEL_RETRY_OK' && !a.error);
    assert.ok(v.entries.some((e) => e.kind === 'event' && e.text.includes('模型初始化波动')));
    const records = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { method?: string });
    assert.equal(records.filter((r) => r.method === 'session/set_model').length, 2);
    assert.equal(records.filter((r) => r.method === 'session/prompt').length, 2);
  } finally {
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ExtAgentHub reuses persistent claude stream-json worker across turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-claude-stream-'));
  const fakeClaude = join(dir, 'fake-claude');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const rl = require('readline').createInterface({ input: process.stdin });
let n = 0;
rl.on('line', () => {
  n++;
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-live-1' }));
  console.log(JSON.stringify({ type: 'stream_event', session_id: 'cl-live-1', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'CL:' + process.pid + ':' + n } } }));
  console.log(JSON.stringify({ type: 'result', session_id: 'cl-live-1', result: 'CL:' + process.pid + ':' + n }));
});
`,
  );
  chmodSync(fakeClaude, 0o755);

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    persistent: true,
    resolveBin: () => fakeClaude,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('p_cl', 'claude');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake claude stream');
  };

  try {
    await hub.send('p_cl', 'claude', { text: 'first', mode: 'auto', model: 'sonnet' });
    const v1 = await waitIdle();
    const a1 = v1.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a1 && a1.kind === 'assistant' && a1.text.endsWith(':1'));

    await hub.send('p_cl', 'claude', { text: 'second', mode: 'auto', model: 'sonnet' });
    const v2 = await waitIdle();
    const a2 = v2.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a2 && a2.kind === 'assistant' && a2.text.endsWith(':2'));
    assert.equal(a1.text.split(':')[1], a2.text.split(':')[1]);
  } finally {
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('compressForMcp downscales large PNGs to smaller JPEGs and passes invalid data through', async () => {
  const width = 1600;
  const height = 1200;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      raw[i] = (x * 7 + y * 3) & 255;
      raw[i + 1] = (x * 13 + y * 17) & 255;
      raw[i + 2] = (x * 29 + y * 5) & 255;
    }
  }
  const bigPng = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const compressed = await compressForMcp(bigPng.toString('base64'), 'image/png', 1024, 80);
  const outBuf = Buffer.from(compressed.data, 'base64');
  assert.equal(compressed.mimeType, 'image/jpeg');
  assert.ok(outBuf.length < bigPng.length, `expected ${outBuf.length} < ${bigPng.length}`);
  const meta = await sharp(outBuf).metadata();
  assert.ok((meta.width ?? 9999) <= 1024 && (meta.height ?? 9999) <= 1024);

  const bad = Buffer.from('not-an-image').toString('base64');
  const unchanged = await compressForMcp(bad, 'image/png', 1024, 80);
  assert.deepEqual(unchanged, { data: bad, mimeType: 'image/png' });
});

test('ExtAgentHub watches GPU tasks, auto-wakes the persistent worker, and clears watches on seen/abort', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kynflow-ext-wake-'));
  const logFile = join(dir, 'wake.jsonl');
  const fakeAgy = join(dir, 'fake-agy');
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
const fs = require('fs');
const rl = require('readline').createInterface({ input: process.stdin });
let n = 0;
let pendingCancelId = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-wake-1' } }));
  } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_model' || msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/cancel') {
    if (pendingCancelId !== null) {
      const id = pendingCancelId;
      pendingCancelId = null;
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } }));
    }
  } else if (msg.method === 'session/prompt') {
    n++;
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, n, text: msg.params.prompt[0].text }) + '\\n');
    if (msg.params.prompt[0].text.includes('fourth image')) {
      pendingCancelId = msg.id;
      return;
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WAKE_TURN_' + n } } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
  }
});
`,
  );
  chmodSync(fakeAgy, 0o755);

  const emitter = new EventEmitter();
  const taskMap = new Map<string, Task>();
  const makeTask = (id: string, status: Task['status']): Task => ({
    id,
    status,
    request: { op: 'image.generate', model: 'qwen', prompt: 'p', aspect: '1:1', quality: '1k', images: [] },
    progress: status === 'done' ? 1 : 0.2,
    expected: { kind: 'image', width: 512, height: 512 },
    results: [],
    seed: 1,
    createdAt: Date.now(),
  });
  const tasks = {
    on: (ev: 'task', fn: (t: Task) => void) => emitter.on(ev, fn),
    off: (ev: 'task', fn: (t: Task) => void) => emitter.off(ev, fn),
    list: (ids?: string[]) => (ids ? ids.map((id) => taskMap.get(id)).filter((t): t is Task => Boolean(t)) : [...taskMap.values()]),
  };
  const item = (id: string, name: string, taskId: string): CanvasItem => ({
    id,
    name,
    taskId,
    kind: 'image',
    x: 0,
    y: 0,
    w: 200,
    h: 200,
    createdAt: Date.now(),
  });

  const hub = new ExtAgentHub(() => {}, {
    dataDir: join(dir, 'data'),
    persistent: true,
    tasks,
    watchDelayMs: 30,
    resolveBin: () => fakeAgy,
    checkMcp: () => true,
  });

  const waitIdle = async () => {
    for (let i = 0; i < 400; i++) {
      const v = await hub.view('p_wake', 'agy');
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for fake agy wake');
  };

  try {
    taskMap.set('t1', makeTask('t1', 'running'));
    taskMap.set('t2', makeTask('t2', 'running'));

    await hub.send('p_wake', 'agy', { text: 'generate two images', mode: 'auto', model: 'gemini-helium-medium' });
    const watched = hub.watchFromMcp('agy', 'p_wake', '2 张图片', [item('i1', 'S01', 't1'), item('i2', 'S02', 't2')]);
    assert.equal(watched, true);
    await waitIdle();

    // Finishing only t1 must NOT wake the agent yet.
    const t1Done = makeTask('t1', 'done');
    taskMap.set('t1', t1Done);
    emitter.emit('task', t1Done);
    await new Promise((r) => setTimeout(r, 120));
    let view = await hub.view('p_wake', 'agy');
    assert.equal(view.entries.filter((e) => e.kind === 'assistant').length, 1);

    // Finishing t2 wakes the agent on the same persistent PID with an event entry (no extra user bubble).
    const t2Done = makeTask('t2', 'done');
    taskMap.set('t2', t2Done);
    emitter.emit('task', t2Done);
    for (let i = 0; i < 400; i++) {
      view = await hub.view('p_wake', 'agy');
      if (!view.running && view.entries.filter((e) => e.kind === 'assistant').length >= 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(view.entries.filter((e) => e.kind === 'user').length, 1);
    assert.ok(view.entries.some((e) => e.kind === 'event' && e.text.includes('2 张图片已全部完成')));
    const a2 = view.entries.filter((e) => e.kind === 'assistant').at(-1);
    assert.ok(a2 && a2.kind === 'assistant' && a2.text === 'WAKE_TURN_2');

    // seenFromMcp cancels a watch before completion.
    taskMap.set('t3', makeTask('t3', 'running'));
    await hub.send('p_wake', 'agy', { text: 'third image', mode: 'auto', model: 'gemini-helium-medium' });
    assert.equal(hub.watchFromMcp('agy', 'p_wake', '1 张图片', [item('i3', 'S03', 't3')]), true);
    hub.seenFromMcp('agy', 'p_wake', ['i3']);
    await waitIdle();
    const t3Done = makeTask('t3', 'done');
    taskMap.set('t3', t3Done);
    emitter.emit('task', t3Done);
    await new Promise((r) => setTimeout(r, 120));
    view = await hub.view('p_wake', 'agy');
    assert.equal(view.entries.filter((e) => e.kind === 'assistant').length, 3);

    // abort() clears any pending watch as well.
    taskMap.set('t4', makeTask('t4', 'running'));
    await hub.send('p_wake', 'agy', { text: 'fourth image', mode: 'auto', model: 'gemini-helium-medium' });
    assert.equal(hub.watchFromMcp('agy', 'p_wake', '1 张图片', [item('i4', 'S04', 't4')]), true);
    await hub.abort('p_wake', 'agy');
    await waitIdle();
    const countAfterAbort = (await hub.view('p_wake', 'agy')).entries.filter((e) => e.kind === 'assistant').length;
    const t4Done = makeTask('t4', 'done');
    taskMap.set('t4', t4Done);
    emitter.emit('task', t4Done);
    await new Promise((r) => setTimeout(r, 120));
    view = await hub.view('p_wake', 'agy');
    assert.equal(view.entries.filter((e) => e.kind === 'assistant').length, countAfterAbort);

    const records = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { pid: number; n: number; text: string });
    assert.equal(records[0].pid, records[1].pid);
    assert.match(records[1].text, /\[宿主异步通知\]/);
  } finally {
    hub.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
