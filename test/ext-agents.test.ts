import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ExtAgentEventData } from '../shared/types.ts';
import { hasKynflowMcp } from '../server/agent/extensions.ts';
import { parseAgyModels, readCodexModels } from '../server/agent/ext-agents/models.ts';
import { parseAgyQuota, readCodexQuota } from '../server/agent/ext-agents/quota.ts';
import { buildCliCommand, parseStreamLine } from '../server/agent/ext-agents/providers.ts';
import { ExtAgentHub } from '../server/agent/ext-agents/runner.ts';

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
  assert.ok(agy.args.includes('--effort') && agy.args.includes('high'));
  assert.ok(agy.args.includes('--model') && agy.args.includes('gemini-3'));
  assert.ok(agy.args.includes('--conversation') && agy.args.includes('conv-1'));
  assert.equal(agy.args[agy.args.length - 1], '--print=hello board');
  assert.equal(agy.stdin, undefined);

  const codexNew = buildCliCommand({
    agentId: 'codex',
    prompt: 'draw a cat',
    mode: 'auto',
    effort: 'medium',
    mcpUrl: 'http://127.0.0.1:8787/mcp',
    mcpConfigured: false,
  });
  assert.deepEqual(codexNew.args.slice(0, 4), ['exec', '--json', '--skip-git-repo-check', '--approve-for-me']);
  assert.ok(codexNew.args.some((a) => a.includes('mcp_servers.kynflow.url="http://127.0.0.1:8787/mcp"')));
  assert.equal(codexNew.args[codexNew.args.length - 1], '-');
  assert.equal(codexNew.stdin, 'draw a cat');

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
    ],
  );
  assert.deepEqual(
    parseStreamLine('agy', JSON.stringify({ event: 'result', result: { conversation_id: 'a2', status: 'ERROR', error: 'quota exceeded' } })),
    [
      { kind: 'session', id: 'a2' },
      { kind: 'error', message: 'quota exceeded' },
    ],
  );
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
    for (let i = 0; i < 60; i++) {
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
