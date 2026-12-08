import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { boundsOf, displaySize, GAP, placeRow } from '../../../shared/geometry.ts';
import { msg } from '../../../shared/i18n.ts';
import type { AssetInfo, CanvasItem, CutListEntry } from '../../../shared/types.ts';
import { publicAsset } from '../../assets/store.ts';
import { t } from '../../i18n.ts';
import {
  type CanvasDeps,
  findItems,
  inputMedia,
  LONG_SIDE,
  patchBoard,
  placeGroups,
  readBoard,
  stateOf,
} from '../board.ts';
import { editIssues } from '../guards.ts';
import { type Arrangement, arrange, besideOf, clearOf, type Side } from '../layout.ts';
import {
  concatClips,
  cropFrame,
  type Cut,
  DIALOGUE_LUFS,
  frameDistance,
  frameSignature,
  KEYFRAME_TOLERANCE,
  lastFrame,
  MARK_COLORS,
  markBoxes,
  probe,
  soundSpans,
  videoFrame,
} from '../media.ts';
import {
  type CanvasTool,
  formerly,
  ids,
  type Json,
  MAX_LISTED,
  tool,
  type ToolContext,
  type ToolHost,
  type ToolOutput,
} from './types.ts';

const SIDES: Side[] = ['right', 'left', 'below', 'above'];
const ARRANGEMENTS: Arrangement[] = ['row', 'column', 'grid', 'groups'];
const ARRANGED: Record<Arrangement, string> = { row: '一行', column: '一列', grid: '网格', groups: '按类型分列' };

/**
 * Re-runs the same edit (concatClips) from a stored cut list, without the keyframe/edit
 * gate checks. Used by the 'recompose' button: redo a shot, then recompose to pick it up.
 */
export async function runCut(
  deps: CanvasDeps,
  projectId: string,
  cutList: CutListEntry[],
  options: { subtitles?: boolean; level?: boolean },
  signal?: AbortSignal,
  progress?: (text: string) => void,
): Promise<{ asset: AssetInfo; cut: Cut; items: CanvasItem[] }> {
  const p = await readBoard(deps, projectId);
  const items = findItems(p, cutList.map((c) => c.id));
  const media = inputMedia(deps, items, 'video');
  const clips = media.map((m, i) => {
    const stored = deps.assets.get(m.id);
    if (!stored) throw new Error(t('节点 {id} 的视频文件不见了', { id: items[i].id }));
    const c = cutList[i];
    const lines = (c.lines ?? []).flatMap((l) => (l?.text?.trim() ? [{ text: l.text.trim().slice(0, 200), from: l.from, to: l.to }] : []));
    return { path: deps.assets.path(stored), start: c.start, end: c.end, lines };
  });
  progress?.(t('剪辑 {n} 段…', { n: clips.length }));
  const dir = await mkdtemp(join(tmpdir(), 'kynflow-cut-'));
  try {
    const out = join(dir, 'cut.mp4');
    const cut = await concatClips(clips, out, signal, { level: options.level !== false, subtitles: options.subtitles !== false });
    const info = await probe(out, signal);
    const asset = await deps.assets.save(await readFile(out), { filename: 'cut.mp4', mime: 'video/mp4', size: { width: info.width, height: info.height }, name: '成片' });
    return { asset: publicAsset(asset), cut, items };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function boardTools(deps: CanvasDeps, host: ToolHost): CanvasTool[] {
  /**
   * The board cannot undo what the assistant does, so a snapshot comes first; the user restores it from
   * 项目快照. Only the latest few of these are kept.
   */
  const snapshotFirst = async (projectId: string, name: string): Promise<string> => {
    const snap = await deps.projects.createSnapshot(projectId, name, { auto: true });
    return snap ? `动手前存了快照「${snap.name}」，用户可以在顶栏菜单的「项目快照」里恢复。` : '';
  };

  /** Takes finished items off the board; their files stay in the asset library. */
  const deleteItems = async (payload: Json, ctx: ToolContext): Promise<ToolOutput> => {
    const { ids: doomed } = payload as { ids: string[] };
    const p = await readBoard(deps, ctx.projectId);
    const present = doomed.filter((id) => p.items.some((i) => i.id === id));
    const saved = present.length ? await snapshotFirst(ctx.projectId, t('助手删除 {n} 个节点之前', { n: present.length })) : '';
    if (present.length) await patchBoard(deps, ctx.projectId, { remove: present });
    const gone = doomed.length - present.length;
    return {
      text:
        `已从画布删掉 ${present.length} 个节点：${present.map((id) => `\`${id}\``).join(' ')}` +
        (gone ? `（另有 ${gone} 个在确认前已经不在画布上了）` : '') +
        `。${saved}`,
      summary: t('删掉了 {n} 个', { n: present.length }),
    };
  };

  return [
    tool<{ id?: string; title: string; content: string }>({
      name: 'write_note',
      label: msg('写文本'),
      description:
        '在画布上新建或更新一个文本节点，用来放剧本、角色设定、分镜表、备注。内容是简单的 Markdown，表格用 | 分隔。' +
        '更新时传 id，会整段替换。用户可能在画布上改过，改之前先用 read_board 读最新内容。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要更新的文本节点 id；不传就新建' },
          title: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['title', 'content'],
      },
      describe: (a) => a.title ?? '',
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const lines = args.content.split('\n').length;
        const wide = /^\s*\|/m.test(args.content);
        const size = { w: wide ? 760 : 440, h: Math.min(1400, Math.max(180, 64 + lines * 22)) };
        if (args.id) {
          const [item] = findItems(p, [args.id]);
          if (item.kind !== 'text') throw new Error(t('节点 {id} 不是文本节点', { id: args.id }));
          await patchBoard(deps, ctx.projectId, { upsert: [{ ...item, name: args.title.trim() || item.name, text: args.content, h: Math.max(item.h, size.h) }] });
          return { text: `已更新文本节点 \`${item.id}\``, summary: t('更新「{title}」', { title: args.title }), items: [item.id] };
        }
        const bounds = boundsOf(p.items);
        const start = ctx.view ? { x: ctx.view.x - size.w / 2, y: ctx.view.y - size.h / 2 } : bounds ? { x: bounds.x - size.w - GAP * 3, y: bounds.y } : { x: 0, y: 0 };
        const [pos] = placeRow(p.items, start, [size]);
        const note: CanvasItem = { id: nanoid(10), kind: 'text', x: Math.round(pos.x), y: Math.round(pos.y), ...size, name: args.title.trim(), text: args.content, createdAt: Date.now() };
        await patchBoard(deps, ctx.projectId, { upsert: [note] });
        return { text: `已新建文本节点 \`${note.id}\`「${note.name}」`, summary: t('「{title}」', { title: args.title }), items: [note.id] };
      },
    }),

    tool<{ clips: { id: string; start?: number; end?: number; skip_first_frame_check?: boolean; lines?: { text: string; from?: number; to?: number }[] }[]; subtitles?: boolean; level?: boolean; name?: string }>({
      name: 'assemble_video',
      label: msg('剪辑成片'),
      description:
        '按顺序把视频节点拼成一条成片（硬切），每段可以裁头尾（start/end 是这段里的秒数）。保留每段自带的声音，剪辑点做极短的淡入淡出，不会爆音。\n' +
        '每段的 lines 写这段里说的台词原文（按说话顺序，一人一句；画外音、电话里的声音也算；没有台词就不写）：有台词的段，对白音量统一到 -16 LUFS，没有台词的段跟着一起调，环境声不会被拉得和台词一样响；台词默认烧成画面下方的字幕（标点按中文字幕习惯处理，太长会拆成先后两条），subtitles=false 不烧。' +
        '每句默认显示在这段里有声音的那几秒、按字数分配；对不上时给每句写 from / to（这段里的秒数，看 inspect_clips）。\n' +
        '拼之前会抽每段视频的第 0 秒，和它的首帧图比对：差得太多就报错，指出是哪一段（确认这段本来就不是从关键帧开始的，给这一段传 skip_first_frame_check=true 跳过检查）。\n' +
        '有声音的段没写 lines（台词）会被拦下；裁剪会切掉 0.3 秒以上的明显声音也会报错，不再只是提示。\n' +
        '成片放在画布上，连回每一段。在运行服务的电脑上用 ffmpeg 处理，几十秒到几分钟。',
      parameters: {
        type: 'object',
        properties: {
          clips: {
            type: 'array',
            minItems: 1,
            maxItems: 80,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                start: { type: 'number' },
                end: { type: 'number' },
                skip_first_frame_check: { type: 'boolean', description: '这段不比对第 0 秒和首帧：确认这段本来就不是从关键帧开始时才用，默认 false' },
                lines: {
                  type: 'array',
                  maxItems: 6,
                  description: '这段里说的台词，按顺序',
                  items: {
                    type: 'object',
                    properties: {
                      text: { type: 'string', description: '台词原文，和分镜表一字不差' },
                      from: { type: 'number', description: '这句从这段的第几秒开始说' },
                      to: { type: 'number', description: '这句说到第几秒' },
                    },
                    required: ['text'],
                  },
                },
              },
              required: ['id'],
            },
          },
          subtitles: { type: 'boolean', description: '把台词烧成字幕，默认 true' },
          level: { type: 'boolean', description: '统一每段对白的音量，默认 true' },
          name: { type: 'string', description: '成片名称' },
        },
        required: ['clips'],
      },
      describe: (a) => t('{n} 段', { n: a.clips?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, args.clips.map((c) => c.id));
        const media = inputMedia(deps, items, 'video');
        const clips = media.map((m, i) => {
          const stored = deps.assets.get(m.id);
          if (!stored) throw new Error(t('节点 {id} 的视频文件不见了', { id: items[i].id }));
          const c = args.clips[i];
          const lines = (c.lines ?? []).flatMap((l) => (l?.text?.trim() ? [{ text: l.text.trim().slice(0, 200), from: l.from, to: l.to }] : []));
          return { path: deps.assets.path(stored), start: c.start, end: c.end, lines };
        });
        // Gate: each clip must start on its keyframe. Clips whose first input is not a finished image
        // (an imported video, or a previous cut) cannot be checked and are left alone.
        const wrong = (
          await Promise.all(
            clips.map(async (c, i) => {
              if (args.clips[i].skip_first_frame_check) return undefined;
              const frameId = items[i].inputs?.[0] ?? items[i].sourceId;
              if (!frameId) return undefined;
              const frame = p.items.find((it) => it.id === frameId);
              if (!frame || frame.kind !== 'image') return undefined;
              const state = stateOf(deps, frame);
              if (!state.done || state.media.kind !== 'image') return undefined;
              const stored = deps.assets.get(state.media.id);
              if (!stored) return undefined;
              const [want, got] = await Promise.all([
                frameSignature(deps.assets.path(stored)),
                videoFrame(c.path, 0, ctx.signal).then((png) => frameSignature(png)),
              ]);
              const diff = frameDistance(want, got);
              if (diff <= KEYFRAME_TOLERANCE) return undefined;
              return t('{name}：第 0 秒和首帧 `{frame}` 差 {diff}（容差 {tolerance}），这段视频不是从关键帧开始的', {
                name: items[i].name ?? items[i].id,
                frame: frameId,
                diff: diff.toFixed(2),
                tolerance: KEYFRAME_TOLERANCE.toFixed(2),
              });
            }),
          )
        ).filter((x): x is string => Boolean(x));
        if (wrong.length) {
          throw new Error(
            t('关键帧检查没通过：这几段视频的第 0 秒和它们的首帧对不上：\n{lines}\n改法：用原来的关键帧重新生成这一段（或者重新出关键帧，再生成），让视频从这张图开始；确认这段本来就不是从关键帧开始的，给这一段传 skip_first_frame_check: true 跳过检查。', {
              lines: wrong.join('\n'),
            }),
          );
        }
        // Gate: sound the edit would lose, or audible clips with no lines written.
        const infos = await Promise.all(clips.map((c) => probe(c.path, ctx.signal)));
        const spans = await Promise.all(infos.map((info, i) => (info.hasAudio ? soundSpans(clips[i].path, info.duration, -28, ctx.signal) : Promise.resolve([] as { start: number; end: number }[]))));
        const edit = editIssues(
          clips.map((c, i) => ({
            name: items[i].name ?? items[i].id,
            duration: infos[i].duration,
            start: c.start ?? 0,
            end: c.end ?? infos[i].duration,
            hasAudio: infos[i].hasAudio,
            spans: spans[i],
            lines: c.lines.length,
          })),
        );
        if (edit.length) {
          const lines = edit.map((e) =>
            e.kind === 'missing-lines'
              ? t('{name}：{from}–{to} 秒有明显的声音，但这段没有写 lines（台词）', { name: e.name, from: e.span.start.toFixed(2), to: e.span.end.toFixed(2) })
              : t('{name}：{from}–{to} 秒有明显的声音，裁到 {keepFrom}–{keepTo} 秒会切掉 {lost} 秒', {
                  name: e.name,
                  from: e.span.start.toFixed(2),
                  to: e.span.end.toFixed(2),
                  keepFrom: e.keep.from.toFixed(2),
                  keepTo: e.keep.to.toFixed(2),
                  lost: e.lost.toFixed(2),
                }),
          );
          throw new Error(
            t('剪辑前的检查没通过：\n{lines}\n改法：有声音的段把台词原文写进 lines（照分镜表一字不差，按说话顺序，一人一句）；裁剪会切掉声音的段，把 start / end 调整到声音之外（台词说完再留 0.3 秒左右），再重新剪。', {
              lines: lines.join('\n'),
            }),
          );
        }
        ctx.progress?.(`剪辑 ${clips.length} 段…`);
        const dir = await mkdtemp(join(tmpdir(), 'kynflow-cut-'));
        try {
          const out = join(dir, 'cut.mp4');
          const cut = await concatClips(clips, out, ctx.signal, { level: args.level !== false, subtitles: args.subtitles !== false });
          const info = await probe(out, ctx.signal);
          const name = args.name?.trim().slice(0, 60) || '成片';
          const asset = await deps.assets.save(await readFile(out), { filename: 'cut.mp4', mime: 'video/mp4', size: { width: info.width, height: info.height }, name });
          const fresh = await readBoard(deps, ctx.projectId);
          const b = boundsOf(items)!;
          const size = displaySize(info.width, info.height, 960);
          const [pos] = placeRow(fresh.items, { x: b.x + b.w + GAP * 4, y: b.y + (b.h - size.h) / 2 }, [size]);
          const item: CanvasItem = {
            id: nanoid(10),
            kind: 'video',
            x: Math.round(pos.x),
            y: Math.round(pos.y),
            ...size,
            asset: publicAsset(asset),
            inputs: [...new Set(items.map((i) => i.id))],
            name,
            cutList: args.clips.map((c) => ({ id: c.id, start: c.start, end: c.end, lines: c.lines })),
            createdAt: Date.now(),
          };
          await patchBoard(deps, ctx.projectId, { upsert: [item] });
          const moved = cut.gains.flatMap((g, i) => (Math.abs(g) >= 3 ? [`${items[i].name ?? items[i].id} ${g > 0 ? '+' : ''}${g} dB`] : []));
          const lined = clips.some((c) => c.lines.length);
          const sound = cut.gains.length
            ? `\n对白音量统一到 ${DIALOGUE_LUFS} LUFS${moved.length ? `（调得多的：${moved.join('、')}）` : ''}。`
            : args.level !== false && !lined
              ? '\n没有写台词（lines），对白音量没有统一，也没有字幕。'
              : '';
          const subs = cut.cues.length ? `\n字幕 ${cut.cues.length} 条：${cut.cues.map((c) => `${c.start.toFixed(1)}–${c.end.toFixed(1)} 秒「${c.text}」`).join('；')}` : '';
          return {
            text: `成片 \`${item.id}\`：${clips.length} 段，${info.duration.toFixed(1)} 秒，${info.width}×${info.height}${sound}${subs}`,
            summary: t('{duration} 秒', { duration: info.duration.toFixed(1) }),
            items: [item.id],
          };
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
    }),

    tool<{ ids: string[] }>({
      name: 'delete_items',
      destructive: true,
      label: msg('删除节点'),
      description:
        '把已经生成好的图片和视频从画布上删掉（用户说「删掉这几张」「不要的都删了」时）。' +
        (host === 'panel' ? '会先在面板上弹确认卡，用户点了才删；调用后告诉用户在等他确认，然后结束这一轮。' : '会直接删除，先问过用户再调用。') +
        '删之前会自动存一个快照，删错了用户可以在顶栏菜单的「项目快照」里恢复（画布上的撤销撤不回助手的改动）。还在排队或生成中的用 cancel_items；文本节点不能用它删。',
      parameters: {
        type: 'object',
        properties: { ids: { ...ids('要删的节点 id'), minItems: 1 } },
        required: ['ids'],
      },
      describe: (a) => t('{n} 个节点', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, [...new Set(args.ids)]);
        const done = items.filter((i) => i.kind !== 'text' && i.kind !== 'prompt' && stateOf(deps, i).done);
        const kept = items.filter((i) => !done.includes(i));
        if (!done.length) throw new Error(t('这些节点里没有已经生成好的图片或视频：还在生成的用 cancel_items，文本节点不能删'));
        const skipped = kept.length
          ? `\n没删：${kept.map((i) => `\`${i.id}\`（${i.kind === 'text' || i.kind === 'prompt' ? '文本节点' : '还没有结果，用 cancel_items'}）`).join('，')}`
          : '';
        const payload = { ids: done.map((i) => i.id) };
        if (host === 'mcp') {
          const out = await deleteItems(payload, ctx);
          return { ...out, text: out.text + skipped };
        }
        const images = done.filter((i) => i.kind === 'image').length;
        const videos = done.filter((i) => i.kind === 'video').length;
        const others = done.length - images - videos;
        return {
          text: `已在面板上请用户确认删除 ${done.length} 个节点：${payload.ids.map((id) => `\`${id}\``).join(' ')}。用户点了才会删。现在告诉用户在等他确认，然后结束这一轮。${skipped}`,
          summary: t('等待确认'),
          approval: {
            title: others
              ? t('删除 {n} 个节点', { n: done.length })
              : !videos
                ? t('删除 {n} 张图', { n: images })
                : !images
                  ? t('删除 {n} 段视频', { n: videos })
                  : t('删除 {images} 张图和 {videos} 段视频', { images, videos }),
            detail: t('删之前会自动存一个快照：删错了，在顶栏菜单的「项目快照」里恢复（画布上的撤销撤不回）。'),
            payload,
            frames: payload.ids,
            confirm: t('删除'),
          },
        };
      },
      approve: deleteItems,
    }),

    tool<{ ids?: string[]; beside?: string; side?: Side; dx?: number; dy?: number; positions?: { id: string; x: number; y: number }[] }>({
      name: 'move_items',
      label: msg('移动节点'),
      description:
        '移动画布上的节点（坐标是画布坐标，x 向右、y 向下，位置指左上角；现在的位置和大小用 read_board 看）。三种用法选一种：' +
        '① ids + beside（另一个节点的 id）+ side（right / left / below / above，默认 right）：把这些节点整体放到那个节点旁边，彼此的相对位置不变，挡路的节点会自动让开；' +
        '② ids + dx / dy：整体平移；' +
        '③ positions：把每个节点放到给定坐标，比如放回原位。' +
        '画布上的撤销撤不回助手的移动：返回里记着原位置，用户要放回去时用 positions；一次挪动一大片之前，先用 save_snapshot 存个快照。',
      parameters: {
        type: 'object',
        properties: {
          ids: ids('要移动的节点 id（用法 ① ②）'),
          beside: { type: 'string', description: '放到这个节点旁边（用法 ①）' },
          side: { type: 'string', enum: SIDES, description: '放在 beside 节点的哪一边，默认 right' },
          dx: { type: 'number', description: '向右移多少（负数向左）' },
          dy: { type: 'number', description: '向下移多少（负数向上）' },
          positions: {
            type: 'array',
            description: '每个节点的新位置（用法 ③）',
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } },
              required: ['id', 'x', 'y'],
            },
          },
        },
      },
      describe: (a) => t('{n} 个节点', { n: a.positions?.length || a.ids?.length || 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const at = new Map<string, { x: number; y: number }>();
        let moved: CanvasItem[];
        if (args.positions?.length) {
          moved = findItems(p, [...new Set(args.positions.map((m) => m.id))]);
          for (const m of args.positions) {
            if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) throw new Error(t('positions 里的 x、y 要是数字'));
            at.set(m.id, { x: m.x, y: m.y });
          }
        } else {
          if (!args.ids?.length) throw new Error(t('要传 ids（配 beside 或 dx / dy），或者传 positions'));
          moved = findItems(p, [...new Set(args.ids)]);
          const b = boundsOf(moved)!;
          let dx: number;
          let dy: number;
          if (args.beside) {
            if (args.ids.includes(args.beside)) throw new Error(t('beside 的节点不能也在要移动的节点里'));
            const [anchor] = findItems(p, [args.beside]);
            const side = SIDES.includes(args.side as Side) ? (args.side as Side) : 'right';
            const ours = new Set(moved.map((i) => i.id));
            const spot = clearOf(p.items.filter((i) => !ours.has(i.id)), besideOf(anchor, b, side), side);
            dx = spot.x - b.x;
            dy = spot.y - b.y;
          } else {
            dx = Number(args.dx ?? 0);
            dy = Number(args.dy ?? 0);
            if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) throw new Error(t('要传 beside，或者不全为 0 的 dx / dy'));
          }
          for (const i of moved) at.set(i.id, { x: i.x + dx, y: i.y + dy });
        }
        await patchBoard(deps, ctx.projectId, {
          upsert: moved.map((i) => ({ ...i, x: Math.round(at.get(i.id)!.x), y: Math.round(at.get(i.id)!.y) })),
        });
        const b = boundsOf(moved.map((i) => ({ ...i, ...at.get(i.id)! })))!;
        return {
          text: `已移动 ${moved.length} 个节点，现在整体在 (${Math.round(b.x)},${Math.round(b.y)})，占 ${Math.round(b.w)}×${Math.round(b.h)}。${formerly(moved)}`,
          summary: t('移动了 {n} 个', { n: moved.length }),
          items: moved.map((i) => i.id),
        };
      },
    }),

    tool<{ ids: string[]; layout: Arrangement; columns?: number; gap?: number }>({
      name: 'arrange_items',
      label: msg('排列节点'),
      description:
        '把这些节点重新排整齐，顺序就是 ids 的顺序（比如按镜头号排）。layout：row 排成一行（顶端对齐）；column 排成一列（左边对齐）；' +
        'grid 排成网格（columns 列，不传就接近正方形）；groups 按类型（group）分列，同一类型从上到下一列，各列按类型第一次出现的顺序从左到右，没有类型的节点单独一列。' +
        '排好的整块放在这些节点原来所在区域的左上角，挡到别的节点时往右让开。排之前会自动存快照；返回里也记着原位置，用户只想把它们放回去时用 move_items 的 positions。',
      parameters: {
        type: 'object',
        properties: {
          ids: { ...ids('要排的节点 id，按排列顺序', MAX_LISTED), minItems: 1 },
          layout: { type: 'string', enum: ARRANGEMENTS },
          columns: { type: 'integer', minimum: 1, description: 'grid 的列数' },
          gap: { type: 'number', minimum: 0, description: `节点之间的间距，默认 ${GAP}` },
        },
        required: ['ids', 'layout'],
      },
      describe: (a) => t('{n} 个节点', { n: a.ids?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const items = findItems(p, [...new Set(args.ids)]);
        const layout = ARRANGEMENTS.includes(args.layout) ? args.layout : 'grid';
        const gap = typeof args.gap === 'number' && Number.isFinite(args.gap) ? Math.min(Math.max(0, args.gap), 1000) : GAP;
        const { positions, w, h } = arrange(items, layout, { columns: args.columns, gap });
        const b = boundsOf(items)!;
        const ours = new Set(items.map((i) => i.id));
        const spot = clearOf(p.items.filter((i) => !ours.has(i.id)), { x: b.x, y: b.y, w, h }, 'right');
        const saved = await snapshotFirst(ctx.projectId, t('助手排列 {n} 个节点之前', { n: items.length }));
        await patchBoard(deps, ctx.projectId, {
          upsert: items.map((i, n) => ({ ...i, x: Math.round(spot.x + positions[n].x), y: Math.round(spot.y + positions[n].y) })),
        });
        return {
          text: `已把 ${items.length} 个节点排成${ARRANGED[layout]}，整体在 (${Math.round(spot.x)},${Math.round(spot.y)})，占 ${Math.round(w)}×${Math.round(h)}。${saved}${formerly(items)}`,
          summary: t('排好了 {n} 个', { n: items.length }),
          items: items.map((i) => i.id),
        };
      },
    }),

    tool<{ changes: { id: string; name?: string; group?: string }[] }>({
      name: 'update_items',
      label: msg('改名称和类型'),
      description:
        '修改节点的名称（name）和类型（group），只改传了的字段，传空字符串就清掉。文本节点的 name 就是标题。' +
        '重做的关键帧要和原来的 name、group 一样，视频确认卡才认得出来；批量出图按 group 分列。改了 group 不会自动挪位置，要排进那一列用 arrange_items。',
      parameters: {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_LISTED,
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, name: { type: 'string' }, group: { type: 'string', description: '图片类型，比如「关键帧」「角色」' } },
              required: ['id'],
            },
          },
        },
        required: ['changes'],
      },
      describe: (a) => t('{n} 个节点', { n: a.changes?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const next = new Map(findItems(p, args.changes.map((c) => c.id)).map((i) => [i.id, i]));
        for (const c of args.changes) {
          const item = next.get(c.id)!;
          next.set(c.id, {
            ...item,
            name: c.name === undefined ? item.name : c.name.trim().slice(0, 60) || undefined,
            group: c.group === undefined ? item.group : c.group.trim().slice(0, 30) || undefined,
          });
        }
        const lines: string[] = [];
        for (const [id, item] of next) {
          const before = p.items.find((i) => i.id === id)!;
          const diff = [
            before.name !== item.name ? `名称「${before.name ?? ''}」→「${item.name ?? ''}」` : '',
            before.group !== item.group ? `类型「${before.group ?? ''}」→「${item.group ?? ''}」` : '',
          ].filter(Boolean);
          if (diff.length) lines.push(`\`${id}\` ${diff.join('，')}`);
        }
        const changed = [...next.values()].filter((i) => lines.some((l) => l.startsWith(`\`${i.id}\``)));
        if (changed.length) await patchBoard(deps, ctx.projectId, { upsert: changed });
        return {
          text: lines.length ? `已修改：\n${lines.join('\n')}` : '都和原来一样，没有改动',
          summary: t('改了 {n} 个', { n: changed.length }),
          items: [...next.keys()],
        };
      },
    }),

    tool<{ name: string }>({
      name: 'save_snapshot',
      label: msg('存快照'),
      description:
        '把画布现在的样子存成快照，用户可以在顶栏菜单的「项目快照」里恢复，或从它分出一块新画布。用户要求时存；' +
        '自己要大改画布之前（比如批量重做一整组图、一次挪动一大片节点）也先存一个。delete_items 和 arrange_items 动手前会自动存，不用再存。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '快照名称，说清楚是哪个版本，比如「第一版关键帧」' } },
        required: ['name'],
      },
      describe: (a) => a.name ?? '',
      async run(args, ctx) {
        const snap = await deps.projects.createSnapshot(ctx.projectId, args.name);
        if (!snap) throw new Error(t('画布不存在（可能已被删除）'));
        return {
          text: `已存快照「${snap.name}」（${snap.itemCount} 个节点），用户可以在顶栏菜单的「项目快照」里恢复。`,
          summary: t('「{title}」', { title: snap.name }),
        };
      },
    }),

    tool<{ id: string; seconds?: number; name?: string; group?: string }>({
      name: 'capture_frame',
      label: msg('截取视频帧'),
      description:
        '从视频节点截一帧存成图片，放到画布上并连回这段视频。不传 seconds 就截最后一帧：拿它当下一段视频的首帧，接缝处人物的姿势和位置完全对得上（做法见 short_drama 手册 video 一节）。' +
        '传 seconds 就截那一秒的画面。要当下一个镜头的首帧时，name 写那个镜头的编号，group 写「关键帧」，它会排进关键帧那一列。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '视频节点 id' },
          seconds: { type: 'number', minimum: 0, description: '截第几秒的画面；不传就截最后一帧' },
          name: { type: 'string' },
          group: { type: 'string', description: '图片类型，比如「关键帧」' },
        },
        required: ['id'],
      },
      describe: (a) => (typeof a.seconds === 'number' ? t('第 {s} 秒', { s: a.seconds }) : t('最后一帧')),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const [video] = findItems(p, [args.id]);
        const [media] = inputMedia(deps, [video], 'video');
        const stored = deps.assets.get(media.id);
        if (!stored) throw new Error(t('节点 {id} 的视频文件不见了', { id: video.id }));
        const path = deps.assets.path(stored);
        const info = await probe(path, ctx.signal);
        // A time in the last moments may fall past the last frame: that is the last frame too.
        const at = typeof args.seconds === 'number' && Number.isFinite(args.seconds) && args.seconds < info.duration - 0.2 ? Math.max(0, args.seconds) : undefined;
        const png = at === undefined ? await lastFrame(path, ctx.signal) : await videoFrame(path, at, ctx.signal);
        if (!png.length) throw new Error(t('没有从视频里截到画面'));
        const name =
          args.name?.trim().slice(0, 60) ||
          (at === undefined
            ? video.name ? t('{name} 尾帧', { name: video.name }) : t('尾帧')
            : video.name ? t('{name} 第 {s} 秒', { name: video.name, s: at }) : t('第 {s} 秒', { s: at }));
        const asset = await deps.assets.save(png, { filename: 'frame.png', mime: 'image/png', size: { width: info.width, height: info.height }, name });
        const fresh = await readBoard(deps, ctx.projectId);
        const size = displaySize(info.width, info.height, LONG_SIDE.image);
        const group = args.group?.trim().slice(0, 30) || undefined;
        const [pos] = group
          ? placeGroups(fresh.items, [{ group, inputs: [video] }], [size], () => besideOf(video, size, 'right'))
          : [clearOf(fresh.items, besideOf(video, size, 'right'), 'right')];
        const item: CanvasItem = {
          id: nanoid(10),
          kind: 'image',
          x: Math.round(pos.x),
          y: Math.round(pos.y),
          ...size,
          asset: publicAsset(asset),
          inputs: [video.id],
          name,
          group,
          createdAt: Date.now(),
        };
        await patchBoard(deps, ctx.projectId, { upsert: [item] });
        return {
          text: `已截取 \`${video.id}\` 的${at === undefined ? '最后一帧' : `第 ${at} 秒`}，存成图片 \`${item.id}\`「${name}」（${info.width}×${info.height}）`,
          summary: name,
          items: [item.id],
        };
      },
    }),

    tool<{ id: string; x: number; y: number; w: number; name?: string }>({
      name: 'crop_image',
      vision: true,
      label: msg('取景'),
      description:
        '从一张图里裁出一块，放大回原图的尺寸，存成新图片放在原图右边并连回原图。裁出的形状和原图一样：只给左上角 x、y 和宽度 w（都是相对原图宽高的比例），高度是同样的比例。' +
        '主要用来给关键帧取景：场景图是交代整个空间的大全景，直接拿它当参考、又写「机位和图1一样」，人就会被画成大场景里的小人。中景、近景的镜头，先用 view_images 看清场景图，' +
        '把这个镜头要拍的那一块裁出来（以人站的地方为中心，裁出来的画面里人要占大半个高度），再拿裁好的图代替原来的场景图当参考；要标站位就在裁好的图上用 mark_layout。w 最小 0.3，放得越大越糊。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要裁的图片节点 id（一般是场景图）' },
          x: { type: 'number', minimum: 0, maximum: 1, description: '裁出区域左边缘的位置' },
          y: { type: 'number', minimum: 0, maximum: 1, description: '裁出区域上边缘的位置' },
          w: { type: 'number', minimum: 0.3, maximum: 1, description: '裁出区域的宽度，高度按同样的比例' },
          name: { type: 'string', description: '新图片的名称（可选），比如「S29 取景」' },
        },
        required: ['id', 'x', 'y', 'w'],
      },
      describe: (a) => `${Math.round((a.w ?? 1) * 100)}%`,
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const [source] = findItems(p, [args.id]);
        const [media] = inputMedia(deps, [source], 'image');
        const stored = deps.assets.get(media.id);
        if (!stored) throw new Error(t('节点 {id} 的图片文件不见了', { id: source.id }));
        const { png, width, height, box } = await cropFrame(deps.assets.path(stored), args);
        const name = args.name?.trim().slice(0, 60) || t('{name} 取景', { name: source.name ?? t('图片') });
        const asset = await deps.assets.save(png, { filename: 'frame.png', mime: 'image/png', size: { width, height }, name });
        const size = { w: source.w, h: source.h };
        const pos = clearOf(p.items, besideOf(source, size, 'right'), 'right');
        const item: CanvasItem = { id: nanoid(10), kind: 'image', x: Math.round(pos.x), y: Math.round(pos.y), ...size, asset: publicAsset(asset), inputs: [source.id], name, createdAt: Date.now() };
        await patchBoard(deps, ctx.projectId, { upsert: [item] });
        const zoom = Math.round((1 / box.w) * 10) / 10;
        return {
          text:
            `取景图 \`${item.id}\`「${name}」：原图从 (${box.x}, ${box.y}) 起、宽 ${box.w} 的一块，放大了 ${zoom} 倍。` +
            '出关键帧时用它代替原来的场景图当场景参考，景别和人在画面里占多大照分镜表写；放大的背景会有点糊，提示词照常写清画面清晰、景深多浅。要标站位就在这张图上用 mark_layout。',
          summary: t('放大 {n} 倍', { n: zoom }),
          items: [item.id],
        };
      },
    }),

    tool<{ id: string; boxes: { who: string; x: number; y: number; w: number; h: number }[]; name?: string }>({
      name: 'mark_layout',
      vision: true,
      label: msg('标站位'),
      description:
        `在一张场景图（一般是这个机位的空场景）上用彩色方框标出每个人的位置，生成一张「站位图」放在画布上。画图模型常常画错文字里的前后层次（门里还是门外、栏杆这一侧还是外侧），标在图上它照得准得多。` +
        `框按顺序是${MARK_COLORS.map((c) => c.name).join('、')}色。x、y、w、h 是相对图片宽高的比例（0–1，x、y 是框的左上角）：先用 view_images 看清底图，框住人在画面里要占的整块区域。` +
        '底图的取景就是成片的取景：中景、近景的镜头，先用 crop_image 把场景图裁到这个镜头的取景，再在裁好的图上标，框从头顶上方一点一直伸到画面底边（腰或胸以下被画面切掉），人占画面的大半高度；在大全景上直接标，人只会是小小的一个。' +
        '全身入画的全景，框的底边画在他脚踩的那片地面上；按透视，离镜头远的人框小、底边高，近的框大、底边低。' +
        '出图时把底图和站位图都放进 reference_ids，底图在前，站位图紧跟其后，提示词怎么写见 qwen_image 手册的 layout 一节。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '场景图节点 id' },
          boxes: {
            type: 'array',
            minItems: 1,
            maxItems: MARK_COLORS.length,
            items: {
              type: 'object',
              properties: {
                who: { type: 'string', description: '框里是谁（或什么），比如「陆星辰」' },
                x: { type: 'number', minimum: 0, maximum: 1 },
                y: { type: 'number', minimum: 0, maximum: 1 },
                w: { type: 'number', minimum: 0, maximum: 1 },
                h: { type: 'number', minimum: 0, maximum: 1 },
              },
              required: ['who', 'x', 'y', 'w', 'h'],
            },
          },
          name: { type: 'string', description: '站位图的名称（可选），比如「S30 站位」' },
        },
        required: ['id', 'boxes'],
      },
      describe: (a) => t('{n} 个框', { n: a.boxes?.length ?? 0 }),
      async run(args, ctx) {
        const p = await readBoard(deps, ctx.projectId);
        const [plate] = findItems(p, [args.id]);
        const [media] = inputMedia(deps, [plate], 'image');
        const stored = deps.assets.get(media.id);
        if (!stored) throw new Error(t('节点 {id} 的图片文件不见了', { id: plate.id }));
        const boxes = args.boxes.slice(0, MARK_COLORS.length);
        const { png, width, height } = await markBoxes(deps.assets.path(stored), boxes);
        const name = args.name?.trim().slice(0, 60) || t('{name} 站位', { name: plate.name ?? t('场景') });
        const asset = await deps.assets.save(png, { filename: 'layout.png', mime: 'image/png', size: { width, height }, name });
        const size = { w: plate.w, h: plate.h };
        const pos = clearOf(p.items, besideOf(plate, size, 'right'), 'right');
        const item: CanvasItem = { id: nanoid(10), kind: 'image', x: Math.round(pos.x), y: Math.round(pos.y), ...size, asset: publicAsset(asset), inputs: [plate.id], name, createdAt: Date.now() };
        await patchBoard(deps, ctx.projectId, { upsert: [item] });
        const legend = boxes.map((b, i) => `${MARK_COLORS[i].name}框 = ${b.who}`).join('，');
        return {
          text:
            `站位图 \`${item.id}\`「${name}」：${legend}。出图时 reference_ids 先放底图 \`${plate.id}\`、再放这张站位图，然后是人物图；` +
            '提示词写「图1是这台机位的实景，成片的场景、机位、景别和光线与图1完全一样。图2是同一张照片，上面的方框标出了每个人在画面里占的位置和大小：红框里是……」；全景再加一句「框的底边是脚踩的地方」。',
          summary: legend,
          items: [item.id],
        };
      },
    }),
  ];
}
