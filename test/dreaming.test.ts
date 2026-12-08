import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { Hono } from 'hono';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'kynflow-dream-test-'));
const testRoot = process.env.DATA_DIR;
const { config } = await import('../server/config.ts');
const { createModels, fauxAssistantMessage, fauxProvider } = await import('@earendil-works/pi-ai');
const { AssetStore } = await import('../server/assets/store.ts');
const { ProjectStore } = await import('../server/projects/store.ts');
const { SeriesStore } = await import('../server/projects/series.ts');
const { DreamRunner, parseDreamOutput } = await import('../server/agent/dreaming.ts');
const { ExperienceStore } = await import('../server/agent/experience.ts');
const { MemoryStore } = await import('../server/agent/memory.ts');
const { AgentHub } = await import('../server/agent/runtime.ts');
const { AgentTraceStore } = await import('../server/agent/trace/store.ts');
const { registerAgentRoutes } = await import('../server/routes/agent.ts');
const { isActiveMemory } = await import('../shared/types.ts');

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

test('parseDreamOutput extracts tagged JSON, falls back to fenced JSON, and handles malformed output', () => {
  const tagged = parseDreamOutput(`一些思考\n<dream_result>${JSON.stringify({
    entityOps: [{ action: 'add', scope: 'board', kind: 'character', name: '林晚', summary: '女主', wiki: '短发 [[e_scene1]]' }],
    memoryOps: [
      { action: 'add', scope: 'board', type: 'decision', text: '使用 16:9', why: '用户定稿' },
      { action: 'jump', scope: 'board' },
      { action: 'add', scope: 'unknown', text: 'bad' },
    ],
    experienceRefinements: [{ id: 'exp1', strategy: '先标站位再出双人镜头' }],
    promotions: [{ text: '女主穿深蓝色风衣', type: 'setting', why: '跨集共用' }],
  })}</dream_result>`);
  assert.equal(tagged.malformed, false);
  assert.equal(tagged.entityOps.length, 1);
  assert.equal(tagged.entityOps[0].wiki, '短发 [[e_scene1]]');
  assert.equal(tagged.memoryOps.length, 1);
  assert.equal(tagged.experienceRefinements.length, 1);
  assert.equal(tagged.promotions.length, 1);

  const fenced = parseDreamOutput('```json\n{"memoryOps":[{"action":"delete","scope":"user","id":"m1"}]}\n```');
  assert.equal(fenced.malformed, false);
  assert.deepEqual(fenced.memoryOps, [{ action: 'delete', scope: 'user', id: 'm1' }]);

  assert.equal(parseDreamOutput('<dream_result>{not json</dream_result>').malformed, true);
  assert.equal(parseDreamOutput('完全不是结构化内容').malformed, true);
});

test('ExperienceStore.refine updates agent-inferred records and never overwrites user-confirmed ones', async () => {
  const dir = mkdtempSync(join(testRoot, 'exp-'));
  const exp = new ExperienceStore(dir);
  const projectId = 'proj0001';
  const a = await exp.record(projectId, 's1', {
    task: '双人镜头生成',
    strategy: '已观测工具：generate_image',
    outcome: 'success',
    itemIds: ['i1'],
  });
  const b = await exp.record(projectId, 's1', {
    task: '写分镜',
    strategy: '用户认可的分镜写法',
    outcome: 'success',
    itemIds: ['i2'],
  });
  await exp.confirm(projectId, b.id, 'success');

  const count = await exp.refine(projectId, [
    { id: a.id, task: '双人镜头站位生成', strategy: '先 mark_layout 标出左右站位再出图' },
    { id: b.id, strategy: '试图覆盖用户确认的策略' },
    { id: 'missing', strategy: '不存在' },
  ]);
  assert.equal(count, 1);
  const list = await exp.list();
  assert.equal(list.find((e) => e.id === a.id)?.strategy, '先 mark_layout 标出左右站位再出图');
  assert.equal(list.find((e) => e.id === a.id)?.task, '双人镜头站位生成');
  assert.equal(list.find((e) => e.id === b.id)?.strategy, '用户认可的分镜写法');
});

test('DreamRunner consolidates memories with review provenance, builds wikis, refines experiences, and respects auto/cooldown', async () => {
  const series = await seriesStore.create('迷雾系列');
  const project = await projects.create('第一集', series.id);
  const dir = mkdtempSync(join(testRoot, 'dream-dir-'));
  const memory = new MemoryStore(dir);
  const experience = new ExperienceStore(dir);
  const traceStore = new AgentTraceStore(join(dir, 'traces'));

  await memory.applyEntities(project.id, [{ action: 'add', kind: 'scene', name: '码头', summary: '雨夜场景' }], series.id);
  const [sceneEntity] = (await memory.read('board', project.id)).entities;
  await memory.apply(project.id, [{ action: 'add', scope: 'board', type: 'setting', text: '林晚穿红色风衣' }], series.id);
  const [oldEntry] = (await memory.read('board', project.id)).entries;
  const exp = await experience.record(project.id, 's1', {
    task: '生成雨夜码头',
    strategy: '已观测工具：generate_image',
    outcome: 'success',
    itemIds: ['n1'],
  });
  await traceStore.create({
    version: 1,
    runId: 'run_001',
    sessionId: 's1',
    projectId: project.id,
    userIntent: '改林晚风衣为深蓝',
    model: 'faux/faux-1',
    promptVersion: 'v1',
    profile: 'enhanced',
    source: 'user',
    generationEnvironment: 'mock',
    startedAt: Date.now() - 1000,
    finishedAt: Date.now(),
    execution: 'completed',
    events: [],
    droppedEvents: 0,
    outputs: ['n1'],
    usage: {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      paidTokens: 150,
      cost: 0,
      gpuSeconds: 0,
      toolCalls: 1,
      modelCalls: 1,
      generations: 0,
      retries: 0,
      toolErrors: 0,
      userInterventions: 0,
    },
    outcome: { status: 'success', basis: 'user', agentReview: [], userFeedback: { verdict: 'accepted', comment: '改成深蓝风衣后满意', assetIds: [], at: Date.now(), source: 'user' } },
    feedbackHistory: [],
  });

  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text'], contextWindow: 128_000 }] });
  const dreamJson = JSON.stringify({
    entityOps: [
      {
        action: 'add',
        scope: 'board',
        kind: 'character',
        name: '林晚',
        summary: '22岁女主，穿深蓝风衣',
        wiki: `## 外观\n深蓝风衣，常出现在 [[${sceneEntity.id}]]。`,
      },
    ],
    memoryOps: [
      { action: 'update', scope: 'board', id: oldEntry.id, text: '林晚改穿深蓝风衣', why: '用户反馈定稿' },
    ],
    experienceRefinements: [
      { id: exp.id, strategy: '雨夜码头保持冷色打光并传入人物参考图' },
    ],
    promotions: [
      { text: '主角林晚穿深蓝色风衣', type: 'setting', why: '后续剧集保持服装一致' },
    ],
  });
  faux.setResponses([
    fauxAssistantMessage(`<dream_result>${dreamJson}</dream_result>`),
    fauxAssistantMessage('<dream_result>{"entityOps":[],"memoryOps":[],"experienceRefinements":[],"promotions":[]}</dream_result>'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);

  let memoryBumps = 0;
  const runner = new DreamRunner({
    dir,
    canvasDeps: canvasDeps(),
    modelRuntime: { summaryModel: models.getModel('faux', 'faux-1'), model: models.getModel('faux', 'faux-1'), models } as never,
    memory,
    experience,
    traceStore,
    seriesOf: async (id: string) => (await projects.get(id))?.seriesId,
    onMemoryChanged: () => { memoryBumps++; },
    cooldownMs: 60_000,
  });

  const res = await runner.run(project.id, { force: false });
  assert.equal(res.ran, true);
  assert.equal(res.entityDone.length, 1);
  assert.equal(res.memoryDone.length, 1);
  assert.equal(res.experiencesRefined, 1);
  assert.equal(res.promotionsSuggested, 1);
  assert.equal(memoryBumps, 1);

  const boardMem = await memory.read('board', project.id);
  const active = boardMem.entries.filter(isActiveMemory);
  assert.equal(active.length, 1);
  assert.equal(active[0].text, '林晚改穿深蓝风衣');
  assert.equal(active[0].source?.kind, 'review');
  const charEntity = boardMem.entities.find((e) => e.name === '林晚');
  assert.ok(charEntity?.links?.includes(sceneEntity.id));
  assert.equal(charEntity?.source?.kind, 'review');

  const promos = await runner.semanticPromotions(series.id, await memory.read('series', series.id));
  assert.equal(promos.length, 1);
  assert.equal(promos[0].source, 'dream');

  // Cooldown blocks immediate non-forced re-run, while force=true executes.
  const skipped = await runner.run(project.id, { force: false });
  assert.equal(skipped.ran, false);
  assert.equal(skipped.reason, 'cooldown');
  const forced = await runner.run(project.id, { force: true });
  assert.equal(forced.ran, true);

  // When all scopes turn auto=false, non-forced dreaming skips.
  await memory.replace('board', project.id, { ...boardMem, auto: false });
  await memory.replace('user', project.id, { auto: false, entries: [], entities: [] });
  await memory.replace('series', series.id, { auto: false, entries: [], entities: [] });
  const runner2 = new DreamRunner({
    dir,
    canvasDeps: canvasDeps(),
    modelRuntime: { summaryModel: models.getModel('faux', 'faux-1'), model: models.getModel('faux', 'faux-1'), models } as never,
    memory,
    experience,
    traceStore,
    seriesOf: async (id: string) => (await projects.get(id))?.seriesId,
    onMemoryChanged: () => {},
  });
  const autoOff = await runner2.run(project.id, { force: false });
  assert.equal(autoOff.ran, false);
  assert.equal(autoOff.reason, 'auto_off');
  runner.dispose();
  runner2.dispose();
});

test('AgentHub.dream() and POST /api/agent/:projectId/memory/dream surface dream results and semantic promotions', async () => {
  const series = await seriesStore.create('测试系列');
  const project = await projects.create('单集画布', series.id);
  const faux = fauxProvider({ provider: 'faux', models: [{ id: 'faux-1', input: ['text'], contextWindow: 128_000 }] });
  faux.setResponses([
    fauxAssistantMessage('<dream_result>{"memoryOps":[{"action":"add","scope":"board","type":"decision","text":"全片保持胶片颗粒质感"}],"promotions":[{"text":"全系列采用 2.39:1 宽银幕","type":"decision","why":"系列统一规格"}]}</dream_result>'),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const hub = new AgentHub(canvasDeps(), () => {}, { models, model: 'faux/faux-1' });
  await hub.init();

  const app = new Hono();
  registerAgentRoutes(app, { agent: hub, projects, series: seriesStore } as never);
  const localEnv = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
  const res = await app.request(`http://127.0.0.1/api/agent/${project.id}/memory/dream`, { method: 'POST', headers: { host: '127.0.0.1' } }, localEnv);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ran, true);
  assert.equal(body.memoryDone.length, 1);
  assert.equal(body.promotionsSuggested, 1);

  const promosRes = await app.request(`http://127.0.0.1/api/agent/${project.id}/memory/promotions`, { headers: { host: '127.0.0.1' } }, localEnv);
  assert.equal(promosRes.status, 200);
  const promos = await promosRes.json();
  assert.equal(promos.length, 1);
  assert.equal(promos[0].text, '全系列采用 2.39:1 宽银幕');
  assert.equal(promos[0].source, 'dream');
});
