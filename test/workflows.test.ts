import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { CustomWorkflow } from '../shared/types.ts';
import { WorkflowFormatError, detectWorkflow, parseWorkflowJson } from '../server/workflows/custom.ts';
import { describeCapability, matchesCapability, resolveCapability } from '../server/workflows/capability.ts';
import { RequestError, buildWorkflow } from '../server/workflows/index.ts';
import {
  extractAspectRatio,
  resolveWorkflowAspect,
  workflowAspectChoices,
  workflowControlsAspect,
  workflowDefaultAspectRatio,
} from '../shared/workflows.ts';
import { applyNumberParamChange, clearNumberParamDraft, numberParamDisplayValue } from '../src/generation/paramDrafts.ts';

const file = (name: string, width = 1024, height = 1024) => ({ comfyName: name, width, height });
const nodesOf = (graph: Record<string, { class_type: string }>) => Object.values(graph).map((n) => n.class_type);
const textOf = (graph: Record<string, { inputs: Record<string, unknown> }>) => JSON.stringify(Object.values(graph).map((n) => n.inputs));
const preset = (name: string) => {
  const p = JSON.parse(readFileSync(new URL(`../presets/${name}.json`, import.meta.url), 'utf8'));
  return { id: `tpl_${p.id}`, name: p.name, kind: p.kind, graph: p.graph, inputs: p.inputs, outputs: p.outputs, createdAt: 0, updatedAt: 0 } as CustomWorkflow;
};

test('text to image follows the aspect ratio at about one megapixel', () => {
  const wf = buildWorkflow({ op: 'image.generate', model: 'qwen', prompt: '一只猫', aspect: '16:9', quality: '1k' }, { images: [] }, 42, () => undefined);
  assert.equal(wf.expected.kind, 'image');
  const { width, height } = wf.expected;
  assert.ok(Math.abs(width / height - 16 / 9) < 0.05 && width % 32 === 0 && height % 32 === 0);
  assert.ok(Math.abs((width * height) / 2 ** 20 - 1) < 0.15);
  assert.ok(wf.outputNodes.length > 0);
});

test('reference images are wired in and 图1 becomes the model tag', () => {
  const wf = buildWorkflow(
    { op: 'image.generate', model: 'qwen', prompt: '把图1的人放进图2', aspect: 'auto', quality: '1k', images: ['a', 'b'] },
    { images: [file('a.png'), file('b.png')] },
    1,
    () => undefined,
  );
  const text = textOf(wf.graph);
  assert.ok(text.includes('a.png') && text.includes('b.png'));
  assert.ok(text.includes('<image1>') && text.includes('<image2>'));
});

test('MiniMax reference video uses its node and <Picture n> tags', () => {
  const wf = buildWorkflow(
    { op: 'video.generate', model: 'minimax-ref', prompt: '@图1 在走路', aspect: '16:9', quality: '480p', duration: 5, images: ['a'] },
    { images: [file('a.png', 1376, 768)] },
    1,
    () => undefined,
  );
  assert.equal(wf.expected.kind, 'video');
  assert.ok(nodesOf(wf.graph).includes('MiniMaxH3ReferenceToVideo'));
  assert.ok(textOf(wf.graph).includes('<Picture 1>'));
});

test('bad requests fail before anything is queued', () => {
  assert.throws(() => buildWorkflow({ op: 'image.generate', model: 'qwen', prompt: ' ', aspect: '1:1', quality: '1k' }, { images: [] }, 1, () => undefined), RequestError);
  assert.throws(() => buildWorkflow({ op: 'image.generate', model: 'qwen', prompt: 'x', aspect: '50:1', quality: '1k' }, { images: [] }, 1, () => undefined), RequestError);
  assert.throws(() => buildWorkflow({ op: 'video.generate', model: 'minimax-ref', prompt: 'x', aspect: '16:9', quality: '480p', duration: 5 }, { images: [] }, 1, () => undefined), RequestError);
});

test('an imported workflow gets the prompt, seed and a new shape with the same pixel budget', () => {
  const wf = preset('qwen-image-2512');
  const built = buildWorkflow({ op: 'custom', workflow: wf.id, prompt: '海边的灯塔', aspect: '16:9' }, { images: [], videos: [] }, 7, () => wf);
  const input = (type: string) => wf.inputs.find((i) => i.type === type)!;
  const value = (type: string) => built.graph[input(type).node].inputs[input(type).field];
  assert.equal(value('prompt'), '海边的灯塔');
  assert.equal(value('seed'), 7);
  const w = Number(value('width'));
  const h = Number(value('height'));
  const base = Number(wf.graph[input('width').node].inputs[input('width').field]) * Number(wf.graph[input('height').node].inputs[input('height').field]);
  assert.ok(Math.abs(w / h - 16 / 9) < 0.05);
  assert.ok(Math.abs((w * h) / base - 1) < 0.1);
  // The stored workflow is not changed by a run.
  assert.notEqual(wf.graph[input('prompt').node].inputs[input('prompt').field], '海边的灯塔');
});

test('importing finds the prompt and the output of an exported graph', () => {
  const wf = preset('qwen-image-2512');
  const { graph } = parseWorkflowJson(wf.graph);
  const draft = detectWorkflow(graph);
  assert.equal(draft.workflow.kind, 'image');
  assert.ok(draft.workflow.inputs.some((i) => i.type === 'prompt'));
  assert.ok(draft.workflow.outputs.length > 0);
});

test('a UI-format workflow (not "Export (API)") is refused with a hint', () => {
  assert.throws(() => parseWorkflowJson({ nodes: [], links: [], version: 0.4 }), WorkflowFormatError);
});

const graphOf = (classes: string[]) =>
  Object.fromEntries(classes.map((c, i) => [String(i + 1), { class_type: c, inputs: {} }]));
const made = (
  kind: 'image' | 'video',
  inputs: CustomWorkflow['inputs'],
  classes: string[] = ['KSampler'],
): Pick<CustomWorkflow, 'kind' | 'inputs' | 'outputs' | 'graph'> => ({ kind, inputs, outputs: ['1'], graph: graphOf(classes) as CustomWorkflow['graph'] });
const slot = (type: CustomWorkflow['inputs'][number]['type'], optional = false) => ({
  id: `${type}1`,
  type,
  node: '1',
  field: 'x',
  label: type,
  optional,
});

test('capability follows the input mapping', () => {
  assert.equal(describeCapability(made('image', [slot('prompt')])).capability, 'text_to_image');
  assert.equal(describeCapability(made('image', [slot('prompt'), slot('image')])).capability, 'image_edit');
  assert.equal(describeCapability(made('image', [slot('image'), slot('mask')])).capability, 'inpaint');
  assert.equal(describeCapability(made('video', [slot('prompt')])).capability, 'text_to_video');
  assert.equal(describeCapability(made('video', [slot('prompt'), slot('image')])).capability, 'image_to_video');
  assert.equal(describeCapability(made('video', [slot('video'), slot('image')])).capability, 'video_edit');
});

test('a graph whose class names give it away is classified by that, not by inputs', () => {
  const upscale = describeCapability(made('image', [slot('image')], ['LoadImage', 'SeedVR2Upscale', 'SaveImage']));
  assert.equal(upscale.capability, 'upscale');
  const cutout = describeCapability(made('image', [slot('image')], ['LoadImage', 'RemoveBackground', 'SaveImage']));
  assert.equal(cutout.capability, 'remove_background');
});

test('constraints say what a run needs before it is attempted', () => {
  const c = describeCapability(made('image', [slot('prompt'), slot('image'), slot('image', true), slot('width'), slot('height')])).constraints;
  assert.equal(c.requires_image, true);
  assert.equal(c.min_images, 1);
  assert.equal(c.max_images, 2);
  assert.equal(c.min_videos, 0);
  assert.equal(c.controls_aspect, true);
  assert.equal(c.requires_prompt, true);
  assert.equal(c.requires_mask, false);
  const optionalOnly = describeCapability(made('image', [slot('image', true)])).constraints;
  assert.equal(optionalOnly.requires_image, false);
  // A prompt with a default does not have to be supplied.
  const defaults = describeCapability(made('image', [{ ...slot('prompt'), default: 'a cat' }])).constraints;
  assert.equal(defaults.requires_prompt, false);
});

test('missing node metadata is recorded instead of being passed off as verified', () => {
  const wf = made('image', [slot('prompt'), slot('image')]);
  assert.equal(describeCapability(wf).source, 'degraded');
  const full = describeCapability(wf, { KSampler: {} });
  assert.equal(full.source, 'inferred');
  assert.equal(full.constraints.unverified_nodes, undefined);
  // The loader's class type is unknown to the server: still usable, but marked.
  const partial = describeCapability(made('image', [slot('image')], ['LoadImage', 'MysteryNode']), { LoadImage: {} });
  assert.equal(partial.source, 'degraded');
  assert.deepEqual(partial.constraints.unverified_nodes, ['MysteryNode']);
});

test('selection isolates capabilities and enforces the real input counts', () => {
  const edit = { ...made('image', [slot('prompt'), slot('image'), slot('image', true)]) } as CustomWorkflow;
  edit.capability = describeCapability(edit);
  const textImage = { ...made('image', [slot('prompt')]) } as CustomWorkflow;
  textImage.capability = describeCapability(textImage);
  const imageVideo = { ...made('video', [slot('prompt'), slot('image')]) } as CustomWorkflow;
  imageVideo.capability = describeCapability(imageVideo);
  const textVideo = { ...made('video', [slot('prompt')]) } as CustomWorkflow;
  textVideo.capability = describeCapability(textVideo);

  assert.equal(matchesCapability(edit, {}), true);
  assert.equal(matchesCapability(edit, { capability: 'image_edit', image_count: 1 }), true);
  assert.equal(matchesCapability(edit, { capability: 'image_edit', image_count: 2 }), true);
  assert.equal(matchesCapability(edit, { capability: 'image_edit', image_count: 0 }), false);
  assert.equal(matchesCapability(edit, { capability: 'image_edit', image_count: 3 }), false);
  assert.equal(matchesCapability(edit, { capability: 'text_to_video', image_count: 1 }), false);
  assert.equal(matchesCapability(textImage, { capability: 'text_to_image', image_count: 1 }), false);
  assert.equal(matchesCapability(imageVideo, { capability: 'image_to_video', image_count: 1 }), true);
  assert.equal(matchesCapability(edit, { capability: 'image_to_video', image_count: 1 }), false);
  assert.equal(matchesCapability(edit, { needs: 'image' }), true);
  assert.equal(matchesCapability(textVideo, { needs: 'image' }), false);
  assert.equal(matchesCapability(textVideo, { needs: 'mask' }), false);
  assert.equal(matchesCapability(edit, { video_count: 1 }), false);
});

test('selection filters unsupported aspect ratios without rejecting auto', () => {
  const fixed = { ...made('image', [slot('prompt')]) } as CustomWorkflow;
  fixed.capability = describeCapability(fixed);
  const sized = { ...made('image', [slot('prompt'), slot('width'), slot('height')]) } as CustomWorkflow;
  sized.capability = describeCapability(sized);
  const dropdown = { ...made('image', [slot('prompt'), slot('aspect')]) } as CustomWorkflow;
  dropdown.capability = describeCapability(dropdown);

  assert.equal(matchesCapability(fixed, { aspect: '16:9' }), false);
  assert.equal(matchesCapability(fixed, { aspect: 'auto' }), true);
  assert.equal(matchesCapability(sized, { aspect: '16:9' }), true);
  assert.equal(matchesCapability(dropdown, { aspect: '9:16' }), true);
});

test('old saved capabilities fall back to input mappings for minimum counts', () => {
  const legacy = { ...made('image', [slot('prompt'), slot('image'), slot('image', true)]) } as CustomWorkflow;
  const described = describeCapability(legacy);
  const { min_images: _images, min_videos: _videos, ...constraints } = described.constraints;
  legacy.capability = { ...described, constraints };

  assert.equal(matchesCapability(legacy, { image_count: 0 }), false);
  assert.equal(matchesCapability(legacy, { image_count: 1 }), true);
  assert.equal(matchesCapability(legacy, { image_count: 2 }), true);
  assert.equal(matchesCapability(legacy, { image_count: 3 }), false);
});

test('declarations override only author fields while constraints are recomputed', () => {
  const wf = made('image', [slot('prompt'), slot('image'), slot('image', true)]);
  const inferred = describeCapability(wf, { KSampler: {} });
  const declared = resolveCapability(wf, { KSampler: {} }, {
    ...inferred,
    capability: 'text_to_video',
    source: 'declared',
    cost: 'high',
    expected_seconds: 95,
    constraints: { ...inferred.constraints, min_images: 0, max_images: 99, controls_aspect: true },
  });

  assert.equal(declared.capability, 'text_to_video');
  assert.equal(declared.source, 'declared');
  assert.equal(declared.cost, 'high');
  assert.equal(declared.expected_seconds, 95);
  assert.equal(declared.constraints.min_images, 1);
  assert.equal(declared.constraints.max_images, 2);
  assert.equal(declared.constraints.controls_aspect, false);
});

test('detectWorkflow detects aspect, options, and megapixels for ResolutionSelector workflows (online and offline)', () => {
  const krea = preset('krea2-turbo');
  const info = {
    ResolutionSelector: {
      input: {
        required: {
          aspect_ratio: [[
            '1:1 (Square)',
            '2:3 (Portrait Photo)',
            '3:2 (Photo)',
            '3:4 (Portrait Standard)',
            '4:3 (Standard)',
            '9:16 (Portrait Widescreen)',
            '16:9 (Widescreen)',
            '21:9 (Ultrawide)',
          ]],
          megapixels: ['FLOAT', { default: 1, min: 0.2, max: 4, step: 0.1 }],
          multiple: ['INT', { default: 8, min: 1, max: 64 }],
        },
      },
    },
  };

  const online = detectWorkflow(krea.graph, info);
  const aspectOnline = online.workflow.inputs.find((i) => i.type === 'aspect');
  const mpOnline = online.workflow.inputs.find((i) => i.field === 'megapixels');
  assert.ok(aspectOnline);
  assert.equal(aspectOnline.node, '49');
  assert.equal(aspectOnline.field, 'aspect_ratio');
  assert.ok(aspectOnline.options?.includes('16:9 (Widescreen)'));
  assert.ok(mpOnline);
  assert.equal(mpOnline.id, 'megapixels');
  assert.equal(mpOnline.type, 'number');
  assert.equal(mpOnline.min, 0.2);
  assert.equal(mpOnline.max, 4);
  assert.equal(mpOnline.step, 0.1);
  assert.equal(online.workflow.inputs.some((i) => i.field === 'multiple'), false);
  assert.equal(describeCapability(online.workflow).constraints.controls_aspect, true);

  const offline = detectWorkflow(krea.graph);
  const aspectOffline = offline.workflow.inputs.find((i) => i.type === 'aspect');
  const mpOffline = offline.workflow.inputs.find((i) => i.field === 'megapixels');
  assert.ok(aspectOffline);
  assert.equal(aspectOffline.options, undefined);
  assert.ok(mpOffline);
  assert.equal(mpOffline.id, 'megapixels');
  assert.equal(mpOffline.type, 'number');
  assert.equal(mpOffline.default, 1);
  assert.equal(describeCapability(offline.workflow).constraints.controls_aspect, true);
});

test('detectWorkflow detects resolution/scale on aspect nodes, fallback megapixels, and avoids false positives', () => {
  const fluxRef = preset('flux2-dev-ref');
  const fluxDraft = detectWorkflow(fluxRef.graph);
  const fluxMp = fluxDraft.workflow.inputs.find((i) => i.field === 'megapixels');
  assert.ok(fluxMp);
  assert.equal(fluxMp.node, '45');
  assert.equal(fluxMp.type, 'number');

  const qwenT2i = preset('qwen-image-2.1-t2i');
  const qwenDraft = detectWorkflow(qwenT2i.graph);
  assert.equal(qwenDraft.workflow.inputs.some((i) => i.node === '459:452' && i.field === 'resolution'), false);
  assert.ok(qwenDraft.workflow.inputs.some((i) => i.node === '13' && i.field === 'megapixels'));

  const mixedSizeAndScaler = {
    '1': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '2': { class_type: 'ImageScaleToTotalPixels', inputs: { upscale_method: 'lanczos', megapixels: 1, resolution_steps: 1 } },
    '3': { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['1', 0] } },
  };
  const mixedDraft = detectWorkflow(mixedSizeAndScaler);
  assert.equal(mixedDraft.workflow.inputs.some((i) => i.field === 'megapixels'), false);

  const customSelector = {
    '1': {
      class_type: 'CustomAspectNode',
      inputs: { aspect_mode: 'crop', aspect_ratio: '16:9', resolution: '1080p', scale_factor: 1.5 },
    },
    '2': { class_type: 'SaveImage', inputs: { filename_prefix: 'out', images: ['1', 0] } },
  };
  const selectorInfo = {
    CustomAspectNode: {
      input: {
        required: {
          aspect_mode: [['crop', 'pad']],
          aspect_ratio: [['1:1', '16:9']],
          resolution: [['720p', '1080p']],
          scale_factor: ['FLOAT', { default: 1.5, min: 0.5, max: 4, step: 0.25 }],
        },
      },
    },
  };
  const customDraft = detectWorkflow(customSelector, selectorInfo);
  assert.equal(customDraft.workflow.inputs.find((i) => i.type === 'aspect')?.field, 'aspect_ratio');
  assert.equal(customDraft.workflow.inputs.some((i) => i.field === 'aspect_mode'), false);
  const resInp = customDraft.workflow.inputs.find((i) => i.field === 'resolution');
  const scaleInp = customDraft.workflow.inputs.find((i) => i.field === 'scale_factor');
  assert.equal(resInp?.type, 'select');
  assert.deepEqual(resInp?.options, ['720p', '1080p']);
  assert.equal(scaleInp?.type, 'number');
  assert.equal(scaleInp?.step, 0.25);
});

test('buildWorkflow applies aspect, megapixels, clamping, and expected size for aspect-driven presets', () => {
  const krea = preset('krea2-turbo');
  const built = buildWorkflow(
    { op: 'custom', workflow: krea.id, prompt: 'a lighthouse', aspect: '16:9', params: { megapixels: 2 } },
    { images: [], videos: [] },
    11,
    () => krea,
  );
  assert.equal(built.graph['49'].inputs.aspect_ratio, '16:9 (Widescreen)');
  assert.equal(built.graph['49'].inputs.megapixels, 2);
  assert.ok(Math.abs(built.expected.width / built.expected.height - 16 / 9) < 0.05);
  assert.ok(Math.abs((built.expected.width * built.expected.height) / 2 ** 20 - 2) < 0.15);

  const autoBuilt = buildWorkflow(
    { op: 'custom', workflow: krea.id, prompt: 'a lighthouse', aspect: 'auto', params: { megapixels: '' } },
    { images: [], videos: [] },
    12,
    () => krea,
  );
  assert.equal(autoBuilt.graph['49'].inputs.aspect_ratio, '1:1 (Square)');
  assert.equal(autoBuilt.graph['49'].inputs.megapixels, 1);

  const clampedLow = buildWorkflow(
    { op: 'custom', workflow: krea.id, prompt: 'a lighthouse', params: { megapixels: 0.05 } },
    { images: [], videos: [] },
    13,
    () => krea,
  );
  assert.equal(clampedLow.graph['49'].inputs.megapixels, 0.2);

  const clampedHigh = buildWorkflow(
    { op: 'custom', workflow: krea.id, prompt: 'a lighthouse', params: { megapixels: 10 } },
    { images: [], videos: [] },
    14,
    () => krea,
  );
  assert.equal(clampedHigh.graph['49'].inputs.megapixels, 4);

  const minimax = preset('minimax-h3-i2v');
  const autoVideo = buildWorkflow(
    { op: 'custom', workflow: minimax.id, prompt: 'camera pan', aspect: 'auto', images: ['ref'] },
    { images: [file('ref.png', 1920, 1080)], videos: [] },
    15,
    () => minimax,
  );
  assert.equal(autoVideo.graph['115'].inputs.aspect_ratio, '16:9 (Widescreen)');

  const portraitVideo = buildWorkflow(
    { op: 'custom', workflow: minimax.id, prompt: 'camera pan', aspect: '9:16', images: ['ref'] },
    { images: [file('ref.png', 1920, 1080)], videos: [] },
    16,
    () => minimax,
  );
  assert.equal(portraitVideo.graph['115'].inputs.aspect_ratio, '9:16 (Portrait Widescreen)');
  assert.ok(portraitVideo.expected.height > portraitVideo.expected.width);
});

test('buildWorkflow resolves offline-imported aspect inputs with or without live object_info', () => {
  const krea = preset('krea2-turbo');
  const offlineKrea: CustomWorkflow = {
    ...krea,
    inputs: krea.inputs.map((inp) => (inp.type === 'aspect' ? { ...inp, options: undefined } : inp)),
  };
  const info = {
    ResolutionSelector: {
      input: { required: { aspect_ratio: [['1:1 (Square)', '16:9 (Widescreen)']] } },
    },
  };
  const withInfo = buildWorkflow(
    { op: 'custom', workflow: offlineKrea.id, prompt: 'sunset', aspect: '16:9' },
    { images: [], videos: [] },
    1,
    () => offlineKrea,
    info,
  );
  assert.equal(withInfo.graph['49'].inputs.aspect_ratio, '16:9 (Widescreen)');

  const withoutInfoLabeled = buildWorkflow(
    { op: 'custom', workflow: offlineKrea.id, prompt: 'sunset', aspect: '16:9' },
    { images: [], videos: [] },
    1,
    () => offlineKrea,
  );
  assert.equal(withoutInfoLabeled.graph['49'].inputs.aspect_ratio, '1:1 (Square)');

  const plainStringWf: CustomWorkflow = {
    id: 'plain-aspect',
    name: 'Plain Aspect',
    createdAt: 0,
    updatedAt: 0,
    ...made('image', [
      slot('prompt'),
      { id: 'aspect', type: 'aspect', node: '1', field: 'aspect_ratio', label: '画面比例', default: '1:1' },
    ]),
    graph: { '1': { class_type: 'PlainAspect', inputs: { x: '', aspect_ratio: '1:1' } } },
  };
  const withoutInfoPlain = buildWorkflow(
    { op: 'custom', workflow: plainStringWf.id, prompt: 'sunset', aspect: '16:9' },
    { images: [], videos: [] },
    1,
    () => plainStringWf,
  );
  assert.equal(withoutInfoPlain.graph['1'].inputs.aspect_ratio, '16:9');
});

test('shared workflow aspect helpers support aspect-only, width+height, and non-size workflows', () => {
  const aspectOnly = made('image', [
    slot('prompt'),
    {
      id: 'aspect',
      type: 'aspect',
      node: '1',
      field: 'aspect_ratio',
      label: '画面比例',
      default: '16:9 (Widescreen)',
      options: ['1:1 (Square)', '3:4 (Portrait)', '16:9 (Widescreen)'],
    },
  ]);
  const widthHeight = made('image', [
    slot('prompt'),
    { ...slot('width'), default: 1280 },
    { ...slot('height'), default: 720 },
  ]);
  const widthOnly = made('image', [slot('prompt'), slot('width')]);
  const noSize = made('image', [slot('prompt')]);

  assert.equal(workflowControlsAspect(aspectOnly), true);
  assert.equal(workflowControlsAspect(widthHeight), true);
  assert.equal(workflowControlsAspect(widthOnly), false);
  assert.equal(workflowControlsAspect(noSize), false);

  assert.deepEqual(workflowAspectChoices(aspectOnly, ['1:1', '9:16']), ['1:1', '3:4', '16:9']);
  assert.deepEqual(workflowAspectChoices(widthHeight, ['1:1', '9:16']), ['1:1', '9:16']);

  assert.equal(resolveWorkflowAspect(aspectOnly, '16:9'), '16:9');
  assert.equal(resolveWorkflowAspect(aspectOnly, '9:16'), '3:4');
  assert.equal(resolveWorkflowAspect(aspectOnly, '16:9 (Widescreen)'), '16:9');
  assert.equal(resolveWorkflowAspect(aspectOnly, 'auto'), 'auto');
  assert.equal(resolveWorkflowAspect(noSize, '16:9'), 'auto');
  assert.equal(resolveWorkflowAspect(widthHeight, '9:16'), '9:16');

  assert.ok(Math.abs((workflowDefaultAspectRatio(aspectOnly) ?? 0) - 16 / 9) < 0.001);
  assert.ok(Math.abs((workflowDefaultAspectRatio(widthHeight) ?? 0) - 16 / 9) < 0.001);
  assert.equal(workflowDefaultAspectRatio(noSize), null);

  assert.deepEqual(extractAspectRatio('2.39:1 (Anamorphic)'), { label: '2.39:1', value: 2.39 });
  assert.equal(extractAspectRatio('crop'), null);
  assert.equal(extractAspectRatio('0:9'), null);
  assert.equal(extractAspectRatio('12:34:56'), null);
});

test('buildWorkflow trims whitespace-padded req.aspect consistently', () => {
  const krea = preset('krea2-turbo');
  const autoKrea = buildWorkflow(
    { op: 'custom', workflow: krea.id, prompt: 'lighthouse', aspect: ' auto ' },
    { images: [], videos: [] },
    1,
    () => krea,
  );
  assert.equal(autoKrea.graph['49'].inputs.aspect_ratio, '1:1 (Square)');

  const exactOptionKrea = buildWorkflow(
    { op: 'custom', workflow: krea.id, prompt: 'lighthouse', aspect: ' 16:9 (Widescreen) ' },
    { images: [], videos: [] },
    2,
    () => krea,
  );
  assert.equal(exactOptionKrea.graph['49'].inputs.aspect_ratio, '16:9 (Widescreen)');

  const minimax = preset('minimax-h3-i2v');
  const autoVideo = buildWorkflow(
    { op: 'custom', workflow: minimax.id, prompt: 'pan', aspect: ' auto ', images: ['ref'] },
    { images: [file('ref.png', 1920, 1080)], videos: [] },
    3,
    () => minimax,
  );
  assert.equal(autoVideo.graph['115'].inputs.aspect_ratio, '16:9 (Widescreen)');

  const qwen = preset('qwen-image-2512');
  const autoSize = buildWorkflow(
    { op: 'custom', workflow: qwen.id, prompt: 'pan', aspect: ' auto ', images: ['ref'] },
    { images: [file('ref.png', 1920, 1080)], videos: [] },
    4,
    () => qwen,
  );
  const wInput = qwen.inputs.find((i) => i.type === 'width')!;
  const hInput = qwen.inputs.find((i) => i.type === 'height')!;
  const w = Number(autoSize.graph[wInput.node].inputs[wInput.field]);
  const h = Number(autoSize.graph[hInput.node].inputs[hInput.field]);
  assert.ok(Math.abs(w / h - 16 / 9) < 0.05);

  const plainStringWf: CustomWorkflow = {
    id: 'plain-aspect-trim',
    name: 'Plain Aspect Trim',
    createdAt: 0,
    updatedAt: 0,
    ...made('image', [
      slot('prompt'),
      { id: 'aspect', type: 'aspect', node: '1', field: 'aspect_ratio', label: '画面比例', default: '1:1' },
    ]),
    graph: { '1': { class_type: 'PlainAspect', inputs: { x: '', aspect_ratio: '1:1' } } },
  };
  const plainBuilt = buildWorkflow(
    { op: 'custom', workflow: plainStringWf.id, prompt: 'sunset', aspect: ' 16:9 ' },
    { images: [], videos: [] },
    5,
    () => plainStringWf,
  );
  assert.equal(plainBuilt.graph['1'].inputs.aspect_ratio, '16:9');
});

test('buildWorkflow guards against non-positive anomalous input image dimensions', () => {
  const anomalous = file('broken.png', 1024, 0);

  const minimax = preset('minimax-h3-i2v');
  const videoBuilt = buildWorkflow(
    { op: 'custom', workflow: minimax.id, prompt: 'pan', aspect: 'auto', images: ['broken'] },
    { images: [anomalous], videos: [] },
    1,
    () => minimax,
  );
  assert.equal(videoBuilt.graph['115'].inputs.aspect_ratio, '1:1 (Square)');
  assert.ok(Number.isFinite(videoBuilt.expected.width) && videoBuilt.expected.width > 0);
  assert.ok(Number.isFinite(videoBuilt.expected.height) && videoBuilt.expected.height > 0);

  const unparseableAspectWf: CustomWorkflow = {
    id: 'unparseable-aspect',
    name: 'Unparseable Aspect',
    createdAt: 0,
    updatedAt: 0,
    ...made('image', [
      slot('prompt'),
      slot('image'),
      { id: 'aspect', type: 'aspect', node: '1', field: 'aspect_ratio', label: '画面比例', default: 'custom', options: ['custom'] },
    ]),
    graph: { '1': { class_type: 'CustomSelector', inputs: { x: '', aspect_ratio: 'custom' } } },
  };
  const fallbackBuilt = buildWorkflow(
    { op: 'custom', workflow: unparseableAspectWf.id, prompt: 'sunset', aspect: 'auto', images: ['broken'] },
    { images: [anomalous], videos: [] },
    2,
    () => unparseableAspectWf,
  );
  assert.deepEqual(fallbackBuilt.expected, { kind: 'image', width: 1024, height: 1024 });

  const qwen = preset('qwen-image-2512');
  const sizedBuilt = buildWorkflow(
    { op: 'custom', workflow: qwen.id, prompt: 'sunset', aspect: 'auto', images: ['broken'] },
    { images: [anomalous], videos: [] },
    3,
    () => qwen,
  );
  const wInput = qwen.inputs.find((i) => i.type === 'width')!;
  const hInput = qwen.inputs.find((i) => i.type === 'height')!;
  assert.equal(sizedBuilt.graph[wInput.node].inputs[wInput.field], 1328);
  assert.equal(sizedBuilt.graph[hInput.node].inputs[hInput.field], 1328);
});

test('numeric parameter draft helpers keep empty strings out of persisted state while clearing custom values', () => {
  assert.equal(numberParamDisplayValue('megapixels', {}, 1, {}), '1');
  assert.equal(numberParamDisplayValue('megapixels', { megapixels: '' }, 1, {}), '1');

  const clearedDefault = applyNumberParamChange('megapixels', '', {}, {});
  assert.equal(clearedDefault.valuesChanged, false);
  assert.equal('megapixels' in clearedDefault.values, false);
  assert.equal(clearedDefault.drafts.megapixels, '');
  assert.equal(numberParamDisplayValue('megapixels', clearedDefault.values, 1, clearedDefault.drafts), '');
  assert.equal(numberParamDisplayValue('megapixels', clearedDefault.values, 1, clearNumberParamDraft('megapixels', clearedDefault.drafts)), '1');

  const clearedCustom = applyNumberParamChange('megapixels', '', { megapixels: 2, other: true }, {});
  assert.equal(clearedCustom.valuesChanged, true);
  assert.equal('megapixels' in clearedCustom.values, false);
  assert.equal(clearedCustom.values.other, true);
  assert.equal(clearedCustom.drafts.megapixels, '');
  assert.equal(numberParamDisplayValue('megapixels', clearedCustom.values, 1, clearedCustom.drafts), '');
  assert.equal(numberParamDisplayValue('megapixels', clearedCustom.values, 1, clearNumberParamDraft('megapixels', clearedCustom.drafts)), '1');

  const formattedInput = applyNumberParamChange('megapixels', '1.50', {}, {});
  assert.equal(formattedInput.valuesChanged, true);
  assert.equal(formattedInput.values.megapixels, 1.5);
  assert.equal(formattedInput.drafts.megapixels, '1.50');
  assert.equal(numberParamDisplayValue('megapixels', formattedInput.values, 1, formattedInput.drafts), '1.50');
  assert.equal(numberParamDisplayValue('megapixels', formattedInput.values, 1, clearNumberParamDraft('megapixels', formattedInput.drafts)), '1.5');

  const overflowInput = applyNumberParamChange('megapixels', '1e500', { megapixels: 2 }, {});
  assert.equal(overflowInput.valuesChanged, false);
  assert.equal(overflowInput.values.megapixels, 2);
});
