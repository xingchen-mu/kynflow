import { msg } from '../../../shared/i18n.ts';
import type { CanvasItem, ReviewReason } from '../../../shared/types.ts';
import { list, t } from '../../i18n.ts';
import { type CanvasDeps, describeItem, findItems, inputMedia, patchBoard, readBoard, stateOf } from '../board.ts';
import { imageEstimate, roughly, videoEstimate } from '../estimate.ts';
import { GUIDES } from '../guides.ts';
import { contactSheet, probe, soundSpans, type Tile, videoFrame } from '../media.ts';
import { REASON_FIX, REASON_LABEL, RETRY_LIMIT, retriesLeft, REVIEW_REASONS } from '../review.ts';
import {
  type CanvasTool,
  chunk,
  ids,
  MAX_LISTED,
  MAX_REVIEW_CLIPS,
  placed,
  settingsOf,
  tool,
  type ToolOutput,
  VIEWABLE,
} from './types.ts';

export function inspectTools(deps: CanvasDeps): CanvasTool[] {
  /** What one more run like this costs in GPU time, for the retry budget line. */
  const retryCost = (item: CanvasItem): string => {
    const req = item.request;
    if (req?.op === 'image.generate') return `重做一次${roughly(imageEstimate(deps.tasks.list(), req))}`;
    if (req?.op === 'video.generate') return `重做一次${roughly(videoEstimate(deps.tasks.list(), req.quality, [req.duration]).seconds)}`;
    return '';
  };

  return [
    tool<{ ids?: string[]; kind?: 'image' | 'video' | 'text' | 'prompt'; group?: string; status?: 'all' | 'done' | 'running' | 'failed' | 'review_fail' }>({
      name: 'read_board',
      readOnly: true,
      parallelSafe: true,
      label: msg('读取画布'),
      description:
        '列出画布上的节点：id、图片还是视频、名称、尺寸或生成状态、由哪些节点生成、提示词，以及在画布上的位置（左上角坐标，x 向右、y 向下）和显示大小。传 ids 时只看这些节点，给出完整提示词和生成参数；也可按 kind / group / status 过滤大画布。',
      parameters: {
        type: 'object',
        properties: {
          ids: ids('只看这些节点（可选）'),
          kind: { type: 'string', enum: ['image', 'video', 'text', 'prompt'], description: '按节点类型过滤（可选）' },
          group: { type: 'string', description: '按分组名过滤（可选）' },
          status: { type: 'string', enum: ['all', 'done', 'running', 'failed', 'review_fail'], description: '按状态过滤（可选）：done 已完成、running 生成中、failed 出错、review_fail 复核或视觉审查未过' },
        },
      },
      describe: (a) => (a.ids?.length ? t('{n} 个节点', { n: a.ids.length }) : a.group ? a.group : t('全部节点')),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        if (args.ids?.length) {
          const items = findItems(p, args.ids);
          return {
            text: items.map((i) => describeItem(deps, i, 4000) + placed(i) + settingsOf(i.request)).join('\n'),
            summary: t('{n} 个节点', { n: items.length }),
            items: items.map((i) => i.id),
          };
        }
        let filtered = p.items;
        const filters: string[] = [];
        if (args.kind) {
          filtered = filtered.filter((i) => i.kind === args.kind);
          filters.push(`kind=${args.kind}`);
        }
        if (args.group?.trim()) {
          const g = args.group.trim();
          filtered = filtered.filter((i) => i.group === g);
          filters.push(`group=${g}`);
        }
        if (args.status && args.status !== 'all') {
          filtered = filtered.filter((i) => {
            const st = stateOf(deps, i);
            if (args.status === 'done') return st.done;
            if (args.status === 'running') return !st.done && !i.error;
            if (args.status === 'failed') return Boolean(i.error);
            if (args.status === 'review_fail') return i.review?.verdict === 'fail' || i.critic?.verdict === 'fail';
            return true;
          });
          filters.push(`status=${args.status}`);
        }
        const shown = filtered.slice(-MAX_LISTED);
        const lines = shown.map((i) => `- ${describeItem(deps, i)}${placed(i)}`);
        const more = filtered.length > shown.length ? `\n（只列出了最新的 ${shown.length} 个）` : '';
        const filterLabel = filters.length ? `（筛选：${filters.join('，')}，命中 ${filtered.length} 个）` : '';
        return {
          text: filtered.length ? `画布「${p.name}」共 ${p.items.length} 个节点${filterLabel}：\n${lines.join('\n')}${more}` : `画布「${p.name}」${filters.length ? `在筛选 ${filters.join('，')} 下没有节点` : '是空的'}`,
          summary: t('{n} 个节点', { n: filtered.length }),
        };
      },
    }),

    tool<{ name: string; section?: string }>({
      name: 'read_guide',
      readOnly: true,
      parallelSafe: true,
      label: msg('读手册'),
      description:
        '读做某类作品的手册：步骤、规则、自查清单和例子。开始做之前先读全文（不传 section）；之后哪一步的规则记不清了，就只重读那一节，不要凭印象做。现有的手册：' +
        GUIDES.map((g) => `${g.id}（${g.when}；分节：${g.sections.map((s) => s.id).join('、')}）`).join('；'),
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', enum: GUIDES.map((g) => g.id) },
          section: { type: 'string', enum: [...new Set(GUIDES.flatMap((g) => g.sections.map((s) => s.id)))], description: '只读这一节；不传就读全文' },
        },
        required: ['name'],
      },
      describe: (a) => {
        const g = GUIDES.find((x) => x.id === a.name);
        const s = g?.sections.find((x) => x.id === a.section);
        return g ? (s ? t('{guide} · {section}', { guide: t(g.title), section: t(s.title) }) : t(g.title)) : (a.name ?? '');
      },
      async run(args) {
        const g = GUIDES.find((x) => x.id === args.name);
        if (!g) throw new Error(`没有叫 ${args.name} 的手册，现有：${GUIDES.map((x) => x.id).join('、')}`);
        const sections = args.section ? g.sections.filter((s) => s.id === args.section) : g.sections;
        if (!sections.length) throw new Error(`${g.id} 手册里没有 ${args.section} 这一节，现有：${g.sections.map((s) => s.id).join('、')}`);
        return {
          text: sections.map((s) => s.text).join('\n\n'),
          summary: sections.length === 1 ? t('{guide} · {section}', { guide: t(g.title), section: t(sections[0].title) }) : t(g.title),
        };
      },
    }),

    tool<{ ids: string[] }>({
      name: 'view_images',
      readOnly: true,
      parallelSafe: true,
      label: msg('查看图片'),
      vision: true,
      description: '查看画布上的图片节点（一次最多 4 张），用来检查生成质量或看懂参考图。视频看不了，可以看它的首帧或参考图。',
      parameters: { type: 'object', properties: { ids: { ...ids('图片节点 id', 4), minItems: 1 } }, required: ['ids'] },
      describe: (a) => t('{n} 张', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.ids.slice(0, 4));
        const images: ToolOutput['images'] = [];
        const lines: string[] = [];
        for (const item of items) {
          const state = stateOf(deps, item);
          if (!state.done) {
            lines.push(`\`${item.id}\`：${state.text}，还没有图可看`);
            continue;
          }
          const stored = deps.assets.get(state.media.id);
          if (state.media.kind !== 'image' || !stored || !VIEWABLE.has(stored.mime)) {
            const what = state.media.kind === 'video' ? '是视频' : state.media.kind === 'audio' ? '是音频' : state.media.kind === 'model3d' ? '是 3D 模型' : state.media.kind === 'document' ? '是文档' : '文件格式看不了';
            lines.push(`\`${item.id}\`：${what}，看不了`);
            continue;
          }
          images.push({ data: (await deps.assets.read(stored)).toString('base64'), mimeType: stored.mime });
          lines.push(`第 ${images.length} 张：${describeItem(deps, item, 200)}`);
        }
        return { text: lines.join('\n'), images, summary: t('{n} 张图片', { n: images.length }), items: items.map((i) => i.id) };
      },
    }),

    tool<{ id: string; count?: number; start?: number; end?: number }>({
      name: 'view_video_frames',
      readOnly: true,
      parallelSafe: true,
      vision: true,
      label: msg('看视频画面'),
      description:
        '把视频节点按时间抽帧，拼成一张带时间标注的图来看画面（一次 2–12 帧，默认 6 帧）。拆解参考视频时先用它看整条，再对关键段落传 start / end 细看。视频不能直接播放；要把某一帧单独留在画布上，用 capture_frame。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '视频节点 id' },
          count: { type: 'number', minimum: 2, maximum: 12, description: '抽几帧，默认 6' },
          start: { type: 'number', minimum: 0, description: '只看这一段，从第几秒开始；默认从 0' },
          end: { type: 'number', minimum: 0, description: '看到第几秒；默认到结尾' },
        },
        required: ['id'],
      },
      describe: (a) => t('{n} 帧', { n: a.count ?? 6 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const [video] = findItems(p, [args.id]);
        const [media] = inputMedia(deps, [video], 'video');
        const stored = deps.assets.get(media.id);
        if (!stored) throw new Error(t('节点 {id} 的视频文件不见了', { id: video.id }));
        const path = deps.assets.path(stored);
        const info = await probe(path, ctx.signal);
        const count = Math.max(2, Math.min(12, Math.round(args.count ?? 6)));
        // Seeking exactly at the end can land past the last frame, so stop just short of it.
        const last = Math.max(0, info.duration - 0.05);
        const from = Math.max(0, Math.min(args.start ?? 0, last));
        const to = Math.min(last, Math.max(from, args.end ?? last));
        const at = Array.from({ length: count }, (_, i) => Math.round((from + ((to - from) * i) / (count - 1)) * 100) / 100);
        const tiles = await Promise.all(at.map(async (s) => ({ image: await videoFrame(path, s, ctx.signal), label: `${s.toFixed(1)}s` })));
        const sheet = await contactSheet(tiles, count > 6 ? 4 : 3);
        return {
          text: `\`${video.id}\`${video.name ? ` ${video.name}` : ''}：${info.duration.toFixed(2)} 秒，${info.width}×${info.height}，${Math.round(info.fps)} fps，${info.hasAudio ? '有声音' : '没有音轨'}。抽了 ${count} 帧：${at.map((s) => `${s.toFixed(1)}s`).join('、')}。`,
          images: [{ data: sheet.toString('base64'), mimeType: 'image/jpeg' }],
          summary: t('{n} 帧', { n: count }),
          items: [video.id],
        };
      },
    }),

    tool<{ ids: string[] }>({
      name: 'review_items',
      readOnly: true,
      parallelSafe: true,
      label: msg('审片'),
      vision: true,
      description:
        `把最多 16 个图片或视频节点拼成带编号的大图来检查：图片每 4 张拼一张，视频每段取开头、中间、结尾三帧（编号后面加 a、b、c），一次最多 ${MAX_REVIEW_CLIPS} 段视频。比一张张用 view_images 省。` +
        '检查：人物是不是同一个人、有没有多出来的人、人是不是画面的主体（人太小、比分镜表的景别远的要重做）、背景对不对；站位：每个人在哪一层（屋里、门框、阳台、栏杆外）、脚有没有踩在地面上、和墙、栏杆、家具谁在前谁在后、左右是不是和分镜表一样；视线：有没有人盯着镜头（分镜没要求就算错），说话的两个人是不是看着对方；人和家具、道具接触的地方（坐的椅子、靠的桌子、手里拿的东西）有没有粘在一起或穿过去；视频还要看动作有没有做出来、人物有没有变形。' +
        '站位画错了，用 mark_layout 在底图上标出位置再出，不要只是换个说法重画；人太小，先用 crop_image 把场景图裁到这一镜的取景再出。',
      parameters: { type: 'object', properties: { ids: { ...ids('节点 id', 16), minItems: 1 } }, required: ['ids'] },
      describe: (a) => t('{n} 个', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.ids.slice(0, 16));
        const stills: Tile[] = [];
        const clips: Tile[][] = [];
        const lines: string[] = [];
        const skipped: string[] = [];
        let n = 0;
        for (const item of items) {
          const state = stateOf(deps, item);
          const stored = state.done ? deps.assets.get(state.media.id) : undefined;
          if (!state.done || !stored) {
            skipped.push(`\`${item.id}\` (${state.done ? t('文件不见了') : state.text})`);
            continue;
          }
          const path = deps.assets.path(stored);
          if (stored.kind === 'video') {
            if (clips.length >= MAX_REVIEW_CLIPS) {
              skipped.push(`\`${item.id}\` (一次最多看 ${MAX_REVIEW_CLIPS} 段视频)`);
              continue;
            }
            const { duration } = await probe(path, ctx.signal);
            const at = [Math.min(0.3, duration / 4), duration / 2, Math.max(0, duration - 0.4)];
            const label = String(++n);
            clips.push(await Promise.all(at.map(async (s, k) => ({ image: await videoFrame(path, s, ctx.signal), label: `${label}${'abc'[k]}` }))));
            lines.push(`${label}a、${label}b、${label}c = 开头、中间、结尾：${describeItem(deps, item, 120)}`);
          } else {
            stills.push({ image: path, label: String(++n) });
            lines.push(`${n} = ${describeItem(deps, item, 120)}`);
          }
        }
        if (!n) throw new Error(t('没有可看的画面：{list}', { list: list(skipped) }));
        const sheets = await Promise.all([
          ...chunk(stills, 4).map((c) => contactSheet(c, 2)),
          ...chunk(clips, 2).map((c) => contactSheet(c.flat(), 3)),
        ]);
        return {
          text: `${sheets.length > 1 ? `共 ${sheets.length} 张拼图，图片在前、视频在后。` : ''}拼图里的编号：\n${lines.join('\n')}${skipped.length ? `\n跳过：${skipped.join('、')}` : ''}`,
          images: sheets.map((sheet) => ({ data: sheet.toString('base64'), mimeType: 'image/jpeg' })),
          summary: t('{n} 个', { n }),
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ entries: { id: string; verdict: 'pass' | 'fail'; reason?: ReviewReason; note?: string }[] }>({
      name: 'record_review',
      label: msg('记检查结论'),
      description:
        '在图片或视频节点上记录人工/主模型自查备忘（不替代 visual_critic 独立视觉硬约束验收）：verdict 是 pass 或 fail；fail 时 reason 从这些里选：' +
        REVIEW_REASONS.map((r) => `${r}（${REASON_LABEL[r]}）`).join('、') +
        '，note 一句话写清哪里不对。结论留在节点上，之后的对话里 read_board 也看得到。' +
        `不通过的重做时，在 generate_image、batch_generate_images、generate_video、batch_generate_videos、run_workflow 里带 retry_of=<这个节点的 id>：每个结果最多重做 ${RETRY_LIMIT} 次；` +
        '预算用完还不行，就用 ask_user 把原因和选项交给用户，不要自己再试。',
      parameters: {
        type: 'object',
        properties: {
          entries: {
            type: 'array',
            minItems: 1,
            maxItems: 16,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '节点 id' },
                verdict: { type: 'string', enum: ['pass', 'fail'] },
                reason: { type: 'string', enum: REVIEW_REASONS, description: '没通过的原因（fail 时写）' },
                note: { type: 'string', description: '哪里不对，一句话（可选）' },
              },
              required: ['id', 'verdict'],
            },
          },
        },
        required: ['entries'],
      },
      describe: (a) => t('{n} 个', { n: a.entries?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const entries = args.entries.slice(0, 16);
        const items = findItems(p, entries.map((e) => e.id));
        const now = Date.now();
        const next: CanvasItem[] = [];
        const lines: string[] = [];
        let passed = 0;
        let failed = 0;
        for (const [i, e] of entries.entries()) {
          const item = items[i];
          if (item.kind === 'text' || item.kind === 'prompt') throw new Error(t('节点 {id} 是文本节点：检查结论只记在图片和视频上', { id: item.id }));
          const state = stateOf(deps, item);
          if (!state.done) throw new Error(t('节点 {id} 还没有结果（{state}），等它生成完再记结论', { id: item.id, state: state.text }));
          const ok = e.verdict === 'pass';
          const reason = ok ? undefined : REVIEW_REASONS.includes(e.reason as ReviewReason) ? (e.reason as ReviewReason) : 'other';
          const note = e.note?.trim().slice(0, 120) || undefined;
          next.push({ ...item, review: { verdict: ok ? 'pass' : 'fail', ...(reason ? { reason } : {}), ...(note ? { note } : {}), at: now } });
          if (ok) {
            passed++;
            lines.push(`\`${item.id}\` 通过`);
            continue;
          }
          failed++;
          const left = retriesLeft(p, item);
          const cost = left ? retryCost(item) : '';
          lines.push(
            `\`${item.id}\` 不通过（${REASON_LABEL[reason!]}）${note ? `：${note}` : ''}。改法：${REASON_FIX[reason!]}。` +
              (left
                ? `还能重做 ${left} 次${cost ? `（${cost}）` : ''}：重做时传 retry_of=\`${item.id}\`，name 和 group 跟原来一样。`
                : `重试预算（${RETRY_LIMIT} 次）已经用完：不要再重做，用 ask_user 把原因和「换方案 / 就用这版 / 用户自己改」交给用户选。`),
          );
        }
        await patchBoard(deps, ctx.projectId, { upsert: next });
        return {
          text: lines.join('\n'),
          summary: t('{passed} 个通过，{failed} 个不通过', { passed, failed }),
          items: next.map((i) => i.id),
        };
      },
    }),

    tool<{ ids: string[] }>({
      name: 'inspect_clips',
      readOnly: true,
      parallelSafe: true,
      label: msg('听声音'),
      description:
        '查看视频节点的时长，以及哪几秒有明显的声音（生成的镜头里通常就是台词；环境声很轻，不算）。剪辑前用它决定每段裁到哪里：台词常常在镜头后半段才说，别按分镜秒数直接裁掉。',
      parameters: { type: 'object', properties: { ids: { ...ids('视频节点 id', 40), minItems: 1 } }, required: ['ids'] },
      describe: (a) => t('{n} 段', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.ids);
        const media = inputMedia(deps, items, 'video');
        const lines: string[] = [];
        for (const [i, m] of media.entries()) {
          const stored = deps.assets.get(m.id);
          if (!stored) throw new Error(t('节点 {id} 的视频文件不见了', { id: items[i].id }));
          const path = deps.assets.path(stored);
          const info = await probe(path, ctx.signal);
          const spans = info.hasAudio ? await soundSpans(path, info.duration, -28, ctx.signal) : [];
          const sound = !info.hasAudio ? '没有音轨' : spans.length ? `明显的声音在 ${spans.map((s) => `${s.start.toFixed(2)}–${s.end.toFixed(2)}`).join('、')} 秒` : '只有很轻的环境声，没有台词';
          lines.push(`\`${items[i].id}\`${items[i].name ? ` ${items[i].name}` : ''}：${info.duration.toFixed(2)} 秒；${sound}`);
        }
        return { text: lines.join('\n'), summary: t('{n} 段', { n: items.length }), items: items.map((i) => i.id) };
      },
    }),
    tool<{ ids: string[]; focus: string; count?: number; start?: number; end?: number }>({
      name: 'analyze_media',
      readOnly: true,
      parallelSafe: true,
      vision: true,
      label: msg('分析画面'),
      description:
        '在隔离的视觉子上下文里分析多张图片或参考视频（最多 8 个节点），只把结构化中文分析摘要返回主对话，不把原始图片塞进主窗口。适合爆款复刻拉片、长视频逐秒拆解和大批参考图分析。',
      parameters: {
        type: 'object',
        properties: {
          ids: { ...ids('要分析的图片或视频节点 id', 8), minItems: 1 },
          focus: { type: 'string', maxLength: 1000, description: '想重点看什么（如：逐秒镜头拆解、角色服装配色、人物站位与光影）' },
          count: { type: 'number', minimum: 2, maximum: 12, description: '视频抽帧数，默认 8' },
          start: { type: 'number', minimum: 0, description: '视频只看这一段：起始秒数（可选）' },
          end: { type: 'number', minimum: 0, description: '视频只看这一段：结束秒数（可选）' },
        },
        required: ['ids', 'focus'],
      },
      describe: (a) => t('{n} 个', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        if (!ctx.harness?.analyzeMedia) {
          throw new Error(t('隔离画面分析需要内置助手运行时；请改用 view_images 或 view_video_frames'));
        }
        const focus = String(args.focus ?? '').trim();
        if (!focus) throw new Error(t('请说明分析重点'));
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.ids.slice(0, 8));
        const images: { data: string; mimeType: string }[] = [];
        const notes: string[] = [];
        const stillTiles: Tile[] = [];
        for (const item of items) {
          const state = stateOf(deps, item);
          const stored = state.done ? deps.assets.get(state.media.id) : undefined;
          if (!state.done || !stored) {
            notes.push(`- \`${item.id}\`：${state.done ? '文件不见了' : state.text}`);
            continue;
          }
          const path = deps.assets.path(stored);
          if (stored.kind === 'video') {
            const info = await probe(path, ctx.signal);
            const count = Math.max(2, Math.min(12, Math.round(args.count ?? 8)));
            const last = Math.max(0, info.duration - 0.05);
            const from = Math.max(0, Math.min(args.start ?? 0, last));
            const to = Math.min(last, Math.max(from, args.end ?? last));
            const at = Array.from({ length: count }, (_, i) => Math.round((from + ((to - from) * i) / (count - 1)) * 100) / 100);
            const tiles = await Promise.all(at.map(async (sec) => ({ image: await videoFrame(path, sec, ctx.signal), label: `${sec.toFixed(1)}s` })));
            const sheet = await contactSheet(tiles, count > 6 ? 4 : 3);
            images.push({ data: sheet.toString('base64'), mimeType: 'image/jpeg' });
            const spans = info.hasAudio ? await soundSpans(path, info.duration, -28, ctx.signal) : [];
            const audio = !info.hasAudio ? '无音轨' : spans.length ? `明显人声/声音段：${spans.map((s) => `${s.start.toFixed(2)}–${s.end.toFixed(2)}s`).join('、')}` : '仅轻环境声';
            notes.push(`- 视频 \`${item.id}\`（${item.name || '未命名'}）：${info.duration.toFixed(2)}s，${info.width}×${info.height}，抽帧 ${at.map((s) => `${s.toFixed(1)}s`).join('、')}；${audio}`);
          } else if (stored.kind === 'image' && VIEWABLE.has(stored.mime)) {
            stillTiles.push({ image: path, label: item.name || item.id });
            notes.push(`- 图片 \`${item.id}\`（${item.name || '未命名'}）：${stored.width}×${stored.height}`);
          } else {
            notes.push(`- \`${item.id}\`：暂不支持分析类型 ${stored.kind}`);
          }
        }
        for (const group of chunk(stillTiles, 4)) {
          images.push({ data: (await contactSheet(group, 2)).toString('base64'), mimeType: 'image/jpeg' });
        }
        if (!images.length) throw new Error(t('没有可分析的已完成图片或视频'));
        const prompt = `分析重点：${focus}\n\n素材元数据：\n${notes.join('\n')}`;
        const analysis = await ctx.harness.analyzeMedia({ prompt, images }, ctx.signal);
        return {
          text: `${analysis}\n\n[以上由隔离视觉子上下文提取，未把原图留在主对话中]`,
          summary: t('已分析 {n} 个', { n: items.length }),
          items: items.map((i) => i.id),
        };
      },
    }),
  ];
}
