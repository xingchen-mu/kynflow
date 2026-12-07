import type { WorkflowInput } from './types.ts';

export function workflowControlsAspect(inputs: readonly WorkflowInput[]): boolean {
  return inputs.some((i) => i.type === 'aspect') ||
    (inputs.some((i) => i.type === 'width') && inputs.some((i) => i.type === 'height'));
}

/** ComfyUI combo values may include a label, e.g. "16:9 (Widescreen)". */
export function aspectFromOption(option: string): string | undefined {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)(?=\s|\(|$)/.exec(option.trim());
  return match && Number(match[1]) > 0 && Number(match[2]) > 0 ? match[0] : undefined;
}

export function workflowAspectChoices(inputs: readonly WorkflowInput[]): string[] {
  const choices = inputs
    .filter((i) => i.type === 'aspect')
    .flatMap((i) => (i.options ?? []).flatMap((option) => aspectFromOption(option) ?? []));
  return [...new Set(choices)];
}

/** Discard a composer choice carried over from an incompatible workflow. */
export function workflowRequestAspect(inputs: readonly WorkflowInput[], aspect = 'auto'): string {
  if (!workflowControlsAspect(inputs)) return 'auto';
  const choices = workflowAspectChoices(inputs);
  return choices.length && !choices.includes(aspect) ? 'auto' : aspect;
}
