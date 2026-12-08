import { constants } from 'node:fs';
import fs, { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSkillInfo } from '../../shared/types.ts';
import { createHash } from 'node:crypto';
import { ToolExecutionError } from './tool-errors.ts';
import { t } from '../i18n.ts';
import { GUIDES, type Guide } from './guides.ts';
import { cosine, type Embedder } from './embeddings.ts';
import { bm25Rank, tokenize } from './retrieval.ts';

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 48_000;
const BUILTIN = fileURLToPath(new URL('./skills/', import.meta.url));
interface Skill extends AgentSkillInfo { directory: string; instructions: string }

const SKILL_GUIDE: Record<string, string> = {
  'short-drama': 'short_drama',
  'viral-replication': 'viral_replication',
  'prompt-engineering': 'qwen_image',
};

export function findGuide(id: string): Guide | undefined {
  return GUIDES.find((g) => g.id === id);
}

function readGuideText(guide: Guide, section?: string): { text: string; summary: string } {
  const sections = section ? guide.sections.filter((s) => s.id === section) : guide.sections;
  if (!sections.length) {
    throw new Error(`${guide.id} 手册里没有 ${section} 这一节，现有：${guide.sections.map((s) => s.id).join('、')}`);
  }
  return {
    text: sections.map((s) => s.text).join('\n\n'),
    summary: sections.length === 1 ? t('{guide} · {section}', { guide: t(guide.title), section: t(sections[0].title) }) : t(guide.title),
  };
}

/** Small, explicit metadata format; no executable code and no YAML dependency. */
function parseSkill(text: string): { name: string; description: string; tools: string[]; triggers?: string[]; instructions: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error('SKILL.md 需要 frontmatter');
  const metadata = new Map(match[1].split(/\r?\n/).map((line) => {
    const at = line.indexOf(':');
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));
  const name = metadata.get('name') ?? '';
  const description = metadata.get('description') ?? '';
  if (!name || name.length > 100 || !description || description.length > 500 || !match[2].trim()) throw new Error('技能需要 name、description 和正文');
  const triggers = (metadata.get('triggers') ?? '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
  return {
    name,
    description,
    tools: (metadata.get('tools') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ...(triggers.length ? { triggers } : {}),
    instructions: match[2].trim(),
  };
}

/** Resolve symlinks as well as '..': user references may never leave their skill directory. */
async function confinedPath(root: string, path: string): Promise<string> {
  if (isAbsolute(path) || path.includes('\0')) throw new Error('技能资源路径无效');
  const base = await realpath(root);
  const target = await realpath(resolve(base, path));
  const rel = relative(base, target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('技能资源必须在技能目录内');
  return target;
}

/** Inspect and read the same open file, even if its pathname is replaced during the read. */
async function readSkillFile(root: string, resource: string): Promise<string> {
  const path = await confinedPath(root, resource);
  const handle = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    // Refuse a parent directory redirected between resolution and opening, before reading any content.
    if (await realpath(path) !== path) throw new Error('技能资源路径已改变，请重试');
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('技能资源必须是文件');
    if (info.size > MAX_SKILL_BYTES) throw new Error('技能资源过大，请拆成较小的文件');
    // A file can grow after fstat: read at most the limit plus one byte, never an unbounded readFile.
    const buffer = Buffer.alloc(MAX_SKILL_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_SKILL_BYTES) throw new Error('技能资源过大，请拆成较小的文件');
    return buffer.toString('utf8', 0, length);
  } finally {
    await handle.close();
  }
}

export class SkillEngine {
  private cache?: { signature: string; skills: Skill[] };
  private vectorCache?: { model: string; signature: string; vectors: Map<string, number[]> };
  constructor(private userRoot: string, private builtinRoot = BUILTIN, private embedder?: Embedder) {}

  setEmbedder(embedder?: Embedder) {
    this.embedder = embedder;
    this.vectorCache = undefined;
  }

  private async discover(): Promise<Skill[]> {
    const candidates: { source: 'builtin' | 'user'; name: string; directory: string; stamp: string }[] = [];
    for (const [root, source] of [[this.builtinRoot, 'builtin'], [this.userRoot, 'user']] as const) {
      const entries = await readdir(root, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [];
        throw err;
      });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 100)) {
        if (!entry.isDirectory() || !ID.test(entry.name)) continue;
        const directory = join(root, entry.name);
        const skillPath = join(directory, 'SKILL.md');
        const lst = await lstat(skillPath).catch(() => undefined);
        const tgt = lst?.isSymbolicLink() ? await stat(skillPath).catch(() => undefined) : lst;
        const stamp = lst
          ? `${source}:${entry.name}:${lst.ino}:${lst.mtimeMs}:${lst.ctimeMs}:${tgt ? `${tgt.ino}:${tgt.size}:${tgt.mtimeMs}:${tgt.ctimeMs}` : 'dangling'}`
          : `${source}:${entry.name}:missing`;
        candidates.push({ source, name: entry.name, directory, stamp });
      }
    }
    const signature = candidates.map((c) => c.stamp).join('|');
    if (this.cache?.signature === signature) return this.cache.skills;
    const skills = new Map<string, Skill>();
    for (const { source, name, directory } of candidates) {
      // Built-ins cannot be silently replaced by a user directory with the same id.
      if (skills.has(name)) continue;
      try {
        const parsed = parseSkill(await readSkillFile(directory, 'SKILL.md'));
        skills.set(name, { id: name, source, directory, version: createHash('sha256').update(JSON.stringify(parsed)).digest('hex').slice(0, 16), ...parsed });
      } catch (err) { console.warn(`agent: skipped invalid skill ${name}:`, (err as Error).message); }
    }
    const result = [...skills.values()];
    this.cache = { signature, skills: result };
    if (this.vectorCache && this.vectorCache.signature !== signature) this.vectorCache = undefined;
    return result;
  }

  async list(): Promise<AgentSkillInfo[]> {
    return (await this.discover()).map(({ directory: _directory, instructions: _instructions, ...info }) => info);
  }

  async readDetailed(id: string, resource?: string, section?: string): Promise<{ text: string; summary: string; skillId?: string }> {
    const directGuide = findGuide(id);
    if (directGuide) {
      if (resource) throw new Error('手册请用 section 按节读取，不支持 resource');
      return { ...readGuideText(directGuide, section), skillId: undefined };
    }
    if (!ID.test(id)) throw new Error('技能或手册 id 无效');
    const skill = (await this.discover()).find((s) => s.id === id);
    if (!skill) throw new Error('技能或手册不存在，可不传 id 调用 read_skill 查看目录');
    if (section !== undefined) {
      if (resource && resource !== 'SKILL.md') throw new Error('读取手册分节时请省略 resource');
      const companionId = SKILL_GUIDE[skill.id];
      const companion = companionId ? findGuide(companionId) : undefined;
      if (!companion) throw new Error(`技能 ${skill.id} 没有分节手册，请省略 section 或用 resource 读取 references/`);
      return { ...readGuideText(companion, section), skillId: skill.id };
    }
    if (!resource || resource === 'SKILL.md') return { text: skill.instructions, summary: t('读取专业技能'), skillId: skill.id };
    if (!/^(references|schemas)\//.test(resource) || !/\.(md|json|txt)$/.test(resource)) throw new Error('只支持技能 references/ 或 schemas/ 下的文本资源');
    return { text: await readSkillFile(skill.directory, resource), summary: t('读取专业技能'), skillId: skill.id };
  }

  async read(id: string, resource?: string, section?: string): Promise<string> {
    return (await this.readDetailed(id, resource, section)).text;
  }

  private async skillVectors(skills: AgentSkillInfo[]): Promise<Map<string, number[]> | undefined> {
    const embedder = this.embedder;
    const signature = this.cache?.signature ?? '';
    if (!embedder || !skills.length) return undefined;
    if (this.vectorCache?.model === embedder.model && this.vectorCache.signature === signature) {
      return this.vectorCache.vectors;
    }
    const texts = skills.map((s) => `${s.name}：${s.description}${s.triggers?.length ? `（${s.triggers.join('、')}）` : ''}`);
    const vectors = await embedder.embed(texts);
    const map = new Map<string, number[]>();
    skills.forEach((s, i) => {
      if (vectors[i]) map.set(s.id, vectors[i]);
    });
    this.vectorCache = { model: embedder.model, signature, vectors: map };
    return map;
  }

  /** Lexical BM25 + trigger retrieval with optional embedding similarity boost; recommends knowledge, never permissions. */
  async match(query: string, availableTools: string[], limit = 3): Promise<AgentSkillInfo[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const all = await this.list();
    const candidates = all.filter((skill) => skill.tools.every((tool) => availableTools.includes(tool)));
    if (!candidates.length) return [];

    const queryTokens = tokenize(trimmed);
    const docs = candidates.map((skill) => ({
      id: skill.id,
      fields: [
        { tokens: tokenize(`${skill.id} ${skill.name}`), weight: 2.5 },
        { tokens: tokenize((skill.triggers ?? []).join(' ')), weight: 2.5 },
        { tokens: tokenize(skill.description), weight: 1.0 },
      ],
    }));
    const lexical = bm25Rank(queryTokens, docs);

    let queryVector: number[] | undefined;
    let docVectors: Map<string, number[]> | undefined;
    if (this.embedder) {
      try {
        [docVectors, [queryVector]] = await Promise.all([
          this.skillVectors(all),
          this.embedder.embed([trimmed.slice(0, 1000)]),
        ]);
      } catch (err) {
        console.warn('agent: skill embedding retrieval failed, falling back to lexical:', (err as Error).message);
      }
    }

    const lowerQuery = trimmed.normalize('NFKC').toLowerCase();
    return candidates
      .map((skill) => {
        const bm = lexical.get(skill.id) ?? { score: 0, matchedTerms: 0 };
        const triggerHits = (skill.triggers ?? []).filter((trigger) => lowerQuery.includes(trigger.normalize('NFKC').toLowerCase())).length;
        const titleHit = lowerQuery.includes(skill.id.toLowerCase()) || lowerQuery.includes(skill.name.normalize('NFKC').toLowerCase());
        const docVec = docVectors?.get(skill.id);
        const sim = queryVector && docVec ? cosine(queryVector, docVec) : 0;
        const qualified = triggerHits >= 1 || titleHit || (bm.score > 0 && bm.matchedTerms >= 2) || sim >= 0.48;
        if (!qualified) return { skill, score: 0 };
        const score = bm.score + triggerHits * 2.0 + (titleHit ? 2.0 : 0) + (sim >= 0.42 ? sim * 4 : 0);
        return { skill, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id))
      .slice(0, Math.max(0, Math.min(3, limit)))
      .map((entry) => entry.skill);
  }

  async compose(ids: string[], availableTools: string[]): Promise<(AgentSkillInfo & { instructions: string })[]> {
    const skills = await this.discover();
    return [...new Set(ids)].slice(0, 3).map((id) => {
      const skill = skills.find((entry) => entry.id === id);
      if (!skill) throw new ToolExecutionError('CAPABILITY_UNAVAILABLE', `专业技能不存在：${id}`);
      const missing = skill.tools.filter((tool) => !availableTools.includes(tool));
      if (missing.length) throw new ToolExecutionError('CAPABILITY_UNAVAILABLE', `技能 ${id} 缺少必要工具：${missing.join(', ')}`);
      const { directory: _directory, ...composed } = skill;
      return composed;
    });
  }

  async catalog(availableTools?: string[]): Promise<string> {
    const all = await this.list();
    const skills = availableTools ? all.filter((s) => s.tools.every((tool) => availableTools.includes(tool))) : all;
    const lines: string[] = [];
    if (skills.length) {
      lines.push(
        `可按需加载的专业技能（用 read_skill 读取，工具要求只作能力提示，不授予权限）：\n${skills.map((s) => `- ${s.id}: ${s.description}${s.tools.length ? `；需要 ${s.tools.join(', ')}` : ''}`).join('\n')}`,
      );
    }
    lines.push(
      `专项手册（同样用 read_skill 读取，可传 section 只读一节）：\n${GUIDES.map((g) => `- ${g.id}: ${g.when}；分节：${g.sections.map((s) => s.id).join('、')}`).join('\n')}`,
    );
    return lines.join('\n\n');
  }
}

export const defaultSkillsRoot = (agentDir: string) => join(dirname(agentDir), 'skills');
