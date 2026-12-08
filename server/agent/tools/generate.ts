import { redoneVersion } from '../../../shared/frames.ts';
import { msg } from '../../../shared/i18n.ts';
import { licenseLabel } from '../../../shared/licenses.ts';
import type {
  CanvasItem,
  ImageModel,
  Project,
  Task,
  TaskRequest,
  VideoModel,
  WorkflowCapability,
  WorkflowInput,
  WorkflowLike,
} from '../../../shared/types.ts';
import { workflowControlsAspect } from '../../../shared/workflows.ts';
import { list, t } from '../../i18n.ts';
import { matchesCapability } from '../../workflows/capability.ts';
import {
  type BatchJob,
  type CanvasDeps,
  type ResultWriter,
  findItems,
  inputMedia,
  launch,
  launchBatch,
  patchBoard,
  readBoard,
  stateOf,
} from '../board.ts';
import { customEstimate, imageEstimate, roughly, videoEstimate } from '../estimate.ts';
import { stabilityIssues } from '../guards.ts';
import { retriesLeft, RETRY_LIMIT } from '../review.ts';
import {
  type CanvasTool,
  clip,
  ids,
  type Json,
  MAX_BATCH,
  snapDuration,
  tool,
  type ToolContext,
  type ToolHost,
  type ToolOutput,
  VIDEO_DURATIONS,
} from './types.ts';

/** Saying what not to draw: image models draw what is named, so a "不要…" sentence tends to draw it. */
const NEGATION = /不要|不能|不可|别让|切勿|禁止|绝对|避免|千万/;

/** A shot size that cuts people off above the knees (reference images described as "脸部特写" left out). */
const CLOSE_SHOT = /中近景|中景|近景|特写/;
/** Asking to see the feet or the whole body. */
const WHOLE_BODY = /脚踩|脚下|双脚|脚尖|小腿|从头到脚|全身(?!照|像|图)/;
/** Reference images called by their shot size: not the shot being asked for. */
const REFERENCE_SHOTS = /(脸部|头肩|正脸|面部)特写|全身(照|像|图)/g;

/**
 * A note for the model when an image prompt says what not to draw or uses Markdown bold, or asks a medium
 * or close shot to show the feet (the model then pulls back to a full figure, small in the frame). Text in
 * quotes (writing that is to appear in the picture) is left alone.
 */
export function promptHint(prompts: { label: string; text: string }[]): string {
  const said = (p: { label: string }, what: string) => `${p.label ? `${p.label}：` : ''}${what}`;
  const negated: string[] = [];
  const shrunk: string[] = [];
  for (const p of prompts) {
    const plain = p.text.replace(/["“][^"”]*["”]|「[^」]*」/g, '');
    const neg = NEGATION.exec(plain);
    const bold = plain.includes('**');
    if (neg || bold) {
      const at = neg ? `「…${plain.slice(Math.max(0, neg.index - 6), neg.index + 12).replace(/\s+/g, ' ')}…」` : '';
      negated.push(said(p, [at, bold ? '加粗符号 **' : ''].filter(Boolean).join('、')));
    }
    const shot = plain.replace(REFERENCE_SHOTS, '');
    const close = CLOSE_SHOT.exec(shot);
    const whole = WHOLE_BODY.exec(shot);
    if (close && whole) shrunk.push(said(p, `${close[0]}，却写了「${whole[0]}」`));
  }
  let hint = '';
  if (negated.length) {
    hint +=
      `\n提醒：这些提示词里有否定的说法或加粗符号——${negated.slice(0, 6).join('；')}。` +
      '画图模型分不清「不要」，写进去的画面反而容易画出来，加粗也只是噪音。以后写成正面描述：人在哪一层、前面和后面各是什么；站位反复画错就用 mark_layout 标出来。';
  }
  if (shrunk.length) {
    hint +=
      `\n提醒：这些提示词的景别是中景或近景，却要求画出脚或全身——${shrunk.slice(0, 6).join('；')}。` +
      '模型会把人缩成全身像，占不满画面。中景、近景的位置关系用腰和胸以上的东西写（靠着什么、身后和身前是什么）；参考的场景图是大全景时，先用 crop_image 裁到这个镜头的取景。';
  }
  return hint;
}

function inputsLine(wf: WorkflowLike): string {
  const describe = (i: WorkflowInput) => {
    const opt = i.optional ? '（可选）' : '';
    switch (i.type) {
      case 'prompt':
        return `提示词${i.default ? '（有默认值）' : ''}`;
      case 'negative':
        return '反向提示词';
      case 'image':
        return `图片「${i.label}」${opt}`;
      case 'video':
        return `视频「${i.label}」${opt}`;
      case 'mask':
        return '蒙版';
      case 'width':
      case 'height':
      case 'aspect':
        return '画面尺寸（用 aspect 参数）';
      case 'seed':
        return '';
      default: {
        const extra = [i.options?.length ? `可选值 ${i.options.join(' / ')}` : '', i.default !== undefined ? `默认 ${String(i.default)}` : '']
          .filter(Boolean)
          .join('，');
        return `params.${i.id}「${i.label}」(${i.type}${extra ? `，${extra}` : ''})`;
      }
    }
  };
  return [...new Set(wf.inputs.map(describe).filter(Boolean))].join('；') || '无';
}

const CAPABILITY_LABEL: Record<WorkflowCapability, string> = {
  text_to_image: '文生图',
  image_edit: '图生图/编辑',
  inpaint: '局部重绘',
  upscale: '放大',
  remove_background: '抠图',
  text_to_video: '文生视频',
  image_to_video: '图生视频',
  video_edit: '视频编辑',
  text_to_audio: '文生音频',
  text_to_3d: '文生 3D',
  text_to_document: '文生文本',
  other: '其它',
};

/** What a workflow can do and what it needs, in one line. */
function capabilityLine(wf: WorkflowLike, history: Task[]): string {
  const info = wf.capability;
  if (!info) return '能力未标注';
  const c = info.constraints;
  const minImages = c.min_images ?? wf.inputs.filter((i) => i.type === 'image' && !i.optional).length;
  const minVideos = c.min_videos ?? wf.inputs.filter((i) => i.type === 'video' && !i.optional).length;
  const bits = [CAPABILITY_LABEL[info.capability]];
  if (c.max_images) bits.push(`图片 ${minImages}–${c.max_images} 张`);
  if (c.max_videos) bits.push(`视频 ${minVideos}–${c.max_videos} 个`);
  if (c.requires_mask) bits.push('需蒙版');
  if (c.controls_aspect) bits.push('可改比例');
  if (c.requires_prompt) bits.push('需提示词');
  if (info.cost) bits.push({ low: '低成本', medium: '中成本', high: '高成本' }[info.cost]);
  const measured = customEstimate(history, wf.id);
  if (measured) bits.push(`实测 GPU ${roughly(measured.seconds)}（${measured.samples} 次）`);
  else if (info.expected_seconds) bits.push(`预估 GPU ${roughly(info.expected_seconds)}`);
  else bits.push('耗时未知');
  // Only worth saying when metadata answered but some node was missing; a fully offline
  // server marks every workflow 'degraded', so repeating it per line would be noise.
  if (c.unverified_nodes?.length) bits.push(`节点信息缺失：${c.unverified_nodes.join('/')}`);
  return bits.join(' · ');
}

export function generateTools(deps: CanvasDeps, writer: ResultWriter, host: ToolHost): CanvasTool[] {
  const afterBatch = host === 'panel' ? '这一批全部结束时你会自动收到一条通知，不用 wait_for_items。' : '用 wait_for_items 等结果（单次等待有上限，超时就再调用一次）。';

  const commercial = () => Boolean(deps.commercialOnly?.());
  /** Qwen-Image 2.1 unless asked otherwise, or Z-Image when only commercially licensed models may run. */
  const imageModel = (asked?: ImageModel): ImageModel => (asked === 'zimage' || asked === 'qwen' ? asked : commercial() ? 'zimage' : 'qwen');
  const noReferences = () =>
    commercial()
      ? t('zimage 不支持参考图；用户开启了「只用可商用的模型」，Qwen-Image 2.1 也不能用。改图请用 list_workflows 里可商用的模板（如 Qwen-Image-Edit 2511），通过 run_workflow 运行')
      : t('zimage 不支持参考图，要用参考图请用 qwen');

  /** Stops before submitting a shot that the guide says will break: fine hand work or a big move under a complex camera. */
  const assertStable = (jobs: { prompt: string; name?: string | null }[]) => {
    const blocked = jobs.flatMap((j, i) => {
      const issues = stabilityIssues(j.prompt);
      return issues.length ? [{ name: j.name?.trim() || `第 ${i + 1} 段`, issues }] : [];
    });
    if (!blocked.length) return;
    const lines = blocked.flatMap((b) =>
      b.issues.map((issue) =>
        issue.risk === 'hands'
          ? t('{name}：手部「{hand}」和复杂运镜（{camera}）在同一个镜头里', { name: b.name, hand: issue.detail, camera: issue.camera })
          : t('{name}：大幅动作「{motion}」和复杂运镜（{camera}）在同一个镜头里', { name: b.name, motion: issue.detail, camera: issue.camera }),
      ),
    );
    throw new Error(
      t('视频提交前的稳定性预检没通过：\n{lines}\n改法：拆成两个镜头（一个只拍手部或大动作，运镜固定），或者把这个镜头改成固定机位、只保留一种平稳的运镜。这两样挤在同一时刻最容易画崩：多出手指、肢体粘连、人和东西粘在一起。', {
        lines: lines.join('\n'),
      }),
    );
  };

  /**
   * The failed item a retry points at. Each result's retries are counted through `retryOf`, so a chain
   * gets RETRY_LIMIT retries in all; past that the model has to ask the user instead of trying again.
   */
  const retryTarget = (project: Project, id: string): CanvasItem => {
    const [item] = findItems(project, [id]);
    if (!retriesLeft(project, item)) {
      throw new Error(
        t('「{name}」已经重做 {limit} 次，重试预算用完了：不要再用相近参数重做，用 ask_user 把原因和选项交给用户（换方案、就用这版、用户自己改）', {
          name: item.name ?? item.id,
          limit: RETRY_LIMIT,
        }),
      );
    }
    return item;
  };

  const launchVideos = async (payload: Json, ctx: ToolContext): Promise<ToolOutput> => {
    const { quality, jobs, since } = payload as {
      quality: '480p' | '720p';
      jobs: { prompt: string; frames: string[]; duration: number; name: string | null; retryOf?: string }[];
      since?: number;
    };
    assertStable(jobs);
    const p = await readBoard(deps, ctx.projectId);
    const redone: string[] = [];
    const batch: BatchJob[] = jobs.map((j) => {
      const retry = j.retryOf ? retryTarget(p, j.retryOf) : undefined;
      const frames = findItems(p, j.frames).map((f) => {
        const newer = since ? redoneVersion(p.items, f, since, (i) => stateOf(deps, i).done) : undefined;
        if (newer) redone.push(`${f.name}：\`${f.id}\` → \`${newer.id}\``);
        return newer ?? f;
      });
      const media = inputMedia(deps, frames, 'image');
      const first = frames[0];
      return {
        request: { op: 'video.generate', model: 'minimax', prompt: j.prompt, aspect: 'auto', quality, duration: j.duration, images: media.map((m) => m.id) },
        inputs: frames,
        name: j.name ?? undefined,
        ...(retry ? { retryOf: retry.id } : {}),
        // Same height as its frame, so the storyboard keeps one row per shot.
        size: { w: Math.round(first.h * (media[0].width / media[0].height)), h: first.h },
      };
    });
    const { items, failed } = await launchBatch(deps, writer, ctx.projectId, batch, { layout: 'beside', view: ctx.view });
    if (!items.length) throw new Error(failed[0]?.error ?? t('提交失败'));
    ctx.notify?.(host === 'panel' ? t('用户确认后提交的 {n} 段视频', { n: items.length }) : t('{n} 段视频', { n: items.length }), items);
    return {
      text:
        `已提交 ${items.length} 段视频：${items.map((i) => `${i.name ? `${i.name} → ` : ''}\`${i.id}\``).join('，')}` +
        (redone.length ? `\n确认卡之后重做过的首帧，用了重做后的版本：${redone.join('；')}` : '') +
        (ctx.notify ? '' : `\n${afterBatch}`),
      summary: failed.length
        ? t('{n} 段已提交，{failed} 段失败：{error}', { n: items.length, failed: failed.length, error: failed[0].error })
        : redone.length
          ? t('{n} 段已提交，其中 {redone} 段用了重做后的首帧', { n: items.length, redone: redone.length })
          : t('{n} 段已提交', { n: items.length }),
      items: items.map((i) => i.id),
    };
  };

  return [
    tool<{ prompt: string; model?: ImageModel; reference_ids?: string[]; aspect?: string; quality?: '1k' | '2k'; count?: number; name?: string; group?: string; retry_of?: string }>({
      name: 'generate_image',
      label: msg('生成图片'),
      description:
        '在画布上生成图片，结果放在第一张参考图旁边并连线（多张从上到下排成一列；写了 group 时排进那一类型的列）。提交后立刻返回新节点 id，不等结果。' +
        'qwen（默认，Qwen-Image）：质量高、能写中文字，可传最多 10 张参考图做编辑、换背景、保持人物一致，提示词里用「图1」「图2」按 reference_ids 的顺序指代。' +
        'zimage（Z-Image Turbo）：几秒出图的草图模型，不支持参考图。' +
        '重做检查不通过的节点时传 retry_of=<那个节点 id>（次数记在它身上），name 和 group 跟原来一样。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: '画面描述' },
          model: { type: 'string', enum: ['qwen', 'zimage'] },
          reference_ids: ids('参考图节点 id（只有 qwen 支持，最多 10 张）', 10),
          aspect: { type: 'string', description: '画面比例，如 16:9、9:16、1:1、3:4、4:3、21:9；auto = 跟第一张参考图一样。默认：有参考图时 auto，否则 1:1' },
          quality: { type: 'string', enum: ['1k', '2k'], description: '默认 1k' },
          count: { type: 'integer', minimum: 1, maximum: 4, description: '张数，默认 1' },
          name: { type: 'string', description: '节点名称（可选，显示在画布上）' },
          group: { type: 'string', description: '图片类型，如「全身照」「脸部特写」「场景」「关键帧」：同一类型的图从上到下排成一列，画布上已有这一列时接在它下面（可选）' },
          retry_of: { type: 'string', description: '重做的来源：检查不通过的那个节点 id（可选）' },
        },
        required: ['prompt'],
      },
      describe: (a) => clip(a.prompt ?? ''),
      prompts: (a) => [{ label: a.name?.trim() ?? '', text: a.prompt ?? '', refs: a.reference_ids ?? [] }],
      async run(args, ctx) {
        const model = imageModel(args.model);
        const refIds = args.reference_ids ?? [];
        if (model === 'zimage' && refIds.length) throw new Error(noReferences());
        if (refIds.length > 10) throw new Error(t('参考图最多 {n} 张', { n: 10 }));
        const p = await readBoard(deps, ctx.projectId);
        const refs = findItems(p, refIds);
        const media = inputMedia(deps, refs, 'image');
        const request: TaskRequest = {
          op: 'image.generate',
          model,
          prompt: args.prompt,
          aspect: args.aspect?.trim() || (refs.length ? 'auto' : '1:1'),
          quality: args.quality === '2k' ? '2k' : '1k',
          images: media.map((m) => m.id),
        };
        const count = Math.min(4, Math.max(1, Math.round(args.count ?? 1)));
        const retry = args.retry_of ? retryTarget(p, args.retry_of) : undefined;
        const { items, error } = await launch(deps, writer, ctx.projectId, { request, count, inputs: refs, name: args.name, group: args.group, retryOf: retry?.id, images: true, view: ctx.view });
        const made = items.map((i) => `\`${i.id}\``).join(' ');
        return {
          text:
            `已提交 ${items.length} 张，新节点：${made}。每张${roughly(imageEstimate(deps.tasks.list(), request))}（前面有排队任务会更久）。${error ? `另有 ${count - items.length} 张提交失败：${error}` : ''}` +
            promptHint([{ label: '', text: args.prompt }]),
          summary: t('{n} 张已提交', { n: items.length }),
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ prompt: string; model?: VideoModel; image_ids?: string[]; aspect?: string; quality?: '480p' | '720p'; duration?: number; count?: number; name?: string; retry_of?: string }>({
      name: 'generate_video',
      label: msg('生成视频'),
      description:
        '用 MiniMax H3 在画布上生成带音频的视频，提交后立刻返回新节点 id，不等结果。很慢：一段要几分钟，具体按这台服务器的实测速度算（面板里写在 <canvas_context>，外部 agent 用 get_context 查），GPU 一次只跑一个任务。' +
        'minimax（默认）：image_ids 可传 0–2 张，第 1 张是首帧、第 2 张是尾帧，不传就是纯文生视频。' +
        'minimax-ref（多图参考）：image_ids 传 1–9 张参考图（人物、场景、道具、分镜），提示词里用 @图1、@图2 指代。' +
        '提示词写动作、镜头运动、对白和声音，不要只重复画面内容。重做检查不通过的视频节点时传 retry_of=<那个节点 id>（次数记在它身上）。',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string' },
          model: { type: 'string', enum: ['minimax', 'minimax-ref'] },
          image_ids: ids('首帧/尾帧或参考图的节点 id', 9),
          aspect: { type: 'string', description: '16:9、9:16、1:1、4:3、3:4；auto = 跟第一张图一样。默认：有图时 auto，否则 16:9' },
          quality: { type: 'string', enum: ['480p', '720p'], description: '默认 480p，720p 更清晰也更慢' },
          duration: { type: 'integer', enum: VIDEO_DURATIONS, description: '秒数，默认 5' },
          count: { type: 'integer', minimum: 1, maximum: 2, description: '默认 1' },
          name: { type: 'string', description: '节点名称（可选）' },
          retry_of: { type: 'string', description: '重做的来源：检查不通过的那个视频节点 id（可选）' },
        },
        required: ['prompt'],
      },
      describe: (a) => clip(a.prompt ?? ''),
      prompts: (a) => [{ label: a.name?.trim() ?? '', text: a.prompt ?? '', refs: a.image_ids ?? [] }],
      async run(args, ctx) {
        const model: VideoModel = args.model === 'minimax-ref' ? 'minimax-ref' : 'minimax';
        const imageIds = args.image_ids ?? [];
        if (model === 'minimax' && imageIds.length > 2) throw new Error(t('minimax 最多 2 张图（首帧、尾帧）；要用更多参考图请用 minimax-ref'));
        if (model === 'minimax-ref' && !imageIds.length) throw new Error(t('minimax-ref 至少需要 1 张参考图'));
        if (imageIds.length > 9) throw new Error(t('参考图最多 {n} 张', { n: 9 }));
        const p = await readBoard(deps, ctx.projectId);
        const frames = findItems(p, imageIds);
        const media = inputMedia(deps, frames, 'image');
        const duration = snapDuration(args.duration);
        const request: TaskRequest = {
          op: 'video.generate',
          model,
          prompt: args.prompt,
          aspect: args.aspect?.trim() || (frames.length ? 'auto' : '16:9'),
          quality: args.quality === '720p' ? '720p' : '480p',
          duration,
          images: media.map((m) => m.id),
        };
        const count = Math.min(2, Math.max(1, Math.round(args.count ?? 1)));
        const retry = args.retry_of ? retryTarget(p, args.retry_of) : undefined;
        const { items, error } = await launch(deps, writer, ctx.projectId, { request, count, inputs: frames, name: args.name, retryOf: retry?.id, view: ctx.view });
        return {
          text: `已提交 ${items.length} 段 ${duration} 秒视频，新节点：${items.map((i) => `\`${i.id}\``).join(' ')}。预计 GPU ${roughly(videoEstimate(deps.tasks.list(), request.quality, items.map(() => duration)).seconds)}（前面有排队任务会更久）。${error ? `另有 ${count - items.length} 段提交失败：${error}` : ''}`,
          summary: t('{n} 段已提交（{duration} 秒）', { n: items.length, duration }),
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ capability?: string; needs?: 'image' | 'video' | 'mask'; image_count?: number; video_count?: number; aspect?: string }>({
      name: 'list_workflows',
      readOnly: true,
      parallelSafe: true,
      label: msg('查看工作流'),
      description:
        '列出能用的工作流：id、能力（文生图 / 图生图编辑 / 局部重绘 / 放大 / 抠图 / 文生视频 / 图生视频 / 视频编辑）、约束、成本耗时、输入和参数。' +
        '运行前按 capability 和实际 image_count / video_count 筛选，要求明确比例时传 aspect；只能从返回的候选里选 run_workflow。' +
        '没有候选时按补救建议处理，不要用相近能力代替。不确定有哪些能力时可先不带条件列全部。',
      parameters: {
        type: 'object',
        properties: {
          capability: {
            type: 'string',
            description: '按能力筛选，如 image_edit、image_to_video、upscale',
          },
          needs: {
            type: 'string',
            enum: ['image', 'video', 'mask'],
            description: '只列出接受这类输入的（兼容旧调用；有实际数量时用 image_count / video_count）',
          },
          image_count: { type: 'integer', minimum: 0, description: '实际会传入的图片数量，包括 0；不确定时不传' },
          video_count: { type: 'integer', minimum: 0, description: '实际会传入的视频数量，包括 0；不确定时不传' },
          aspect: { type: 'string', description: '明确要求的画面比例，如 16:9；auto 或不传表示不筛选比例' },
        },
      },
      describe: () => t('可用的工作流'),
      async run(args, ctx) {
        const query = args ?? {};
        const caps = await deps.capabilities();
        const all = deps.workflows();
        const ready = all.filter((w) => !caps.features[`custom:${w.id}`]?.length && !w.inputs.some((i) => i.type === 'mask'));
        const blocked = all.filter((w) => !ready.includes(w));
        const blockedText = blocked.length
          ? `\n暂不可用：${blocked
              .slice(0, 3)
              .map((w) => {
                const missing = caps.features[`custom:${w.id}`] ?? [];
                return missing.length ? `「${w.name}」缺 ${missing.join('、')}` : `「${w.name}」需要蒙版，请在画布选中图片后手动运行`;
              })
              .join('；')}${blocked.length > 3 ? `；另有 ${blocked.length - 3} 个` : ''}`
          : '';
        const pool = ready.filter((w) => matchesCapability(w, query));
        if (!pool.length) {
          const queried = query.capability || query.needs || query.image_count !== undefined || query.video_count !== undefined || (query.aspect && query.aspect !== 'auto');
          if (!queried) return { text: `没有能用的工作流。请先导入一个节点和模型齐全的工作流。${blockedText}`, summary: t('{n} 个可用', { n: 0 }) };

          const capPool = ready.filter((w) => matchesCapability(w, { capability: query.capability, needs: query.needs }));
          const countPool = capPool.filter((w) => matchesCapability(w, { image_count: query.image_count, video_count: query.video_count }));
          let reason: string;
          if (!capPool.length) {
            const have = [...new Set(ready.map((w) => w.capability?.capability).filter((c): c is WorkflowCapability => Boolean(c)))];
            const labels = have.map((c) => `${CAPABILITY_LABEL[c]}(${c})`).join('、');
            const capability = query.capability ? (CAPABILITY_LABEL[query.capability as WorkflowCapability] ?? query.capability) : '';
            const want = [capability, query.needs ? `接受${query.needs}输入` : ''].filter(Boolean).join(' + ');
            reason = `没有满足「${want}」的工作流。现在可用能力：${labels || '无'}。请导入一个能力与输入类型相符、依赖齐全的工作流`;
          } else if (!countPool.length) {
            const requirements = capPool.slice(0, 3).map((w) => {
              const images = w.inputs.filter((i) => i.type === 'image');
              const videos = w.inputs.filter((i) => i.type === 'video');
              const parts = [
                query.image_count !== undefined ? `图片需 ${images.filter((i) => !i.optional).length}–${images.length} 张` : '',
                query.video_count !== undefined ? `视频需 ${videos.filter((i) => !i.optional).length}–${videos.length} 个` : '',
              ].filter(Boolean);
              return `「${w.name}」${parts.join('，')}`;
            });
            reason = `能力相符，但实际素材数量不符：${requirements.join('；')}。请调整素材数量，或在编辑器里修正必需/可选输入映射`;
          } else {
            reason = `能力与素材数量相符，但这些工作流不支持把比例改为 ${query.aspect}。请在编辑器里添加宽高或比例输入映射，或导入支持比例控制的工作流`;
          }
          return { text: `${reason}。${blockedText}\n不要运行其它能力代替。`, summary: t('无匹配') };
        }
        const history = deps.tasks.list();
        const ranks = await ctx.workflowRanks?.(pool);
        const sorted = ranks ? ranks.map((r) => pool.find((w) => w.id === r.id)!) : pool;
        const lines = sorted.map((w) => {
          const license = licenseLabel(`custom:${w.id}`, (zh) => zh);
          const rank = ranks?.find((r) => r.id === w.id);
          const route = rank ? ` · 路由分 ${rank.score}（执行 ${rank.samples} 次，用户质量反馈 ${rank.qualitySamples} 次${rank.quality === null ? '，质量未知' : ''}）` : '';
          return `- \`${w.id}\`「${w.name}」· ${capabilityLine(w, history)}${route}${license ? ` · ${license}` : ''}${w.description ? ` · ${clip(w.description, 80)}` : ''}\n  输入：${inputsLine(w)}`;
        });
        return {
          text: `能用的工作流 ${pool.length} 个：\n${lines.join('\n')}${blockedText}`,
          summary: t('{n} 个可用', { n: pool.length }),
        };
      },
    }),

    tool<{
      workflow_id: string;
      prompt?: string;
      negative?: string;
      image_ids?: string[];
      video_ids?: string[];
      aspect?: string;
      params?: Record<string, string | number | boolean>;
      count?: number;
      name?: string;
      group?: string;
      retry_of?: string;
    }>({
      name: 'run_workflow',
      label: msg('运行工作流'),
      description: '运行 list_workflows 里列出的工作流，结果放到画布上并连线。提交后立刻返回新节点 id。图片、视频输入按工作流里的顺序传节点 id。重做检查不通过的节点时传 retry_of=<那个节点 id>（次数记在它身上）。\n示例：{"workflow_id":"qwen-edit","image_ids":["img1"],"prompt":"把图1中的主角外套换成深蓝风衣","aspect":"16:9","group":"角色换装"}',
      parameters: {
        type: 'object',
        properties: {
          workflow_id: { type: 'string' },
          prompt: { type: 'string' },
          negative: { type: 'string' },
          image_ids: ids('图片输入的节点 id，按顺序'),
          video_ids: ids('视频输入的节点 id，按顺序'),
          aspect: { type: 'string', description: '画面比例（工作流有尺寸输入时才有用），如 16:9；auto = 跟第一张输入图一样' },
          params: { type: 'object', description: '其它参数：键是 list_workflows 里 params.<id> 的 id，值是字符串、数字或布尔' },
          count: { type: 'integer', minimum: 1, maximum: 4 },
          name: { type: 'string', description: '节点名称（可选）' },
          group: { type: 'string', description: '出图的工作流：图片类型，如「全身照」「脸部特写」「场景」「关键帧」：同一类型的图从上到下排成一列，画布上已有这一列时接在它下面（可选）' },
          retry_of: { type: 'string', description: '重做的来源：检查不通过的那个节点 id（可选）' },
        },
        required: ['workflow_id'],
      },
      describe: (a) => a.workflow_id,
      prompts: (a) => (a.prompt?.trim() ? [{ label: a.name?.trim() ?? '', text: a.prompt, refs: [...(a.image_ids ?? []), ...(a.video_ids ?? [])] }] : []),
      async run(args, ctx) {
        const wf = deps.workflows().find((w) => w.id === args.workflow_id);
        if (!wf) throw new Error(t('没有 id 为 {id} 的工作流（用 list_workflows 查看）', { id: args.workflow_id }));
        const caps = await deps.capabilities();
        const missing = caps.features[`custom:${wf.id}`] ?? [];
        if (missing.length) throw new Error(t('这个工作流暂时不可用：{reason}', { reason: missing.join('、') }));
        if (wf.inputs.some((i) => i.type === 'mask')) throw new Error(t('这个工作流需要蒙版，请用户在画布上选中图片后手动运行'));
        const prompt = wf.inputs.find((i) => i.type === 'prompt');
        if (prompt && !String(prompt.default ?? '').trim() && !args.prompt?.trim()) throw new Error(t('这个工作流需要提示词'));
        const p = await readBoard(deps, ctx.projectId);
        const imageItems = findItems(p, args.image_ids ?? []);
        const videoItems = findItems(p, args.video_ids ?? []);
        for (const kind of ['image', 'video'] as const) {
          const slots = wf.inputs.filter((i) => i.type === kind);
          const given = (kind === 'image' ? imageItems : videoItems).length;
          const required = slots.filter((i) => !i.optional).length;
          const labels = list(slots.map((s) => t(s.label)));
          if (given > slots.length) throw new Error(kind === 'image' ? t('这个工作流最多 {n} 个图片输入', { n: slots.length }) : t('这个工作流最多 {n} 个视频输入', { n: slots.length }));
          if (given < required) throw new Error(kind === 'image' ? t('这个工作流需要 {n} 个图片输入：{list}', { n: required, list: labels }) : t('这个工作流需要 {n} 个视频输入：{list}', { n: required, list: labels }));
        }
        const images = inputMedia(deps, imageItems, 'image');
        const videos = inputMedia(deps, videoItems, 'video');
        const controlsAspect = workflowControlsAspect(wf);
        const askedAspect = args.aspect?.trim();
        if (askedAspect && askedAspect !== 'auto' && !controlsAspect) {
          throw new Error(t('这个工作流不支持调整画面比例，请在编辑器里添加宽高或比例输入映射'));
        }
        const request: TaskRequest = {
          op: 'custom',
          workflow: wf.id,
          prompt: args.prompt,
          negative: args.negative,
          images: images.map((m) => m.id),
          videos: videos.map((m) => m.id),
          aspect: controlsAspect ? askedAspect || 'auto' : 'auto',
          params: args.params ?? {},
        };
        const count = Math.min(4, Math.max(1, Math.round(args.count ?? 1)));
        const retry = args.retry_of ? retryTarget(p, args.retry_of) : undefined;
        const { items, error } = await launch(deps, writer, ctx.projectId, {
          request,
          count,
          inputs: [...imageItems, ...videoItems],
          name: args.name ?? wf.name,
          group: args.group,
          retryOf: retry?.id,
          images: wf.kind === 'image',
          view: ctx.view,
        });
        return {
          text: `已提交「${wf.name}」${items.length} 次，新节点：${items.map((i) => `\`${i.id}\``).join(' ')}。${error ? `另有 ${count - items.length} 次提交失败：${error}` : ''}`,
          summary: `${t(wf.name)} · ${t('{n} 个已提交', { n: items.length })}`,
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ ids: string[]; timeout_seconds?: number }>({
      name: 'wait_for_items',
      readOnly: true,
      label: msg('等待结果'),
      description:
        '等这些节点生成完（或失败），返回每个的结果。需要拿结果做下一步时才用；视频很慢，除非用户要求，否则提交后不必等。超时后返回当前进度，可以再次调用。',
      parameters: {
        type: 'object',
        properties: {
          ids: { ...ids('要等的节点 id', 20), minItems: 1 },
          timeout_seconds: { type: 'integer', minimum: 10, maximum: 1200, description: '最多等多久，默认 300' },
        },
        required: ['ids'],
      },
      describe: (a) => t('{n} 个节点', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.ids);
        const taskIds = new Set(items.map((i) => i.taskId).filter(Boolean));
        const deadline = Date.now() + Math.min(1200, Math.max(10, args.timeout_seconds ?? 300)) * 1000;
        const states = () => items.map((item) => ({ item, state: stateOf(deps, item) }));
        const isOpen = (s: ReturnType<typeof stateOf>) => !s.done && !s.finished;

        const final = await new Promise<ReturnType<typeof states>>((resolve) => {
          let last = '';
          const check = () => {
            const now = states();
            const open = now.filter((s) => isOpen(s.state));
            const first = open[0]?.state;
            const line = `${now.length - open.length}/${now.length} 完成${first && !first.done ? ` · ${first.text}` : ''}`;
            if (line !== last) ctx.progress?.(line);
            last = line;
            if (!open.length || Date.now() >= deadline || ctx.signal?.aborted || ctx.interrupt?.aborted) {
              deps.tasks.off('task', onTask);
              clearInterval(timer);
              ctx.signal?.removeEventListener('abort', check);
              ctx.interrupt?.removeEventListener('abort', check);
              resolve(now);
            }
          };
          const onTask = (task: Task) => {
            if (taskIds.has(task.id)) check();
          };
          deps.tasks.on('task', onTask);
          const timer = setInterval(check, 5000);
          ctx.signal?.addEventListener('abort', check);
          ctx.interrupt?.addEventListener('abort', check);
          check();
        });

        ctx.seen?.(final.filter(({ state }) => !isOpen(state)).map(({ item }) => item.id));
        const lines = final.map(({ item, state }) =>
          state.done ? `\`${item.id}\` 完成（${state.media.width}×${state.media.height}）` : `\`${item.id}\` ${state.finished ? state.text : `还没好：${state.text}`}`,
        );
        const done = final.filter((s) => s.state.done).length;
        const open = final.filter((s) => isOpen(s.state)).length;
        const failed = final.length - done - open;
        return {
          text:
            lines.join('\n') +
            (!open ? '' : ctx.interrupt?.aborted ? '\n（用户发来了新消息，先停止等待）' : '\n（等待超时，可以稍后再调用 wait_for_items）'),
          summary: [t('{done}/{total} 完成', { done, total: final.length }), failed ? t('{n} 个失败', { n: failed }) : '', open ? t('{n} 个还在生成', { n: open }) : ''].filter(Boolean).join(t('，')),
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ jobs: { prompt: string; reference_ids?: string[]; aspect?: string; name?: string; group?: string; retry_of?: string }[]; model?: ImageModel; quality?: '1k' | '2k' }>({
      name: 'batch_generate_images',
      label: msg('批量出图'),
      description:
        `一次提交多张图（最多 ${MAX_BATCH} 张），每张有自己的提示词和参考图（规则同 generate_image）。` +
        '每张写 group（图片类型）：同一类型的图按顺序从上到下排成一列，不同类型的列并排；画布上已有这一类型的列时，新图接在它下面。同一类型的图在整个画布上用同一个 group 名。' +
        `提交后立刻返回；${afterBatch}分镜关键帧 group 写「关键帧」、按镜头顺序提交，name 写镜头编号。` +
        '重做检查不通过的图时，在这一张的 retry_of 写那个节点 id（次数记在它身上）。',
      parameters: {
        type: 'object',
        properties: {
          jobs: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BATCH,
            items: {
              type: 'object',
              properties: {
                prompt: { type: 'string' },
                reference_ids: ids('参考图节点 id（只有 qwen 支持，最多 10 张）', 10),
                aspect: { type: 'string', description: '如 16:9、9:16、1:1；auto = 跟第一张参考图一样' },
                name: { type: 'string', description: '节点名称，如 S01 或「程诺 · 全身」' },
                group: { type: 'string', description: '图片类型，如「全身照」「脸部特写」「场景」「关键帧」：同一类型的图从上到下排成一列，画布上已有这一列时接在它下面' },
                retry_of: { type: 'string', description: '重做的来源：检查不通过的那个节点 id（可选）' },
              },
              required: ['prompt'],
            },
          },
          model: { type: 'string', enum: ['qwen', 'zimage'] },
          quality: { type: 'string', enum: ['1k', '2k'], description: '默认 1k' },
        },
        required: ['jobs'],
      },
      describe: (a) => t('{n} 张', { n: a.jobs?.length ?? 0 }),
      prompts: (a) => (a.jobs ?? []).slice(0, MAX_BATCH).map((j) => ({ label: j.name?.trim() ?? '', text: j.prompt ?? '', refs: j.reference_ids ?? [] })),
      async run(args, ctx) {
        const model = imageModel(args.model);
        const p = await readBoard(deps, ctx.projectId);
        // Check every job before queueing any, so a bad id does not leave half a batch.
        const jobs: BatchJob[] = args.jobs.slice(0, MAX_BATCH).map((j, n) => {
          const refIds = j.reference_ids ?? [];
          if (model === 'zimage' && refIds.length) throw new Error(t('第 {n} 张：{reason}', { n: n + 1, reason: noReferences() }));
          const refs = findItems(p, refIds.slice(0, 10));
          const media = inputMedia(deps, refs, 'image');
          const retry = j.retry_of ? retryTarget(p, j.retry_of) : undefined;
          return {
            request: {
              op: 'image.generate',
              model,
              prompt: j.prompt,
              aspect: j.aspect?.trim() || (refs.length ? 'auto' : '1:1'),
              quality: args.quality === '2k' ? '2k' : '1k',
              images: media.map((m) => m.id),
            },
            inputs: refs,
            name: j.name,
            group: j.group,
            retryOf: retry?.id,
          };
        });
        const { items, failed } = await launchBatch(deps, writer, ctx.projectId, jobs, { layout: 'groups', view: ctx.view });
        if (!items.length) throw new Error(failed[0]?.error ?? t('提交失败'));
        ctx.notify?.(t('{n} 张图片', { n: items.length }), items);
        const listText = items.map((i) => `${i.name ? `${i.name} → ` : ''}\`${i.id}\``).join('\n');
        const errors = failed.map((f) => `第 ${f.index + 1} 张提交失败：${f.error}`).join('\n');
        return {
          text:
            `已提交 ${items.length} 张：\n${listText}${errors ? `\n${errors}` : ''}\n${ctx.notify ? '全部结束时你会收到通知。' : afterBatch}` +
            promptHint(args.jobs.slice(0, MAX_BATCH).map((j, i) => ({ label: j.name?.trim() || `第 ${i + 1} 张`, text: j.prompt ?? '' }))),
          summary: failed.length ? t('{n} 张已提交，{failed} 张失败', { n: items.length, failed: failed.length }) : t('{n} 张已提交', { n: items.length }),
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ jobs: { prompt: string; first_frame_id: string; last_frame_id?: string; duration?: number; name?: string; retry_of?: string }[]; quality?: '480p' | '720p' }>({
      name: 'batch_generate_videos',
      label: msg('批量出视频'),
      description:
        `一次提交多段图生视频（MiniMax H3，最多 ${MAX_BATCH} 段），每段从自己的首帧图开始，可选尾帧；视频放在首帧右边。重做检查不通过的某一段时在该条传 retry_of=<那个节点 id>。` +
        '提交前会做稳定性预检：同一段里既有精细手部动作或大幅动作、又有复杂运镜（两种以上的运镜，或环绕、手持、快速摇移）会被直接拒收，按提示拆镜头或改成固定机位。' +
        (host === 'panel'
          ? '这一步很耗 GPU，会先在面板上请用户确认：调用后告诉用户在等他确认，然后结束这一轮；用户确认后会自动提交，全部结束时你会收到通知。' +
            '确认卡弹出后又重做了某个镜头的首帧时（name 和 group 跟原来一样），不用重新提交：用户确认时会自动换成重做后的版本。再调用一次会让之前没确认的卡作废。'
          : `这一步很耗 GPU（一块 GPU 排队跑，get_context 里有实测速度，返回结果里有这一批的预计时间），调用前先跟用户确认。提交后立刻返回；${afterBatch}`) +
        '\n示例：{"jobs":[{"first_frame_id":"kf1","prompt":"主角缓缓抬头望向雨夜霓虹，镜头缓慢推进，雨声轻柔","duration":5,"name":"S01"}],"quality":"480p"}',
      parameters: {
        type: 'object',
        properties: {
          jobs: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BATCH,
            items: {
              type: 'object',
              properties: {
                prompt: { type: 'string' },
                first_frame_id: { type: 'string', description: '首帧图片节点 id' },
                last_frame_id: { type: 'string', description: '尾帧图片节点 id（可选）' },
                duration: { type: 'integer', enum: VIDEO_DURATIONS, description: '秒数，默认 5；镜头短也生成 5 秒，剪辑时再裁' },
                name: { type: 'string', description: '节点名称，如 S01' },
                retry_of: { type: 'string', description: '重做的来源：检查不通过的那个视频节点 id（可选）' },
              },
              required: ['prompt', 'first_frame_id'],
            },
          },
          quality: { type: 'string', enum: ['480p', '720p'], description: '默认 480p' },
        },
        required: ['jobs'],
      },
      describe: (a) => t('{n} 段', { n: a.jobs?.length ?? 0 }),
      prompts: (a) =>
        (a.jobs ?? []).slice(0, MAX_BATCH).map((j) => ({ label: j.name?.trim() ?? '', text: j.prompt ?? '', refs: [j.first_frame_id, ...(j.last_frame_id ? [j.last_frame_id] : [])].filter(Boolean) })),
      async run(args, ctx) {
        assertStable(args.jobs.slice(0, MAX_BATCH));
        const p = await readBoard(deps, ctx.projectId);
        const quality = args.quality === '720p' ? '720p' : '480p';
        const jobs = args.jobs.slice(0, MAX_BATCH).map((j) => {
          const frames = findItems(p, [j.first_frame_id, ...(j.last_frame_id ? [j.last_frame_id] : [])]);
          inputMedia(deps, frames, 'image');
          const retry = j.retry_of ? retryTarget(p, j.retry_of) : undefined;
          return {
            prompt: j.prompt,
            frames: frames.map((f) => f.id),
            duration: snapDuration(j.duration),
            name: j.name ?? null,
            ...(retry ? { retryOf: retry.id } : {}),
          };
        });
        const seconds = jobs.reduce((n, j) => n + j.duration, 0);
        const since = Date.now();
        const estimate = videoEstimate(deps.tasks.list(), quality, jobs.map((j) => j.duration));
        const minutes = Math.max(1, Math.round(estimate.seconds / 60));
        if (host === 'mcp') {
          const out = await launchVideos({ quality, jobs }, ctx);
          return { ...out, text: `${out.text}\n预计 GPU 约 ${minutes} 分钟（共 ${seconds} 秒、${quality}）。` };
        }
        return {
          text: `已在面板上请用户确认：${jobs.length} 段、共 ${seconds} 秒、${quality}，预计 GPU 约 ${minutes} 分钟。用户确认后会自动提交，全部结束时你会收到通知。现在告诉用户在等他确认，然后结束这一轮。`,
          summary: t('等待确认'),
          approval: {
            title: t('生成 {n} 段视频', { n: jobs.length }),
            detail: t(
              estimate.measured
                ? '共 {seconds} 秒 · {quality} · 预计 GPU 约 {minutes} 分钟（按这台服务器以往的速度估算，期间其他生成任务要排队）'
                : '共 {seconds} 秒 · {quality} · 预计 GPU 约 {minutes} 分钟（按参考显卡的速度估算，期间其他生成任务要排队）',
              { seconds, quality, minutes },
            ),
            payload: { quality, jobs, since },
            frames: jobs.map((j) => j.frames[0]),
            since,
          },
        };
      },
      approve: launchVideos,
    }),

    tool<{ ids: string[]; remove?: boolean }>({
      name: 'cancel_items',
      destructive: true,
      label: msg('取消生成'),
      description: '取消这些节点还在排队或生成中的任务。remove=true 时顺便把这些占位节点从画布上删掉（只删还没有结果的，已经生成好的图和视频不会删）。',
      parameters: {
        type: 'object',
        properties: { ids: { ...ids('节点 id'), minItems: 1 }, remove: { type: 'boolean', description: '同时删掉这些占位节点，默认 false' } },
        required: ['ids'],
      },
      describe: (a) => t('{n} 个节点', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.ids);
        const cancelled: string[] = [];
        for (const item of items) {
          if (!item.taskId) continue;
          const [task] = deps.tasks.list([item.taskId]);
          if (task?.status !== 'queued' && task?.status !== 'running') continue;
          await deps.tasks.cancel(item.taskId);
          cancelled.push(item.id);
        }
        ctx.seen?.(items.map((i) => i.id));
        const removable = args.remove ? items.filter((i) => i.kind !== 'text' && i.kind !== 'prompt' && !stateOf(deps, i).done).map((i) => i.id) : [];
        if (removable.length) await patchBoard(deps, ctx.projectId, { remove: removable });
        return {
          text: (cancelled.length ? `已取消：${cancelled.map((id) => `\`${id}\``).join(' ')}` : '这些节点没有进行中的任务') + (removable.length ? `；已从画布删掉 ${removable.length} 个占位` : ''),
          summary: removable.length ? t('取消了 {n} 个，删掉 {removed} 个占位', { n: cancelled.length, removed: removable.length }) : t('取消了 {n} 个', { n: cancelled.length }),
          items: cancelled.filter((id) => !removable.includes(id)),
        };
      },
    }),
  ];
}
