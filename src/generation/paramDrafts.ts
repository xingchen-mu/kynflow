export type ParamValues = Record<string, string | number | boolean>;
export type ParamDrafts = Record<string, string>;

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

/** Resolves the text shown in a numeric workflow parameter input, preferring any active draft. */
export function numberParamDisplayValue(
  id: string,
  values: ParamValues,
  defaultValue: string | number | boolean | undefined,
  drafts: ParamDrafts,
): string {
  if (hasOwn(drafts, id)) return drafts[id];
  const stored = values[id];
  const effective = stored === undefined || stored === '' ? defaultValue : stored;
  if (effective === undefined || effective === '') return '';
  const n = Number(effective);
  return Number.isFinite(n) ? String(n) : '';
}

/**
 * Updates local edit draft for a numeric input and updates persisted values without ever
 * writing empty strings into persisted state.
 */
export function applyNumberParamChange(
  id: string,
  raw: string,
  values: ParamValues,
  drafts: ParamDrafts,
): { values: ParamValues; drafts: ParamDrafts; valuesChanged: boolean } {
  const nextDrafts: ParamDrafts = { ...drafts, [id]: raw };
  if (raw === '') {
    if (!hasOwn(values, id)) return { values, drafts: nextDrafts, valuesChanged: false };
    const nextValues = { ...values };
    delete nextValues[id];
    return { values: nextValues, drafts: nextDrafts, valuesChanged: true };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return { values, drafts: nextDrafts, valuesChanged: false };
  if (values[id] === n) return { values, drafts: nextDrafts, valuesChanged: false };
  return { values: { ...values, [id]: n }, drafts: nextDrafts, valuesChanged: true };
}

/** Drops any transient local edit draft for one numeric parameter. */
export function clearNumberParamDraft(id: string, drafts: ParamDrafts): ParamDrafts {
  if (!hasOwn(drafts, id)) return drafts;
  const next = { ...drafts };
  delete next[id];
  return next;
}
