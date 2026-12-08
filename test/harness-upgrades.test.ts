import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { Hono } from 'hono';
import sharp from 'sharp';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'kynflow-upgrades-test-'));
const testRoot = process.env.DATA_DIR;
const { config } = await import('../server/config.ts');
const { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } = await import('@earendil-works/pi-ai');
const { AssetStore, publicAsset } = await import('../server/assets/store.ts');
const { ProjectStore } = await import('../server/projects/store.ts');
const { SeriesStore } = await import('../server/projects/series.ts');
const { AgentHub, isPlanModeTool } = await import('../server/agent/runtime.ts');
const { MemoryStore } = await import('../server/agent/memory.ts');
const { trialReliability } = await import('../server/agent/evaluation/metrics.ts');
const { exportTraceToEvalCase } = await import('../server/agent/evaluation/trace-export.ts');
const { registerAgentRoutes } = await import('../server/routes/agent.ts');
import type { AgentRunTrace, CanvasItem } from '../shared/types.ts';
import type { BenchmarkResult } from '../server/agent/evaluation/types.ts';

let projects: InstanceType<typeof ProjectStore>;
let seriesStore: InstanceType<typeof SeriesStore>;
let assets: InstanceType<typeof AssetStore>;

beforeEach(async () => {
  process.env.DATA_DIR = mkdtempSync(join(testRoot, 'case-'));
  config.dataDir = process.env.DATA_DIR;
  projects = new ProjectStore();
  seriesStore = new SeriesStore();
  assets = new AssetStore();
  await Promise.all([projects.init(), seriesStore.init(), assets.init()]);
});

function canvasDeps() {
  return {
    projects,
    tasks: Object.assign(new EventEmitter(), { list: () => [] }),
    assets,
    workflows: () => [],
    capabilities: async () => ({ comfyOnline: true, comfyUrl: '', features: {}, models: {} }),
    changed: () => {},
  } as unknown as ConstructorParameters<typeof AgentHub>[0];
}

async function settled(hub: InstanceType<typeof AgentHub>, projectId: string) {
  for (let i = 0; i < 200; i++) {
    const view = await hub.view(projectId);
    if (!view.running) return view;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('run did not settle');
}

test('batch_visual_critic aggregates passed IDs compactly and returns full repair plans only for failures', async () => {
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 40, b: 80 } } }).png().toBuffer();
  const pngFail = await sharp({ create: { width: 128, height: 64, channels: 3, background: { r: 80, g: 20, b: 20 } } }).png().toBuffer();
  const asset1 = publicAsset(await assets.save(png, { filename: 'ok.png', mime: 'image/png' }));
  const asset2 = publicAsset(await assets.save(pngFail, { filename: 'fail.png', mime: 'image/png' }));
  const project = await projects.create('batch-critic');
  await projects.patchItems(project.id, {
    upsert: [
      { id: 'img-pass', name: '镜头1', kind: 'image', group: '关键帧', asset: asset1, x: 0, y: 0, w: 64, h: 64, createdAt: 1 },
      { id: 'img-fail', name: '镜头2', kind: 'image', group: '关键帧', asset: asset2, x: 100, y: 0, w: 64, h: 64, createdAt: 2 },
    ] satisfies CanvasItem[],
  });

  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text', 'image'], contextWindow: 128_000 }] });
  const criticStep = (ctx: { messages: unknown[] }) => {
    const isFailItem = JSON.stringify(ctx.messages).includes('128×64');
    if (!isFailItem) {
      return fauxAssistantMessage(JSON.stringify({
        checks: [
          { criterionId: 'layout', score: 92, evidence: '站位合理', visibility: 'observed' },
          { criterionId: 'check-instruction', score: 90, evidence: '符合指令', visibility: 'observed' },
          { criterionId: 'check-quality', score: 88, evidence: '画面清晰', visibility: 'observed' },
        ],
        diagnosis: '整体达标',
      }));
    }
    return fauxAssistantMessage(JSON.stringify({
      checks: [
        {
          criterionId: 'layout',
          score: 52,
          evidence: '人物遮挡栏杆',
          visibility: 'observed',
          defects: [{ category: 'spatial_conflict', evidence: '人物穿过栏杆' }],
        },
        { criterionId: 'check-instruction', score: 85, evidence: '符合指令', visibility: 'observed' },
        { criterionId: 'check-quality', score: 85, evidence: '画面清晰', visibility: 'observed' },
      ],
      diagnosis: '前后关系出错',
    }));
  };
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('visual_critic', {
        ids: ['img-pass', 'img-fail', 'img-missing'],
        objective: '人物站位准确',
        criteria: [{ id: 'layout', dimension: 'composition', description: '站位合理', threshold: 80 }],
      }),
    ),
    criticStep,
    criticStep,
    (ctx) => {
      const toolOut = JSON.stringify(ctx.messages.at(-1));
      assert.match(toolOut, /通过 1\/3，未通过 1\/3，跳过\/出错 1/);
      assert.match(toolOut, /通过节点：img-pass/);
      assert.match(toolOut, /未通过 `img-fail`：前后关系出错/);
      assert.match(toolOut, /localized_edit|layout_guide|prompt_revision/);
      return fauxAssistantMessage('完成批量审查');
    },
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new AgentHub(canvasDeps(), () => {}, { models, model: 'faux/faux-1' });
  await hub.init();
  await hub.send(project.id, { text: '批量审查两张关键帧' });
  await settled(hub, project.id);

  const after = (await projects.get(project.id))!.items;
  assert.equal(after.find((i) => i.id === 'img-pass')?.critic?.verdict, 'pass');
  assert.equal(after.find((i) => i.id === 'img-fail')?.critic?.verdict, 'fail');
});

test('analyze_media returns isolated text summary without leaking images into main session history', async () => {
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 60, b: 20 } } }).png().toBuffer();
  const asset = publicAsset(await assets.save(png, { filename: 'ref.png', mime: 'image/png' }));
  const project = await projects.create('analyze-media');
  await projects.patchItems(project.id, {
    upsert: [{ id: 'ref-1', name: '对标图', kind: 'image', asset, x: 0, y: 0, w: 64, h: 64, createdAt: 1 }],
  });

  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text', 'image'], contextWindow: 128_000 }] });
  let sawImagesInIsolatedCall = false;
  let sawImagesInMainFinalCall = false;
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('analyze_media', { ids: ['ref-1'], focus: '提取配色与构图' })),
    (ctx) => {
      sawImagesInIsolatedCall = ctx.messages.some(
        (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
      );
      return fauxAssistantMessage('主色调为暖橙红，居中构图。');
    },
    (ctx) => {
      sawImagesInMainFinalCall = ctx.messages.some(
        (m) => m.role === 'toolResult' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image'),
      );
      return fauxAssistantMessage('已提取摘要');
    },
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new AgentHub(canvasDeps(), () => {}, { models, model: 'faux/faux-1' });
  await hub.init();
  await hub.send(project.id, { text: '分析这张参考图' });
  await settled(hub, project.id);

  assert.equal(sawImagesInIsolatedCall, true);
  assert.equal(sawImagesInMainFinalCall, false);
  const traces = await hub.runTraces(project.id);
  assert.ok(traces[0].events.some((e) => e.type === 'model' && e.tool === 'analyze_media' && e.ok));
});

test('plan mode prunes mutating tool schemas from model context and read_board supports filters', async () => {
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer();
  const asset = publicAsset(await assets.save(png, { filename: 'kf.png', mime: 'image/png' }));
  const project = await projects.create('plan-prune');
  await projects.patchItems(project.id, {
    upsert: [
      { id: 'n1', name: '剧本', kind: 'text', text: '雨夜对白', x: 0, y: 0, w: 100, h: 100, createdAt: 1 },
      { id: 'k1', name: '镜头1', kind: 'image', group: '关键帧', asset, review: { verdict: 'fail', reason: 'composition', at: 1 }, x: 120, y: 0, w: 32, h: 32, createdAt: 2 },
    ],
  });

  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text', 'image'], contextWindow: 128_000 }] });
  let modelTools: string[] = [];
  let filteredResult = '';
  faux.setResponses([
    (ctx) => {
      modelTools = getCurrentTools(ctx.messages).map((t) => t.name);
      return fauxAssistantMessage(fauxToolCall('read_board', { kind: 'image', group: '关键帧', status: 'review_fail' }));
    },
    (ctx) => {
      filteredResult = JSON.stringify(ctx.messages.at(-1));
      return fauxAssistantMessage('只读筛选完成');
    },
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new AgentHub(canvasDeps(), () => {}, { models, model: 'faux/faux-1' });
  await hub.init();
  await hub.setPlan(project.id, true);
  await hub.send(project.id, { text: '先看看未通过的关键帧' });
  await settled(hub, project.id);

  assert.equal(isPlanModeTool({ name: 'read_board', readOnly: true }), true);
  assert.equal(isPlanModeTool({ name: 'generate_image', readOnly: false }), false);
  assert.ok(modelTools.includes('read_board'));
  assert.ok(modelTools.includes('present_plan'));
  assert.ok(!modelTools.includes('generate_image'));
  assert.ok(!modelTools.includes('delete_items'));
  assert.match(filteredResult, /k1/);
  assert.doesNotMatch(filteredResult, /剧本/);
});

test('handoff resets conversation cleanly after dreaming, refreshes L4 memory, and exposes POST /handoff', async () => {
  const project = await projects.create('handoff-board');
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text', 'image'], contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage('第一阶段分镜已完成'),
    // DreamRunner pass triggered inside handoff
    fauxAssistantMessage('<dream_result>{"memoryOps":[{"action":"add","scope":"board","type":"decision","text":"主角定为短发蓝风衣"}]}</dream_result>'),
    (ctx) => {
      const systemText = getCurrentSystemPrompt(ctx.messages);
      const hasHandoff = ctx.messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('<canvas_handoff>'));
      const hasOldTurn = ctx.messages.some((m) => JSON.stringify(m.content).includes('第一阶段分镜已完成'));
      assert.match(systemText, /主角定为短发蓝风衣/);
      assert.equal(hasHandoff, true);
      assert.equal(hasOldTurn, false);
      return fauxAssistantMessage('已进入第二阶段');
    },
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new AgentHub(canvasDeps(), () => {}, { models, model: 'faux/faux-1' });
  await hub.init();
  await hub.send(project.id, { text: '完成第一阶段分镜' });
  await settled(hub, project.id);

  const app = new Hono();
  registerAgentRoutes(app, { agent: hub, projects, series: seriesStore } as never);
  const localEnv = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
  const res = await app.request(
    `http://127.0.0.1/api/agent/${project.id}/handoff`,
    { method: 'POST', headers: { host: '127.0.0.1', 'content-type': 'application/json' }, body: JSON.stringify({ nextStage: '生成人物定妆图' }) },
    localEnv,
  );
  assert.equal(res.status, 200);
  const handoffBody = await res.json();
  assert.equal(handoffBody.ok, true);
  assert.equal(handoffBody.dreamed, true);
  assert.ok(handoffBody.archivedCount >= 2);

  const mem = await new MemoryStore(join(config.dataDir, 'agent')).read('board', project.id);
  assert.ok(mem.entries.some((e) => e.text === '主角定为短发蓝风衣' && e.source?.kind === 'review'));

  await hub.send(project.id, { text: '继续第二阶段' });
  await settled(hub, project.id);
});

test('trialReliability computes pass@k / pass^k and exportTraceToEvalCase exports rejected traces via HTTP', async () => {
  const mk = (id: string, passed: boolean, status: BenchmarkResult['status'] = passed ? 'passed' : 'failed'): BenchmarkResult => ({
    id,
    dimension: 'visual',
    profile: 'enhanced',
    mode: 'scripted',
    passed,
    status,
    failures: passed ? [] : ['failed'],
    checks: [],
    metrics: { inputTokens: 100, outputTokens: 20, paidTokens: 120, cost: 0, toolCalls: 1, toolErrors: 0, modelCalls: 1, generations: 0, retries: 0, gpuSeconds: 0, userInterventions: 0, durationMs: 100 },
    runIds: ['r1'],
    promptVersions: ['v1'],
    model: 'm',
  });
  const rel = trialReliability([
    mk('case-stable', true),
    mk('case-stable', true),
    mk('case-flaky', true),
    mk('case-flaky', false),
    mk('case-broken', false),
    mk('case-broken', false),
  ]);
  assert.equal(rel.cases, 3);
  assert.equal(rel.passAtKRate, 2 / 3);
  assert.equal(rel.passAllKRate, 1 / 3);
  assert.deepEqual(rel.flakyCases, ['case-flaky']);

  const trace: AgentRunTrace = {
    version: 1,
    runId: 'run_rejected_1',
    sessionId: 's1',
    projectId: 'proj1',
    userIntent: '把主角站在栏杆内侧',
    model: 'faux/faux-1',
    promptVersion: 'v1',
    profile: 'enhanced',
    source: 'user',
    generationEnvironment: 'mock',
    startedAt: 1000,
    finishedAt: 2000,
    execution: 'completed',
    events: [{ id: 'e1', runId: 'run_rejected_1', at: 1500, type: 'tool_end', tool: 'generate_image', ok: false }],
    droppedEvents: 0,
    usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, paidTokens: 250, cost: 0, gpuSeconds: 0, toolCalls: 2, modelCalls: 2, generations: 1, retries: 0, toolErrors: 1, userInterventions: 0 },
    outputs: ['img1'],
    outcome: { status: 'failed', basis: 'user', agentReview: [{ itemId: 'img1', verdict: 'fail', reason: 'composition' }], userFeedback: { verdict: 'rejected', comment: '站位还是反了', assetIds: ['img1'], at: 2100, source: 'user' } },
    feedbackHistory: [],
  };
  const evalCase = exportTraceToEvalCase(trace);
  assert.equal(evalCase.id, 'trace-run_rejected_1');
  assert.equal(evalCase.dimension, 'visual');
  assert.equal(evalCase.request, '把主角站在栏杆内侧');
  assert.ok(evalCase.checks.some((c) => c.kind === 'tool' && c.tools[0] === 'generate_image'));

  const project = await projects.create('eval-export');
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text'], contextWindow: 128_000 }] });
  faux.setResponses([fauxAssistantMessage('完成')]);
  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new AgentHub(canvasDeps(), () => {}, { models, model: 'faux/faux-1' });
  await hub.init();
  await hub.send(project.id, { text: '生成一张海报' });
  await settled(hub, project.id);
  const [savedTrace] = await hub.runTraces(project.id);

  const app = new Hono();
  registerAgentRoutes(app, { agent: hub, projects, series: seriesStore } as never);
  const res = await app.request(
    `http://127.0.0.1/api/agent/${project.id}/traces/${savedTrace.runId}/eval-case`,
    { headers: { host: '127.0.0.1' } },
    { incoming: { socket: { remoteAddress: '127.0.0.1' } } },
  );
  assert.equal(res.status, 200);
  const exported = await res.json();
  assert.equal(exported.id, `trace-${savedTrace.runId}`);
  assert.equal(exported.request, '生成一张海报');
});
