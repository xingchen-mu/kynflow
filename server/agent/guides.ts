import { readFileSync } from 'node:fs';
import { msg } from '../../shared/i18n.ts';

/**
 * Long how-tos the agent reads with read_skill / read_guide when a task calls for one, so ordinary
 * requests do not carry them. Model-facing Markdown lives in `./guides/*.md` in Chinese; titles are
 * shown in the panel through t().
 *
 * Sources, to check against when the models change:
 * - qwen_image: the system prompts of Qwen-Image 2.1's official prompt rewriters,
 *   huggingface.co/Qwen/Qwen-Image-2.1-PE-T2I and Qwen-Image-2.1-PE-I2I (system_prompt.txt), condensed.
 * - short_drama story / shots: MiniMax's official 3d-animation-short-generator skill (story outline gates,
 *   shot-table-spec.md: continuity handoff, spatial anchors, hook types, per-second directives), adapted to
 *   live action; github.com/MiniMax-AI/MiniMax-H3/tree/main/skills.
 * - short_drama video: MiniMax's h3-prompt-writing guide (base-en.txt), plus what failed on our own runs.
 * - short_drama continuity (state chains, prop chains, cuts between separately generated shots, the
 *   stability precheck): Toonflow's Seedance director rules, github.com/HBAI-Ltd/Toonflow-app,
 *   packages/skills/workflow/SKILL.md A5, A7.3, A8 and A11.4, MIT License, Copyright (c) 2026 HBAI-Ltd;
 *   condensed and adapted to keyframes and H3.
 * - drama_craft: condensed and adapted from Toonflow's knowledge base (github.com/HBAI-Ltd/Toonflow-app,
 *   packages/skills: v118workflow/references/knowledge narrativeGenres, scriptCraft, visualStyles;
 *   workflow/references/methods screenAdaptation, storyDevelopment, colorAndLight; workflow/SKILL.md A0 and
 *   A11.3), MIT License, Copyright (c) 2026 HBAI-Ltd; see THIRD_PARTY_NOTICES.md. Rewritten for how Kynflow
 *   makes a film: every shot generated on its own (Qwen-Image keyframes, MiniMax H3 clips), no music in shots.
 */
export interface GuideSection {
  id: string;
  title: string;
  text: string;
}

export interface Guide {
  id: string;
  title: string;
  /** When to read it (for the tool description). */
  when: string;
  sections: GuideSection[];
}

const SECTION_HEADER = /^<!-- section: ([a-z0-9_-]+) -->\r?\n/gm;

function loadGuideSections(file: string, specs: readonly { id: string; title: string }[]): GuideSection[] {
  const raw = readFileSync(new URL(`./guides/${file}`, import.meta.url), 'utf8');
  const headers: { id: string; start: number; bodyStart: number }[] = [];
  for (const match of raw.matchAll(SECTION_HEADER)) {
    headers.push({ id: match[1], start: match.index, bodyStart: match.index + match[0].length });
  }
  const byId = new Map<string, string>();
  headers.forEach((h, i) => {
    if (byId.has(h.id)) throw new Error(`Duplicate guide section "${h.id}" in ${file}`);
    const end = i + 1 < headers.length ? headers[i + 1].start : raw.length;
    const slice = raw.slice(h.bodyStart, end);
    const text = i + 1 < headers.length ? slice.replace(/\r?\n\r?\n$/, '') : slice.replace(/\r?\n$/, '');
    byId.set(h.id, text);
  });
  const expected = new Set(specs.map((s) => s.id));
  for (const id of byId.keys()) {
    if (!expected.has(id)) throw new Error(`Unexpected guide section "${id}" in ${file}`);
  }
  return specs.map((spec) => {
    const text = byId.get(spec.id);
    if (text === undefined) throw new Error(`Missing guide section "${spec.id}" in ${file}`);
    return { id: spec.id, title: spec.title, text };
  });
}

export const GUIDES: Guide[] = [
  {
    id: 'short_drama',
    title: msg('短剧手册'),
    when: '做短剧、剧情短片、带故事的广告，或任何要把多个镜头剪成一条的片子',
    sections: loadGuideSections('short-drama.md', [
      { id: 'overview', title: msg('总览') },
      { id: 'story', title: msg('故事') },
      { id: 'shots', title: msg('分镜表') },
      { id: 'design', title: msg('设定图') },
      { id: 'keyframes', title: msg('关键帧') },
      { id: 'video', title: msg('视频') },
      { id: 'edit', title: msg('剪辑') },
    ]),
  },
  {
    id: 'viral_replication',
    title: msg('爆款复刻手册'),
    when: '复刻一条对标内容（爆款视频、截图或文案），要拆解原片结构并重做成自己的版本',
    sections: loadGuideSections('viral-replication.md', [
      { id: 'overview', title: msg('总览') },
      { id: 'analyze', title: msg('看懂原片') },
      { id: 'locks', title: msg('一致性锁') },
      { id: 'breakdown', title: msg('逐秒拆解') },
      { id: 'references', title: msg('参考图') },
      { id: 'prompt', title: msg('六段式参考提示词') },
      { id: 'performance', title: msg('表演') },
      { id: 'generate', title: msg('分段和生成') },
      { id: 'review', title: msg('验收和修复') },
    ]),
  },
  {
    id: 'qwen_image',
    title: msg('Qwen-Image 提示词手册'),
    when: '用 qwen（Qwen-Image）出图之前，一段对话里读一次就够',
    sections: loadGuideSections('qwen-image.md', [
      { id: 'overview', title: msg('总览') },
      { id: 't2i', title: msg('文生图') },
      { id: 'i2i', title: msg('带参考图') },
      { id: 'layout', title: msg('站位和视线') },
    ]),
  },
  {
    id: 'drama_craft',
    title: msg('编剧与类型手册'),
    when: '写故事和剧本时按题材读 genres；写剧本、设计反转和台词时读 script；改编用户给的小说、梗概或剧本时读 adaptation；定画风时读 styles。按需读一节，不用读全文',
    sections: loadGuideSections('drama-craft.md', [
      { id: 'overview', title: msg('总览') },
      { id: 'genres', title: msg('题材') },
      { id: 'script', title: msg('编剧') },
      { id: 'adaptation', title: msg('改编') },
      { id: 'styles', title: msg('画风') },
    ]),
  },
];
