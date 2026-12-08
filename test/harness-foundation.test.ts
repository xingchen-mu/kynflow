import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentTask, CanvasItem } from '../shared/types.ts';
import { ContextBuilder, contextBlock, estimateContextTokens } from '../server/agent/context-builder.ts';
import { SkillEngine } from '../server/agent/skills.ts';
import { defaultValidators, schemaVerdict, validationSignature } from '../server/agent/verification.ts';
import { changeTaskGraph, emptyTaskGraph, reconcileTaskGraph, visualCriterionPass } from '../server/agent/task-graph.ts';
import { ExperienceStore } from '../server/agent/experience.ts';
import { RunController } from '../server/agent/runtime/run-controller.ts';

const item: CanvasItem = { id: 'output', kind: 'text', text: '{"title":"雨夜"}', x: 0, y: 0, w: 100, h: 100, createdAt: 1 };
const task = (): AgentTask => ({ id: 'script', objective: '输出标题', dependencies: [], inputs: [], outputs: [item.id], acceptanceCriteria: [{ id: 'json', description: '标题为非空字符串', validator: { kind: 'schema', schema: { type: 'object', required: ['title'], properties: { title: { type: 'string', minLength: 1 } }, additionalProperties: false } } }], evidence: [], status: 'reviewing', attempts: 1, maxAttempts: 2 });

test('context reserves all request components, deduplicates sources and never drops a required constraint', async () => {
  const required = contextBlock('task', '必须保留瓶盖与标签', true);
  const builder = new ContextBuilder([
    { id: 'tasks', priority: 100, retrieve: async () => [required, required] },
    { id: 'board', priority: 1, retrieve: async () => [contextBlock('large-board', '其它资料'.repeat(200))] },
  ]);
  const request = { query: '瓶子', contextWindow: 1000, reserves: { system: 100, tools: 100, history: 100, images: 200, output: 200 } };
  const result = await builder.build(request);
  assert.equal(result.budget, 300);
  assert.equal(result.blocks.length, 1);
  assert.deepEqual(result.omitted, ['large-board']);
  assert.ok(result.text.includes('瓶盖'));
  await assert.rejects(builder.build({ ...request, contextWindow: 720 }), /硬性约束/);
  await assert.rejects(new ContextBuilder([{ id: 'bad', priority: 1, retrieve: async () => [{ ...required, tokenCount: -1 }] }]).build(request), /Invalid/);
});

test('skills compose by task intent and capability and report content version changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kynflow-skill-compose-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'story'));
  const file = join(root, 'story', 'SKILL.md');
  const text = '---\nname: 分镜规划\ndescription: 视频故事与镜头脚本\ntools: read_board\n---\n逐镜头列出角色动作。';
  await writeFile(file, text);
  const skills = new SkillEngine(root, join(root, 'none'));
  assert.deepEqual(await skills.match('视频脚本', []), []);
  assert.equal((await skills.match('视频脚本', ['read_board']))[0].id, 'story');
  await assert.rejects(skills.compose(['story'], []), /缺少必要工具/);
  const before = await skills.compose(['story', 'story'], ['read_board']);
  assert.equal(before.length, 1);
  await writeFile(file, text + '\n先保留用户硬约束。');
  assert.notEqual((await skills.compose(['story'], ['read_board']))[0].version, before[0].version);
});

test('schema subset does not turn unsupported or malformed constraints into a pass', () => {
  assert.equal(schemaVerdict({ title: '雨夜' }, task().acceptanceCriteria[0].validator!.kind === 'schema' ? (task().acceptanceCriteria[0].validator as { schema: Record<string, unknown> }).schema : {}), 'pass');
  assert.equal(schemaVerdict({}, { type: 'object', required: ['title'] }), 'fail');
  assert.equal(schemaVerdict('wrong', { type: 'integer' }), 'fail');
  assert.equal(schemaVerdict('abc', { pattern: '^b' }), 'unknown');
  assert.equal(schemaVerdict({ n: 1 }, { properties: { n: { type: 'number', maximum: 0 } } }), 'fail');
  assert.equal(schemaVerdict(JSON.parse('{"__proto__":{"title":"unexpected"}}'), { type: 'object', properties: { title: { type: 'string' } }, additionalProperties: false }), 'fail');
});

test('validation gates completion and becomes stale after an output or criterion changes', async () => {
  const current = task();
  const registry = defaultValidators(visualCriterionPass);
  const results = await registry.validate(current, [item], async () => true);
  assert.equal(results[0].verdict, 'pass');
  const graph = { ...emptyTaskGraph(), tasks: [current] };
  const complete = { action: 'complete' as const, revision: 0, id: current.id, evidence: [{ criterionId: 'json', note: '检查当前 JSON' }] };
  assert.throws(() => changeTaskGraph(graph, complete, [item]), /验收未通过/);
  const finished = changeTaskGraph(graph, complete, [item], false, results);
  assert.equal(finished.tasks[0].status, 'completed');
  assert.equal(reconcileTaskGraph(finished, [{ ...item, text: '{}' }]).tasks[0].status, 'failed');
  const changed = structuredClone(graph);
  changed.tasks[0].acceptanceCriteria[0].description = '更严格的验收';
  assert.throws(() => changeTaskGraph(changed, complete, [item], false, results), /验收未通过/);
  assert.equal((await registry.validate(current, [item], async () => false))[0].verdict, 'fail');
  assert.equal((await registry.validate(current, [item], async () => { throw new Error('unreadable'); }))[0].verdict, 'unknown');
});

test('unknown visual and user judgments preserve the attempt and require current evidence', async () => {
  const current = task();
  current.acceptanceCriteria = [{ id: 'taste', description: '用户认可风格', validator: { kind: 'user' } }, { id: 'identity', description: '身份一致', dimension: 'identity' }];
  const registry = defaultValidators(visualCriterionPass);
  assert.deepEqual((await registry.validate(current, [item], async () => true)).map((result) => result.verdict), ['unknown', 'unknown']);
  current.userValidation = [{ criterionId: 'taste', validator: 'user', version: 'harness-v1', signature: validationSignature(current, current.acceptanceCriteria[0], new Map([[item.id, item]])), verdict: 'pass', evidence: ['用户明确确认当前版本'], at: 1 }];
  assert.equal((await registry.validate(current, [item], async () => true))[0].verdict, 'pass');
  assert.equal((await registry.validate(current, [{ ...item, text: '改版' }], async () => true))[0].verdict, 'unknown');
  assert.equal(current.attempts, 1);
});

test('machine candidates deduplicate, preserve provenance and only scoped user feedback promotes trust', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'kynflow-experience-candidates-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new ExperienceStore(directory);
  const current = task();
  current.status = 'completed';
  current.validation = await defaultValidators(visualCriterionPass).validate(current, [item], async () => true);
  for (let i = 0; i < 2; i++) await store.candidate('board', 'session', current, [item], 'run', 'test/model-v1', ['write_note', 'validate_task']);
  let entries = await new ExperienceStore(directory).list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].trust, 'machine-verified');
  assert.equal(entries[0].confirmation, 'agent');
  assert.equal(entries[0].provenance?.model, 'test/model-v1');
  await store.confirmRun('other-board', 'run', { source: 'user', verdict: 'accepted', comment: '', assetIds: [], at: 2 });
  assert.equal((await store.list())[0].trust, 'machine-verified');
  await store.confirmRun('board', 'run', { source: 'user', verdict: 'rejected', comment: '', assetIds: [], at: 3 });
  entries = await store.list();
  assert.equal(entries[0].trust, 'user-confirmed');
  assert.equal(entries[0].outcome, 'failure');
  await store.candidate('board', 'session', current, [item], 'run', 'test/model-v1', []);
  assert.equal((await store.list())[0].outcome, 'failure');
});

test('a wall-clock budget aborts a stalled model without waiting for the next tool', async () => {
  const controller = new RunController('timeout', { durationMs: 5 });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(controller.signal.aborted, true);
  assert.equal(controller.signal.reason.code, 'BUDGET_EXCEEDED');
  controller.finish(false);
  await controller.done;
});

test('estimateContextTokens uses character-class sizing instead of raw UTF-8 byte overcounting', () => {
  const cjk = estimateContextTokens('镜'.repeat(1000));
  const json = estimateContextTokens('{"prompt":"a"}'.repeat(1428));
  assert.ok(cjk > 900 && cjk < 1200, `expected realistic CJK count, got ${cjk}`);
  assert.ok(json > 4500 && json < 6500, `expected realistic JSON count, got ${json}`);
});

test('skill matching ignores generic Chinese UI commands, matches domain bigrams, and filters catalog by capability', async (t) => {
  const emptyUser = await mkdtemp(join(tmpdir(), 'kynflow-skill-match-'));
  t.after(() => rm(emptyUser, { recursive: true, force: true }));
  const skills = new SkillEngine(emptyUser);
  const allTools = ['read_skill', 'write_note', 'batch_generate_images', 'batch_generate_videos', 'visual_critic', 'view_images', 'view_video_frames', 'list_workflows', 'run_workflow', 'search_experiences', 'crop_image', 'mark_layout', 'inspect_clips', 'assemble_video'];
  for (const command of ['把这个节点删掉吧', '将选中的图重命名为S01', '把标题改成第一版和最终版']) {
    assert.deepEqual(await skills.match(command, allTools), [], `unexpected match for ${command}`);
  }
  const photo = await skills.match('产品摄影 布光', allTools);
  assert.ok(photo.some((s) => s.id === 'product-photography' || s.id === 'lighting'));
  const restore = await skills.match('老照片修复', allTools);
  assert.equal(restore[0]?.id, 'image-restoration');
  const noVisionCatalog = await skills.catalog(['read_skill', 'list_workflows', 'search_experiences']);
  assert.match(noVisionCatalog, /prompt-engineering/);
  assert.doesNotMatch(noVisionCatalog, /product-photography/);
});

test('SkillEngine cache invalidates when user skills are added, edited directly or via symlink, and removed', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kynflow-skill-cache-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skills = new SkillEngine(root, join(root, 'empty-builtin'));
  assert.deepEqual(await skills.list(), []);

  await mkdir(join(root, 'alpha'));
  const alphaFile = join(root, 'alpha', 'SKILL.md');
  await writeFile(alphaFile, '---\nname: Alpha\ndescription: first desc\n---\nBody one.');
  assert.equal((await skills.list()).map((s) => s.id).join(','), 'alpha');
  assert.match(await skills.read('alpha'), /Body one/);

  await writeFile(alphaFile, '---\nname: Alpha\ndescription: updated desc\n---\nBody two updated.');
  assert.equal((await skills.list()).find((s) => s.id === 'alpha')?.description, 'updated desc');
  assert.match(await skills.read('alpha'), /Body two updated/);

  await mkdir(join(root, 'beta'));
  const targetFile = join(root, 'beta', 'target.md');
  await writeFile(targetFile, '---\nname: Beta\ndescription: symlinked skill\n---\nTarget body v1.');
  await symlink('target.md', join(root, 'beta', 'SKILL.md'));
  assert.match(await skills.read('beta'), /Target body v1/);

  await writeFile(targetFile, '---\nname: Beta\ndescription: symlinked skill\n---\nTarget body version two modified.');
  assert.match(await skills.read('beta'), /Target body version two modified/);

  await rm(join(root, 'alpha'), { recursive: true, force: true });
  assert.deepEqual((await skills.list()).map((s) => s.id), ['beta']);
});

test('BM25 experience retrieval ignores stopword/single-char noise and favors rare domain matches', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kynflow-exp-bm25-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ExperienceStore(dir);
  await store.record('b', 's', { task: '把这个节点删掉然后重命名', strategy: '不要使用这个做法', outcome: 'failure', itemIds: ['x1'] });
  await store.record('b', 's', { task: '画一张漫画风格的人物草图', strategy: '多图拼接生成线稿', outcome: 'success', itemIds: ['x2'] });
  const target = await store.record('b', 's', { task: '玻璃香水瓶暗调反射保留LUNE标签', strategy: '使用暗背景长条反射光避免遮住文字', outcome: 'success', itemIds: ['x3'] });
  assert.deepEqual(await store.search('把这个节点删掉'), []);
  assert.deepEqual(await store.search('删除选中节点并重命名'), []);
  assert.deepEqual(await store.search('油画展厅里的大人拼图'), []);
  const hits = await store.search('香水瓶 标签 LUNE');
  assert.equal(hits[0]?.id, target.id);
});

test('optional Embedder enables semantic search for skills and experiences and degrades cleanly on failure', async (t) => {
  const skillRoot = await mkdtemp(join(tmpdir(), 'kynflow-skill-embed-'));
  const expDir = await mkdtemp(join(tmpdir(), 'kynflow-exp-embed-'));
  t.after(async () => {
    await Promise.all([rm(skillRoot, { recursive: true, force: true }), rm(expDir, { recursive: true, force: true })]);
  });
  await mkdir(join(skillRoot, 'glassware'));
  await writeFile(join(skillRoot, 'glassware', 'SKILL.md'), '---\nname: 玻璃器皿摄影\ndescription: 透明瓶身暗调轮廓反射与液面表现\n---\n暗 background 轮廓。');

  const embedder = {
    model: 'fake-embed-v1',
    async embed(texts: string[]) {
      return texts.map((text) => (/amber|perfume|玻璃|香水/.test(text) ? [1, 0] : [0, 1]));
    },
  };
  const skills = new SkillEngine(skillRoot, join(skillRoot, 'none'), embedder);
  const matched = await skills.match('amber bottle lighting', []);
  assert.equal(matched[0]?.id, 'glassware', 'semantic vector matches even without lexical overlap');

  const broken = {
    model: 'broken-embed',
    async embed(): Promise<number[][]> {
      throw new Error('embedding endpoint down');
    },
  };
  skills.setEmbedder(broken);
  assert.deepEqual(await skills.match('amber bottle lighting', []), []);
  assert.equal((await skills.match('玻璃器皿摄影', []))[0]?.id, 'glassware', 'lexical BM25 still works when embedder fails');

  const store = new ExperienceStore(expDir, embedder);
  const exp = await store.record('b', 's', { task: '玻璃瓶侧面补光', strategy: '长条柔光箱轮廓高光', outcome: 'success', itemIds: ['img1'] });
  assert.equal((await store.search('amber perfume bottle'))[0]?.id, exp.id);
  store.setEmbedder(broken);
  assert.deepEqual(await store.search('amber perfume bottle'), []);
  assert.equal((await store.search('玻璃瓶 柔光箱'))[0]?.id, exp.id);
});

test('SkillEngine supports validated user skill get/save/remove while protecting builtins and symlinks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'kynflow-skill-crud-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userRoot = join(dir, 'user-skills');
  const engine = new SkillEngine(userRoot);
  const knownTools = new Set(['read_board', 'write_note', 'view_images']);

  const saved = await engine.save(
    'brand-hero',
    {
      name: '品牌\n主图规范',
      description: '暗调护肤品\r\n白底与海报规范',
      triggers: ['品牌主图', '护肤品\n专场'],
      tools: ['read_board', 'write_note'],
      instructions: '# 主图规则\n保持瓶身比例与标签清晰。',
    },
    knownTools,
  );
  assert.equal(saved.id, 'brand-hero');
  assert.equal(saved.source, 'user');
  assert.equal(saved.name, '品牌 主图规范');
  assert.equal(saved.description, '暗调护肤品 白底与海报规范');
  assert.deepEqual(saved.triggers, ['品牌主图', '护肤品 专场']);
  assert.deepEqual(saved.tools, ['read_board', 'write_note']);

  const fetched = await engine.get('brand-hero');
  assert.equal(fetched?.instructions, '# 主图规则\n保持瓶身比例与标签清晰。');
  const matched = await engine.match('来做一张品牌主图', ['read_board', 'write_note']);
  assert.equal(matched[0]?.id, 'brand-hero');

  const updated = await engine.save(
    'brand-hero',
    { name: '品牌主图 v2', description: '更新简介', triggers: [], tools: [], instructions: '新规范正文' },
    knownTools,
  );
  assert.equal(updated.name, '品牌主图 v2');
  assert.deepEqual(updated.tools, []);
  assert.equal((await engine.get('brand-hero'))?.instructions, '新规范正文');

  await assert.rejects(() => engine.save('short-drama', { name: 'x', description: 'y', instructions: 'z' }, knownTools), /内置/);
  await assert.rejects(() => engine.remove('short-drama'), /内置/);
  await assert.rejects(() => engine.save('../escape', { name: 'x', description: 'y', instructions: 'z' }), /小写字母/);
  await assert.rejects(() => engine.save('Bad_Id', { name: 'x', description: 'y', instructions: 'z' }), /小写字母/);
  await assert.rejects(() => engine.save('unknown-tool', { name: 'x', description: 'y', tools: ['evil_tool'], instructions: 'z' }, knownTools), /未知工具/);
  await assert.rejects(() => engine.save('too-big', { name: 'x', description: 'y', instructions: 'a'.repeat(50_000) }), /48 KB/);

  const symDir = join(userRoot, 'sym-skill');
  const targetDir = join(dir, 'outside');
  await mkdir(targetDir);
  await symlink(targetDir, symDir);
  await assert.rejects(() => engine.save('sym-skill', { name: 'x', description: 'y', instructions: 'z' }), /路径无效/);
  await assert.rejects(() => engine.remove('sym-skill'), /路径无效/);

  assert.equal(await engine.remove('brand-hero'), true);
  assert.equal(await engine.get('brand-hero'), undefined);
  assert.equal(await engine.remove('brand-hero'), false);
});
