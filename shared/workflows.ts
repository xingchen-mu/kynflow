import type { WorkflowInput, WorkflowLike } from './types.ts';

export interface ParsedAspect {
  label: string;
  value: number;
}

/** Parses an exact "W:H" aspect string (e.g. "16:9", "2.39:1"). */
export function parseStrictAspect(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(raw.trim());
  if (!m) return null;
  const r = Number(m[1]) / Number(m[2]);
  return r > 0 && Number.isFinite(r) ? r : null;
}

/** Extracts a "W:H" ratio token from a node option string such as "16:9 (Widescreen)". */
export function extractAspectRatio(raw: string): ParsedAspect | null {
  const m = /(?<![\d.:])(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)(?![\d.:])/.exec(raw.trim());
  if (!m) return null;
  const value = Number(m[1]) / Number(m[2]);
  return value > 0 && Number.isFinite(value) ? { label: `${m[1]}:${m[2]}`, value } : null;
}

function hasWidthHeight(wf: Pick<WorkflowLike, 'inputs'>): boolean {
  return wf.inputs.some((i) => i.type === 'width') && wf.inputs.some((i) => i.type === 'height');
}

/** Whether a workflow accepts an aspect ratio (via width+height or an aspect input). */
export function workflowControlsAspect(wf: Pick<WorkflowLike, 'inputs'>): boolean {
  return hasWidthHeight(wf) || wf.inputs.some((i) => i.type === 'aspect');
}

/** Deduplicated normalized "W:H" labels from an aspect input's options, preserving order. */
export function aspectOptionsFromInput(input?: WorkflowInput): string[] {
  if (!input?.options?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const opt of input.options) {
    const parsed = extractAspectRatio(opt);
    if (!parsed || seen.has(parsed.label)) continue;
    seen.add(parsed.label);
    out.push(parsed.label);
  }
  return out;
}

/** Picks the option from `options` whose ratio is closest (in log ratio) to `wanted`. */
export function matchAspectOption(options: string[], wanted: number): string | undefined {
  if (!Number.isFinite(wanted) || wanted <= 0) return undefined;
  let best: string | undefined;
  let bestDiff = Infinity;
  for (const opt of options) {
    const parsed = extractAspectRatio(opt);
    if (!parsed) continue;
    const diff = Math.abs(Math.log(parsed.value / wanted));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = opt;
    }
  }
  return best;
}

/** Aspect ratio choices shown in the UI for a workflow. */
export function workflowAspectChoices(wf: Pick<WorkflowLike, 'inputs'>, fallback: string[]): string[] {
  if (hasWidthHeight(wf)) return fallback;
  const choices = aspectOptionsFromInput(wf.inputs.find((i) => i.type === 'aspect'));
  return choices.length ? choices : fallback;
}

/** Resolves a requested aspect ratio against what the workflow actually supports. */
export function resolveWorkflowAspect(wf: Pick<WorkflowLike, 'inputs'>, aspect?: string): string {
  if (!workflowControlsAspect(wf)) return 'auto';
  const trimmed = aspect?.trim() ?? '';
  if (!trimmed || trimmed === 'auto') return 'auto';
  if (hasWidthHeight(wf)) return trimmed;
  const choices = aspectOptionsFromInput(wf.inputs.find((i) => i.type === 'aspect'));
  if (choices.length && !choices.includes(trimmed)) {
    const wanted = extractAspectRatio(trimmed)?.value;
    if (wanted) return matchAspectOption(choices, wanted) ?? trimmed;
  }
  return trimmed;
}

/** Default aspect ratio of a workflow from its width/height or aspect input default. */
export function workflowDefaultAspectRatio(wf: Pick<WorkflowLike, 'inputs'>): number | null {
  const w = wf.inputs.find((i) => i.type === 'width');
  const h = wf.inputs.find((i) => i.type === 'height');
  const bySize = Number(w?.default) / Number(h?.default);
  if (Number.isFinite(bySize) && bySize > 0) return bySize;
  const def = wf.inputs.find((i) => i.type === 'aspect')?.default;
  return typeof def === 'string' ? (extractAspectRatio(def)?.value ?? null) : null;
}
