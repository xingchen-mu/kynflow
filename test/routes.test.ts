// Exercise the assembled HTTP app against isolated disk storage, without ComfyUI or model calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, get, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import type { AssetInfo, CustomWorkflow, PresetInfo, Project, WorkflowDraft } from '../shared/types.ts';
import { SkillEngine } from '../server/agent/skills.ts';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('feature routes preserve HTTP behavior and existing data paths', { timeout: 30_000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'kynflow-routes-'));
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { ...process.env, NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DATA_DIR: dataDir, COMFY_URL: 'http://127.0.0.1:9', ALLOWED_HOSTS: '', AGENT_MODEL: 'missing/test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise<void>((resolve) => server.once('exit', () => resolve()));
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      const timer = setTimeout(() => server.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    }
    await rm(dataDir, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 150 && !output.includes('kynflow server on'); attempt++) {
    assert.equal(server.exitCode, null, output);
    await pause(100);
  }
  const base = /kynflow server on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
  assert.ok(base, `Server did not start: ${output}`);
  const request = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  // Use node:http because fetch may replace a custom Host header with the URL's host.
  const statusWithHost = (path: string, host: string) => new Promise<number | undefined>((resolve, reject) => {
    const req = get(base + path, { headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Host check timed out')));
  });
  const postStatusWithHost = (path: string, host: string, body: unknown) => new Promise<number | undefined>((resolve, reject) => {
    const req = httpRequest(base + path, { method: 'POST', headers: { host, 'content-type': 'application/json' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Host check timed out')));
    req.end(JSON.stringify(body));
  });

  await t.test('offline APIs, host guard and local-only routes remain available', async () => {
    assert.equal((await (await request('/api/capabilities')).json()).comfyOnline, false);
    for (const path of ['/api/tasks', '/api/workflows', '/api/projects']) {
      assert.deepEqual(await (await request(path)).json(), []);
    }
    assert.equal((await request('/api/agent/status')).status, 200);
    const skills = await (await request('/api/agent/skills')).json();
    assert.deepEqual(skills, await new SkillEngine(join(dataDir, 'skills')).list());
    assert.ok(skills.some((s: { id: string }) => s.id === 'product-photography'));
    assert.equal(await statusWithHost('/api/settings', 'untrusted.example'), 403);
    for (const path of ['/api/agent/status', '/api/agent/skills', '/api/agent/board00001/trace', '/api/agent/board00001/experiences', '/mcp']) {
      assert.equal(await statusWithHost(path, '192.0.2.1'), 403);
    }
    const mcp = await request('/mcp', 'POST', {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'route-test', version: '1' } },
    }, { accept: 'application/json, text/event-stream' });
    assert.equal(mcp.status, 200);
    assert.match(await mcp.text(), /serverInfo/);
    const mcpGet = await request('/mcp', 'GET', undefined, { accept: 'text/event-stream' });
    assert.equal(mcpGet.status, 405);
    assert.equal(mcpGet.headers.get('allow'), 'POST');
    const mcpDelete = await request('/mcp', 'DELETE');
    assert.equal(mcpDelete.status, 405);
    assert.equal(mcpDelete.headers.get('allow'), 'POST');
    const mcpToolsRes = await request('/mcp', 'POST', {
      jsonrpc: '2.0', id: 2, method: 'tools/list', params: {},
    }, { accept: 'application/json, text/event-stream' });
    assert.equal(mcpToolsRes.status, 200);
    const mcpToolsBody = await mcpToolsRes.json() as {
      result?: { tools?: { name: string; inputSchema?: { properties?: { timeout_seconds?: { maximum?: number } } } }[] };
    };
    const waitTool = mcpToolsBody.result?.tools?.find((tool) => tool.name === 'wait_for_items');
    assert.equal(waitTool?.inputSchema?.properties?.timeout_seconds?.maximum, 50);
    const hostedInit = await request('/mcp?ext=agy', 'POST', {
      jsonrpc: '2.0', id: 3, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'route-test', version: '1' } },
    }, { accept: 'application/json, text/event-stream' });
    assert.equal(hostedInit.status, 200);
    const hostedBody = await hostedInit.json() as { result?: { instructions?: string } };
    assert.match(hostedBody.result?.instructions ?? '', /automatically watches submitted GPU tasks/);
    const plainInit = await request('/mcp', 'POST', {
      jsonrpc: '2.0', id: 4, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'route-test', version: '1' } },
    }, { accept: 'application/json, text/event-stream' });
    const plainBody = await plainInit.json() as { result?: { instructions?: string } };
    assert.doesNotMatch(plainBody.result?.instructions ?? '', /automatically watches submitted GPU tasks/);
    assert.equal((await request('/api/presence', 'PUT', { projectId: 'test-board', selection: [] })).status, 200);
    // Model downloads: status for anyone, starting them only from this machine and only for known files.
    const install = await (await request('/api/models/install')).json();
    assert.deepEqual([install.mode, install.jobs], ['offline', []]);
    assert.equal((await request('/api/models/plan', 'POST', { names: ['nothing.safetensors'] })).status, 400);
    assert.equal((await request('/api/models/downloads', 'POST', { names: ['nothing.safetensors'] })).status, 400);
    for (const path of ['/api/models/plan', '/api/models/downloads']) {
      assert.equal(await postStatusWithHost(path, '192.0.2.1', { names: ['ae.safetensors'] }), 403);
    }
    const saved = await (await request('/api/settings', 'PUT', { modelSource: 'hf-mirror', hfToken: 'hf_secret' })).json();
    assert.deepEqual([saved.settings.modelSource, saved.settings.hfTokenConfigured, JSON.stringify(saved).includes('hf_secret')], ['hf-mirror', true, false]);
    assert.equal((await request('/api/settings', 'PUT', { modelSource: 'custom', modelEndpoint: '' })).status, 400);
  });

  await t.test('skills library HTTP CRUD reads builtins, persists user skills, and validates send skills', async () => {
    const builtin = await request('/api/agent/skills/product-photography');
    assert.equal(builtin.status, 200);
    const builtinDetail = await builtin.json();
    assert.equal(builtinDetail.source, 'builtin');
    assert.ok(builtinDetail.instructions.trim().length > 0);
    assert.equal((await request('/api/agent/skills/no-such-skill')).status, 404);
    assert.equal((await request('/api/agent/skills/Bad_Id')).status, 400);

    assert.equal((await request('/api/agent/skills/product-photography', 'PUT', { name: 'X', description: 'Y', instructions: 'Z' })).status, 400);
    assert.equal((await request('/api/agent/skills/product-photography', 'DELETE')).status, 400);

    const createdRes = await request('/api/agent/skills/my-custom-skill', 'PUT', {
      name: '我的定制摄影',
      description: '定制白底和倒影规则',
      triggers: ['定制摄影', '白底倒影'],
      instructions: '# 规则\n保持自然倒影。',
    });
    assert.equal(createdRes.status, 200);
    const created = await createdRes.json();
    assert.equal(created.source, 'user');
    assert.equal(created.name, '我的定制摄影');

    const disk = await readFile(join(dataDir, 'skills', 'my-custom-skill', 'SKILL.md'), 'utf8');
    assert.match(disk, /name: 我的定制摄影/);
    const listed = await (await request('/api/agent/skills')).json();
    assert.ok(listed.some((s: { id: string; source: string }) => s.id === 'my-custom-skill' && s.source === 'user'));

    const fetched = await (await request('/api/agent/skills/my-custom-skill')).json();
    assert.equal(fetched.instructions, '# 规则\n保持自然倒影。');

    assert.equal((await request('/api/agent/skills/my-custom-skill', 'DELETE')).status, 200);
    assert.equal((await request('/api/agent/skills/my-custom-skill')).status, 404);
    assert.equal((await request('/api/agent/skills/my-custom-skill', 'DELETE')).status, 404);

    assert.equal((await request('/api/agent/board00001', 'POST', { text: 'hi', skills: 'not-an-array' })).status, 400);
  });

  await t.test('procedural feedback is local-only, board-scoped and validated without a model key', async () => {
    const project = await (await request('/api/projects', 'POST', { name: 'experience feedback' })).json() as Project;
    assert.deepEqual(await (await request(`/api/agent/${project.id}/experiences`)).json(), []);
    assert.deepEqual(await (await request(`/api/agent/${project.id}/traces`)).json(), []);
    assert.equal((await request(`/api/agent/${project.id}/traces/missing-run`)).status, 404);
    assert.equal((await request(`/api/agent/${project.id}/traces/missing-run/feedback`, 'POST', { verdict: 'accepted' })).status, 400);
    assert.equal(await postStatusWithHost(`/api/agent/${project.id}/traces/missing-run/feedback`, '192.0.2.1', { verdict: 'accepted' }), 403);
    const path = `/api/agent/${project.id}/experiences/missing/confirm`;
    assert.equal((await request(path, 'POST', { outcome: 'unknown' })).status, 400);
    assert.equal((await request(path, 'POST', { outcome: 'success' })).status, 400);
    assert.equal(await postStatusWithHost(path, '192.0.2.1', { outcome: 'success' }), 403);
    await request(`/api/projects/${project.id}`, 'DELETE');
  });

  await t.test('project saves, conflicts, events and deletion use the original JSON layout', async () => {
    const project: Project = await (await request('/api/projects', 'POST', { name: 'Route test' })).json();
    const abort = new AbortController();
    const events = await fetch(base + '/api/events', { signal: abort.signal });
    assert.match(events.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = events.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    const untilEvent = async (name: string) => {
      const timer = setTimeout(() => abort.abort(), 5000);
      try {
        while (!buffered.includes(`event: ${name}\n`)) {
          const next = await reader.read();
          assert.equal(next.done, false);
          buffered += decoder.decode(next.value, { stream: true });
        }
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await untilEvent('hello');
      const patch = await request(`/api/projects/${project.id}/items`, 'PATCH', {
        upsert: [{ id: 'note-test', kind: 'text', x: 10, y: 20, w: 200, h: 100, text: 'Saved note', createdAt: Date.now() }],
      }, { 'x-kynflow-client': 'test-client' });
      assert.equal(patch.status, 200);
      await untilEvent('project');
      assert.match(buffered, /test-client/);
      const stale = await request(`/api/projects/${project.id}`, 'PUT', { items: [], baseUpdatedAt: project.updatedAt });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).project.items.length, 1);
      assert.equal((await request(`/api/projects/${project.id}`, 'PUT', { name: 'Blind save' })).status, 409);
      const current: Project = await (await request(`/api/projects/${project.id}`)).json();
      assert.equal((await request(`/api/projects/${project.id}`, 'PUT', { name: 'Renamed', baseUpdatedAt: current.updatedAt })).status, 200);
      const saved: Project = JSON.parse(await readFile(join(dataDir, 'projects', `${project.id}.json`), 'utf8'));
      assert.equal(saved.name, 'Renamed');
      assert.equal(saved.items[0].text, 'Saved note');
      const snapshot = await request(`/api/projects/${project.id}/snapshots`, 'POST', { name: 'Before branch' });
      assert.equal(snapshot.status, 200);
      const snapshotInfo = await snapshot.json();
      assert.equal(snapshotInfo.itemCount, 1);
      assert.equal((await (await request(`/api/projects/${project.id}/snapshots`)).json()).length, 1);
      await request(`/api/projects/${project.id}/items`, 'PATCH', { upsert: [{ id: 'second-note', kind: 'text', x: 300, y: 20, w: 200, h: 100, text: 'Later note', createdAt: Date.now() }] });
      const restored = await request(`/api/projects/${project.id}/snapshots/${snapshotInfo.id}/restore`, 'POST');
      assert.equal(restored.status, 200);
      assert.equal((await restored.json()).items.length, 1);
      const branch = await request(`/api/projects/${project.id}/branches`, 'POST', { snapshotId: snapshotInfo.id, name: 'Branch copy' });
      assert.equal(branch.status, 200);
      const branchProject = await branch.json();
      assert.notEqual(branchProject.id, project.id);
      assert.equal(branchProject.name, 'Branch copy');
      assert.equal((await request(`/api/projects/${project.id}`, 'DELETE')).status, 200);
      assert.equal((await request(`/api/projects/${project.id}`)).status, 404);
    } finally {
      abort.abort();
      reader.releaseLock();
    }
  });

  await t.test('uploads, thumbnails and range requests still serve stored media', async () => {
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff0000' } }).png().toBuffer();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'test.png');
    const uploaded = await fetch(base + '/api/assets', { method: 'POST', body: form });
    assert.equal(uploaded.status, 200);
    const asset: AssetInfo = await uploaded.json();
    assert.equal(asset.width, 2);
    const listed: AssetInfo[] = await (await request('/api/assets')).json();
    assert.deepEqual(listed.map((a) => a.id), [asset.id]);
    assert.equal(listed[0].usage?.references, 0);
    const usageProject: Project = await (await request('/api/projects', 'POST', { name: 'Asset usage' })).json();
    await request(`/api/projects/${usageProject.id}/items`, 'PATCH', { upsert: [{ id: 'asset-ref', kind: 'image', x: 0, y: 0, w: 100, h: 100, asset, createdAt: Date.now() }] });
    const used = (await (await request('/api/assets')).json())[0] as AssetInfo;
    assert.equal(used.usage?.references, 1);
    assert.equal(used.usage?.projects[0]?.name, 'Asset usage');
    assert.equal(used.usage?.name, undefined);
    // The asset library shows the name its node has on the board.
    await request(`/api/projects/${usageProject.id}/items`, 'PATCH', { upsert: [{ id: 'asset-ref', kind: 'image', x: 0, y: 0, w: 100, h: 100, asset, name: 'E01-03 镜3', createdAt: Date.now() }] });
    assert.equal(((await (await request('/api/assets')).json())[0] as AssetInfo).usage?.name, 'E01-03 镜3');
    await request(`/api/projects/${usageProject.id}`, 'DELETE');
    assert.deepEqual(Buffer.from(await (await request(asset.url)).arrayBuffer()), png);
    assert.deepEqual(await readFile(join(dataDir, 'assets', asset.url.split('/').pop()!)), png);
    const range = await request(asset.url, 'GET', undefined, { range: 'bytes=0-7' });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 0-7/${png.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), png.subarray(0, 8));
    assert.equal((await request(asset.url, 'GET', undefined, { range: 'bytes=99999-' })).status, 416);
    const thumb = await request(asset.url.replace('/files/', '/files/thumb/'));
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get('content-type'), 'image/webp');
    assert.equal((await request(`/api/assets/${asset.id}`, 'DELETE')).status, 200);
    assert.equal((await request(asset.url)).status, 404);
    assert.equal((await request(`/api/assets/${asset.id}`, 'DELETE')).status, 404);
    assert.deepEqual(await (await request('/api/assets')).json(), []);
    await assert.rejects(readFile(join(dataDir, 'assets', asset.url.split('/').pop()!)));
    await assert.rejects(readFile(join(dataDir, 'thumbs', `${asset.url.split('/').pop()!}.webp`)));
  });

  await t.test('workflow imports and settings retain validation and persistence', async () => {
    const presets: PresetInfo[] = await (await request('/api/presets')).json();
    assert.ok(presets.length > 0);
    const preset = await (await request(`/api/presets/${presets[0].id}`)).json();
    const drafted = await request('/api/workflows/draft', 'POST', { json: preset.graph, name: 'Imported.json' });
    assert.equal(drafted.status, 200);
    const draft: WorkflowDraft = await drafted.json();
    assert.ok(draft.issues.some((issue) => issue.type === 'offline'));
    assert.equal(draft.workflow.capability?.source, 'degraded');
    assert.equal(
      draft.workflow.capability?.constraints.min_images,
      draft.workflow.inputs.filter((input) => input.type === 'image' && !input.optional).length,
    );
    const declared = { ...draft.workflow.capability!, source: 'declared' as const, cost: 'high' as const, expected_seconds: 123 };
    const created = await request('/api/workflows', 'POST', { workflow: { ...draft.workflow, capability: declared } });
    assert.equal(created.status, 200);
    const workflow = await created.json();
    const saved = JSON.parse(await readFile(join(dataDir, 'workflows', `${workflow.id}.json`), 'utf8'));
    assert.equal(saved.name, 'Imported');
    assert.deepEqual(
      [saved.capability.source, saved.capability.cost, saved.capability.expected_seconds],
      ['declared', 'high', 123],
    );
    const savedDraft = await request(`/api/workflows/${workflow.id}/draft`);
    assert.equal(savedDraft.status, 200);
    assert.equal((await savedDraft.json()).workflow.capability.expected_seconds, 123);
    const updated = await request(`/api/workflows/${workflow.id}`, 'PUT', { workflow: { ...draft.workflow, name: 'Updated', capability: declared } });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).capability.cost, 'high');
    const shared = await request('/api/workflows/draft', 'POST', {
      json: { format: 'kynflow/workflow', version: 1, ...workflow },
    });
    assert.equal(shared.status, 200);
    const sharedDraft: WorkflowDraft = await shared.json();
    assert.deepEqual(
      [sharedDraft.workflow.capability?.source, sharedDraft.workflow.capability?.cost, sharedDraft.workflow.capability?.expected_seconds],
      ['declared', 'high', 123],
    );
    for (const capability of [
      { ...declared, capability: 'not-a-capability' },
      { ...declared, cost: 'extreme' },
      { ...declared, expected_seconds: 0 },
    ]) {
      assert.equal((await request('/api/workflows', 'POST', { workflow: { ...draft.workflow, capability } })).status, 400);
    }
    assert.equal((await request(`/api/workflows/${workflow.id}`, 'DELETE')).status, 200);
    const krea = await (await request('/api/presets/tpl_krea2-turbo')).json();
    const kreaDraftRes = await request('/api/workflows/draft', 'POST', { json: krea.graph, name: 'Krea2.json' });
    assert.equal(kreaDraftRes.status, 200);
    const kreaDraft: WorkflowDraft = await kreaDraftRes.json();
    assert.ok(kreaDraft.workflow.inputs.some((input) => input.type === 'aspect' && input.node === '49'));
    assert.ok(kreaDraft.workflow.inputs.some((input) => input.id === 'megapixels' && input.type === 'number' && input.node === '49'));
    assert.equal(kreaDraft.workflow.capability?.constraints.controls_aspect, true);
    assert.equal((await request('/api/workflows/draft', 'POST', { json: { nodes: [], links: [] } })).status, 400);
    const settings = await request('/api/settings', 'PUT', { language: 'en', commercialOnly: true });
    assert.equal(settings.status, 200);
    assert.equal((await settings.json()).capabilities.comfyOnline, false);
    assert.equal(JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')).commercialOnly, true);
    const customSettings = await request('/api/settings', 'PUT', {
      agentModel: 'local-chat',
      agentBaseUrl: 'http://127.0.0.1:11434/v1/',
      agentApiKey: 'route-test-secret',
      agentThinking: 'medium',
      agentContextWindow: 32768,
      agentReasoning: true,
      agentApprovalMode: 'prompts',
    });
    assert.equal(customSettings.status, 200);
    const publicSettings = await (await request('/api/settings')).json();
    assert.equal(publicSettings.agentApprovalMode, 'prompts');
    assert.equal(publicSettings.agentModel, 'local-chat');
    assert.equal(publicSettings.agentContextWindow, 32768);
    assert.equal(publicSettings.agentReasoning, true);
    assert.equal((await request('/api/settings', 'PUT', { agentContextWindow: 4096 })).status, 400, 'too small to hold the instructions');
    assert.equal((await request('/api/settings', 'PUT', { agentContextWindow: 32768.5 })).status, 400);
    assert.equal((await (await request('/api/settings')).json()).agentContextWindow, 32768, 'a rejected value changes nothing');
    assert.equal(publicSettings.agentBaseUrl, 'http://127.0.0.1:11434/v1');
    assert.equal(publicSettings.agentApiKeyConfigured, true);
    assert.equal('agentApiKey' in publicSettings, false);
    const customStatus = await (await request('/api/agent/status')).json();
    assert.equal(customStatus.model, 'custom/local-chat');
    assert.equal(customStatus.vision, true);
    assert.equal(customStatus.ready, true);
    const savedSettings = JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(savedSettings.agentApiKey, 'route-test-secret');
    const cleared = await request('/api/settings', 'PUT', { clearAgentApiKey: true });
    assert.equal(cleared.status, 200);
    assert.equal((await (await request('/api/settings')).json()).agentApiKeyConfigured, false);
    assert.equal('agentApiKey' in JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')), false);
    assert.equal((await request('/api/settings', 'PUT', { agentEmbeddingBaseUrl: 'ftp://invalid.example' })).status, 400);
    assert.equal((await request('/api/settings', 'PUT', { agentBaseUrl: null })).status, 400);
    assert.equal((await request('/api/settings', 'PUT', { agentBaseUrl: 123 })).status, 400);
    assert.equal((await request('/api/settings', 'PUT', { agentEmbeddingBaseUrl: null })).status, 400);
    assert.equal((await request('/api/settings', 'PUT', { agentEmbeddingBaseUrl: { url: 'https://embed.example.com' } })).status, 400);
    const embeddingRes = await request('/api/settings', 'PUT', {
      agentEmbeddingModel: 'text-embedding-3-small',
      agentEmbeddingBaseUrl: 'https://embed.example.com/v1/',
      agentEmbeddingApiKey: 'embed-secret-key',
    });
    assert.equal(embeddingRes.status, 200);
    const embeddingSettings = await (await request('/api/settings')).json();
    assert.equal(embeddingSettings.agentEmbeddingModel, 'text-embedding-3-small');
    assert.equal(embeddingSettings.agentEmbeddingBaseUrl, 'https://embed.example.com/v1');
    assert.equal(embeddingSettings.agentEmbeddingApiKeyConfigured, true);
    assert.equal('agentEmbeddingApiKey' in embeddingSettings, false);
    assert.equal(JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')).agentEmbeddingApiKey, 'embed-secret-key');
    const clearedEmbedding = await request('/api/settings', 'PUT', { clearAgentEmbeddingApiKey: true });
    assert.equal(clearedEmbedding.status, 200);
    assert.equal((await (await request('/api/settings')).json()).agentEmbeddingApiKeyConfigured, false);
    assert.equal('agentEmbeddingApiKey' in JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')), false);
    assert.equal((await request('/api/settings', 'PUT', { agentAuxBaseUrl: 'ftp://invalid.example' })).status, 400);
    assert.equal((await request('/api/settings', 'PUT', { agentAuxBaseUrl: null })).status, 400);
    const auxRes = await request('/api/settings', 'PUT', {
      agentVision: false,
      agentAuxModel: 'critic-vl',
      agentAuxBaseUrl: 'https://aux.example.com/v1/',
      agentAuxApiKey: 'aux-secret-key',
      agentAuxVision: true,
    });
    assert.equal(auxRes.status, 200);
    const auxSettings = await (await request('/api/settings')).json();
    assert.equal(auxSettings.agentVision, false);
    assert.equal(auxSettings.agentAuxModel, 'critic-vl');
    assert.equal(auxSettings.agentAuxBaseUrl, 'https://aux.example.com/v1');
    assert.equal(auxSettings.agentAuxVision, true);
    assert.equal(auxSettings.agentAuxApiKeyConfigured, true);
    assert.equal('agentAuxApiKey' in auxSettings, false);
    assert.equal(JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')).agentAuxApiKey, 'aux-secret-key');
    const auxStatus = await (await request('/api/agent/status')).json();
    assert.equal(auxStatus.vision, false);
    assert.equal(auxStatus.auxModel, 'custom-aux/critic-vl');
    assert.equal(auxStatus.canCritique, true);
    const clearedAux = await request('/api/settings', 'PUT', { clearAgentAuxApiKey: true, agentVision: true, agentAuxModel: '', agentAuxBaseUrl: '' });
    assert.equal(clearedAux.status, 200);
    assert.equal((await (await request('/api/settings')).json()).agentAuxApiKeyConfigured, false);
    assert.equal('agentAuxApiKey' in JSON.parse(await readFile(join(dataDir, 'settings.json'), 'utf8')), false);
    const blocked = await request('/api/tasks', 'POST', { request: { op: 'image.generate', model: 'qwen', prompt: 'test' } });
    assert.equal(blocked.status, 400);
    assert.match((await blocked.json()).error, /commercial/i);
  });
});

test('online workflow save hydrates missing aspect options from object_info and persists them', { timeout: 30_000 }, async (t) => {
  const mockAspectOptions = ['1:1 (Square)', '9:16 (Portrait Widescreen)', '16:9 (Widescreen)'];
  const mockComfy = createServer((req, res) => {
    if (req.url === '/object_info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ResolutionSelector: {
          input: {
            required: {
              aspect_ratio: [mockAspectOptions],
              megapixels: ['FLOAT', { default: 1, min: 0.2, max: 4, step: 0.1 }],
            },
          },
        },
      }));
      return;
    }
    if (req.url === '/system_stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ system: { comfyui_version: '0.3.0', argv: [] }, devices: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => mockComfy.listen(0, '127.0.0.1', resolve));
  const addr = mockComfy.address();
  assert.ok(addr && typeof addr === 'object');
  const dataDir = await mkdtemp(join(tmpdir(), 'kynflow-routes-online-'));
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: '0',
      DATA_DIR: dataDir,
      COMFY_URL: `http://127.0.0.1:${addr.port}`,
      ALLOWED_HOSTS: '',
      AGENT_MODEL: 'missing/test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });
  const exited = new Promise<void>((resolve) => server.once('exit', () => resolve()));
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      const timer = setTimeout(() => server.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
    }
    mockComfy.closeAllConnections?.();
    await new Promise<void>((resolve) => mockComfy.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 150 && !output.includes('kynflow server on'); attempt++) {
    assert.equal(server.exitCode, null, output);
    await pause(100);
  }
  const base = /kynflow server on (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
  assert.ok(base, `Server did not start: ${output}`);
  const request = (path: string, method = 'GET', body?: unknown) => fetch(base + path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });

  const krea = await (await request('/api/presets/tpl_krea2-turbo')).json();
  const strippedInputs = (krea.inputs as CustomWorkflow['inputs']).map((inp) =>
    inp.type === 'aspect' ? { ...inp, options: undefined } : inp,
  );
  const payload = { name: 'Krea2 Online', kind: krea.kind, graph: krea.graph, inputs: strippedInputs, outputs: krea.outputs };

  const createdRes = await request('/api/workflows', 'POST', { workflow: payload });
  assert.equal(createdRes.status, 200);
  const created = (await createdRes.json()) as CustomWorkflow;
  assert.deepEqual(created.inputs.find((i) => i.type === 'aspect')?.options, mockAspectOptions);
  const createdDisk = JSON.parse(await readFile(join(dataDir, 'workflows', `${created.id}.json`), 'utf8')) as CustomWorkflow;
  assert.deepEqual(createdDisk.inputs.find((i) => i.type === 'aspect')?.options, mockAspectOptions);

  const updatedRes = await request(`/api/workflows/${created.id}`, 'PUT', { workflow: { ...payload, name: 'Krea2 Online Updated' } });
  assert.equal(updatedRes.status, 200);
  const updated = (await updatedRes.json()) as CustomWorkflow;
  assert.deepEqual(updated.inputs.find((i) => i.type === 'aspect')?.options, mockAspectOptions);
  const updatedDisk = JSON.parse(await readFile(join(dataDir, 'workflows', `${created.id}.json`), 'utf8')) as CustomWorkflow;
  assert.deepEqual(updatedDisk.inputs.find((i) => i.type === 'aspect')?.options, mockAspectOptions);

  const customOptions = ['1:1 (Square)', '4:3 (Standard)'];
  const preservedRes = await request(`/api/workflows/${created.id}`, 'PUT', {
    workflow: {
      ...payload,
      inputs: strippedInputs.map((inp) => (inp.type === 'aspect' ? { ...inp, options: customOptions } : inp)),
    },
  });
  assert.equal(preservedRes.status, 200);
  const preserved = (await preservedRes.json()) as CustomWorkflow;
  assert.deepEqual(preserved.inputs.find((i) => i.type === 'aspect')?.options, customOptions);
});
