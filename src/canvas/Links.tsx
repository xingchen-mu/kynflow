import { memo, useMemo } from 'react';
import type { CanvasItem } from '../../shared/types';
import { IMAGE_LONG_SIDE, VIDEO_LONG_SIDE, inputIds } from './items';
import { type Rect, displaySize, intersects, visibleRect } from '../../shared/geometry';
import { resolveWorkflowAspect } from '../../shared/workflows';
import { aspectValue } from '../generation/models';
import { activeWorkflow } from '../workflows/actions';
import { useStore } from '../store';
import { t } from '../i18n';
import { CARD_SIZE } from '../../shared/media';

interface Pt {
  x: number;
  y: number;
}

/** Bezier from the side of `a` that faces `b` to the side of `b` that faces `a`. */
export function linkPath(a: Rect, b: Rect) {
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2;
  const bcy = b.y + b.h / 2;
  const right = bcx >= acx;
  const down = bcy >= acy;
  const gapX = right ? b.x - (a.x + a.w) : a.x - (b.x + b.w);
  const gapY = down ? b.y - (a.y + a.h) : a.y - (b.y + b.h);
  let p0: Pt;
  let p3: Pt;
  let c1: Pt;
  let c2: Pt;
  if (gapX >= gapY) {
    p0 = { x: right ? a.x + a.w : a.x, y: acy };
    p3 = { x: right ? b.x : b.x + b.w, y: bcy };
    const k = Math.max(40, Math.abs(p3.x - p0.x) * 0.5) * (right ? 1 : -1);
    c1 = { x: p0.x + k, y: p0.y };
    c2 = { x: p3.x - k, y: p3.y };
  } else {
    p0 = { x: acx, y: down ? a.y + a.h : a.y };
    p3 = { x: bcx, y: down ? b.y : b.y + b.h };
    const k = Math.max(40, Math.abs(p3.y - p0.y) * 0.5) * (down ? 1 : -1);
    c1 = { x: p0.x, y: p0.y + k };
    c2 = { x: p3.x, y: p3.y - k };
  }
  return {
    d: `M${p0.x},${p0.y} C${c1.x},${c1.y} ${c2.x},${c2.y} ${p3.x},${p3.y}`,
    p0,
    p3,
    mid: { x: (p0.x + 3 * c1.x + 3 * c2.x + p3.x) / 8, y: (p0.y + 3 * c1.y + 3 * c2.y + p3.y) / 8 },
  };
}

/** What an input was used for, shown on its link. */
function linkLabel(out: CanvasItem, input: CanvasItem, index: number, total: number): string {
  if (input.kind === 'prompt') return t('提示词');
  const r = out.request;
  if (!r) return input.kind === 'video' ? t('截帧') : '';
  switch (r.op) {
    case 'image.generate':
      return total > 1 ? t('图{n}', { n: index + 1 }) : t('参考');
    case 'video.generate':
      if (r.model === 'minimax-ref') return t('参考{n}', { n: index + 1 });
      return index === 0 ? t('首帧') : t('尾帧');
    case 'image.inpaint':
      return t('局部重绘');
    case 'image.erase':
      return t('消除');
    case 'image.outpaint':
      return t('扩图');
    case 'image.removeBg':
      return t('抠图');
    case 'image.upscale':
      return t('超清 {scale}×', { scale: r.scale });
    case 'custom': {
      const { workflows, presets } = useStore.getState();
      const wf = workflows.find((w) => w.id === r.workflow) ?? presets.find((p) => p.id === r.workflow);
      const slots = wf?.inputs.filter((i) => i.type === 'image' || i.type === 'video') ?? [];
      return t(slots[index]?.label ?? wf?.name ?? '工作流');
    }
  }
}

/** Size of the result the generator would produce from `source`, for the dashed output slot. */
function slotSize(source: CanvasItem) {
  const { composer } = useStore.getState();
  if (composer.mode !== 'image' && composer.mode !== 'video') {
    const card = CARD_SIZE[composer.mode];
    return { w: card.width, h: card.height };
  }
  const srcRatio =
    source.asset && source.asset.width > 0 && source.asset.height > 0
      ? source.asset.width / source.asset.height
      : source.w > 0 && source.h > 0
        ? source.w / source.h
        : 1;
  const wf = activeWorkflow();
  if (composer.mode === 'image') {
    const aspect = wf ? resolveWorkflowAspect(wf, composer.imageAspect) : composer.imageAspect;
    const ratio = aspectValue(aspect) ?? srcRatio;
    return displaySize(ratio, 1, IMAGE_LONG_SIDE);
  }
  const aspect = wf ? resolveWorkflowAspect(wf, composer.videoAspect) : composer.videoAspect;
  const ratio = aspectValue(aspect) ?? srcRatio;
  return displaySize(ratio, 1, VIDEO_LONG_SIDE);
}

export function slotRect(source: CanvasItem, at: Pt): Rect {
  const s = slotSize(source);
  return { x: at.x, y: at.y - s.h / 2, ...s };
}

interface LinkView {
  key: string;
  d: string;
  p0: Pt;
  p3: Pt;
  mid: Pt;
  label: string;
  state: 'idle' | 'active' | 'pending' | 'failed' | 'draft';
}

/**
 * Lines between inputs and the results made from them, in board space (inside the transformed world).
 * Rendered twice: quiet links under the items, and the ones that matter right now (selected,
 * generating, being dragged) over them so they never hide behind an unrelated image.
 */
export const Links = memo(function Links({
  draft,
  layer,
  hovered,
}: {
  draft: { from: string; x: number; y: number } | null;
  layer: 'below' | 'above';
  hovered: string | null;
}) {
  const items = useStore((s) => s.items);
  const selection = useStore((s) => s.selection);
  const zoom = useStore((s) => s.viewport.zoom);
  const viewport = useStore((s) => s.viewport);
  const screen = useStore((s) => s.screen);
  const showLinks = useStore((s) => s.showLinks);
  const pendingOutput = useStore((s) => s.pendingOutput);
  useStore((s) => (s.pendingOutput ? s.composer : null)); // slot size follows the composer settings

  const byId = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const selected = useMemo(() => new Set(selection), [selection]);
  const view = visibleRect(viewport, screen.w, screen.h, 0.35);
  const shown: LinkView[] = [];

  if (showLinks) {
    for (const out of items) {
      const ids = [...inputIds(out)];
      // A prompt node attached by hand (not part of the request) still draws its line.
      if (out.promptId && !ids.includes(out.promptId)) ids.push(out.promptId);
      const outVisible = intersects(out, view) || selected.has(out.id) || hovered === out.id;
      if (!outVisible && !ids.some((id) => selected.has(id) || hovered === id)) continue;
      ids.forEach((id, index) => {
        const input = byId.get(id);
        if (!input || input.id === out.id) return;
        if (!intersects(input, view) && !selected.has(input.id) && !selected.has(out.id) && hovered !== input.id && hovered !== out.id) return;
        const focused = selected.has(out.id) || selected.has(id) || hovered === out.id || hovered === id;
        const state = out.error ? 'failed' : !out.asset ? 'pending' : focused ? 'active' : 'idle';
        const inLayer = layer === 'below' ? state === 'idle' || state === 'failed' : state !== 'idle' && state !== 'failed';
        if (!inLayer) return;
        const p = linkPath(input, out);
        shown.push({ key: `${id}>${out.id}>${index}`, ...p, label: linkLabel(out, input, index, ids.length), state });
      });
    }
  }

  if (layer === 'above') {
    const slotSource = pendingOutput?.from ? byId.get(pendingOutput.from) : undefined;
    if (pendingOutput && slotSource) {
      const slot = slotRect(slotSource, pendingOutput.at);
      shown.push({ key: 'slot', ...linkPath(slotSource, slot), label: '', state: 'draft' });
    }
    const draftSource = draft && byId.get(draft.from);
    if (draft && draftSource) {
      shown.push({ key: 'draft', ...linkPath(draftSource, { x: draft.x, y: draft.y, w: 0, h: 0 }), label: '', state: 'draft' });
    }
  }

  if (!shown.length) return null;
  const sw = 1.6 / zoom;
  const r = 3.6 / zoom;
  const dash = `${6 / zoom} ${5 / zoom}`;
  return (
    <>
      <svg className="links" style={{ ['--dash-period' as string]: `${11 / zoom}px` }}>
        {shown.map((v) => (
          <g key={v.key} className={`link ${v.state}`}>
            <path d={v.d} strokeWidth={sw} strokeDasharray={v.state === 'pending' || v.state === 'draft' ? dash : undefined} />
            <circle cx={v.p0.x} cy={v.p0.y} r={r} strokeWidth={sw} />
            {v.key !== 'draft' && <circle cx={v.p3.x} cy={v.p3.y} r={r} strokeWidth={sw} />}
          </g>
        ))}
      </svg>
      {shown
        .filter((v) => v.label && (v.state === 'active' || v.state === 'pending'))
        .map((v) => (
          <div
            key={`label-${v.key}`}
            className={`link-label ${v.state}`}
            style={{ transform: `translate(${v.mid.x}px, ${v.mid.y}px) translate(-50%, -50%) scale(${1 / zoom})` }}
          >
            {v.label}
          </div>
        ))}
    </>
  );
});
