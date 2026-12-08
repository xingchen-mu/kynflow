import { BookOpen, Check, Copy, Loader2, Plus, Search, Trash2, Upload } from 'lucide-react';
import { type ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import type { AgentSkillDetail, AgentSkillInfo, AgentSkillInput } from '../../shared/types';
import { Markdown } from '../components/Markdown';
import { Modal } from '../components/Modal';
import { t } from '../i18n';
import { api } from '../lib/api';
import { toast } from '../store';

type SourceFilter = 'all' | 'user' | 'builtin';

interface SkillDraft {
  id: string;
  name: string;
  description: string;
  triggersText: string;
  toolsText: string;
  instructions: string;
}

const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_BYTES = 48_000;
const encoder = new TextEncoder();

function toSlug(raw: string, fallback = 'my-skill'): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug && SKILL_ID.test(slug) ? slug : fallback;
}

function suggestCopyId(baseId: string, existing: AgentSkillInfo[]): string {
  const taken = new Set(existing.map((s) => s.id));
  const stem = toSlug(`${baseId}-custom`).slice(0, 58);
  if (!taken.has(stem)) return stem;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem.slice(0, 60 - String(i).length)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `custom-${Date.now().toString(36)}`;
}

function parseList(text: string, splitPattern: RegExp): string[] {
  return [...new Set(text.split(splitPattern).map((s) => s.trim()).filter(Boolean))];
}

function parseMarkdownImport(raw: string, filename: string): SkillDraft {
  const baseName = filename.replace(/\.(md|markdown|txt)$/i, '').trim();
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw.trim());
  if (!match) {
    return {
      id: toSlug(baseName),
      name: baseName.slice(0, 100),
      description: '',
      triggersText: '',
      toolsText: '',
      instructions: raw.replace(/\r\n/g, '\n').trim(),
    };
  }
  const meta = new Map(
    match[1].split(/\r?\n/).map((line) => {
      const at = line.indexOf(':');
      return [line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()];
    }),
  );
  return {
    id: toSlug(baseName),
    name: (meta.get('name') ?? baseName).slice(0, 100),
    description: (meta.get('description') ?? '').slice(0, 500),
    triggersText: meta.get('triggers') ?? '',
    toolsText: meta.get('tools') ?? '',
    instructions: match[2].replace(/\r\n/g, '\n').trim(),
  };
}

function draftFromDetail(detail: AgentSkillDetail): SkillDraft {
  return {
    id: detail.id,
    name: detail.name,
    description: detail.description,
    triggersText: (detail.triggers ?? []).join(', '),
    toolsText: detail.tools.join(', '),
    instructions: detail.instructions,
  };
}

function draftByteLength(draft: SkillDraft): number {
  const triggers = parseList(draft.triggersText, /[,，、\n]+/);
  const tools = parseList(draft.toolsText, /[,\n]+/);
  const header = [
    '---',
    `name: ${draft.name.replace(/[\r\n]+/g, ' ').trim()}`,
    `description: ${draft.description.replace(/[\r\n]+/g, ' ').trim()}`,
    ...(tools.length ? [`tools: ${tools.join(', ')}`] : []),
    ...(triggers.length ? [`triggers: ${triggers.join(', ')}`] : []),
    '---',
  ].join('\n');
  const full = `${header}\n${draft.instructions.replace(/\r\n/g, '\n').trim()}\n`;
  return encoder.encode(full).length;
}

export function SkillsModal({
  onClose,
  onChanged,
  pickedSkills,
  onTogglePick,
}: {
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  pickedSkills: string[];
  onTogglePick: (id: string) => void;
}) {
  const [skills, setSkills] = useState<AgentSkillInfo[]>([]);
  const [filter, setFilter] = useState<SourceFilter>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AgentSkillDetail | null>(null);
  const [draft, setDraft] = useState<SkillDraft | null>(null);
  const [creating, setCreating] = useState(false);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadList = useCallback(async (preferredId?: string | null) => {
    setLoadingList(true);
    try {
      const list = await api.agentSkills();
      setSkills(list);
      setSelectedId((prev) => {
        const next = preferredId ?? prev;
        if (next && list.some((s) => s.id === next)) return next;
        const firstUser = list.find((s) => s.source === 'user');
        return firstUser?.id ?? list[0]?.id ?? null;
      });
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setLoadingList(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (creating || !selectedId) {
      if (!creating) {
        setDetail(null);
        setDraft(null);
      }
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    api
      .agentSkill(selectedId)
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        setDraft(loaded.source === 'user' ? draftFromDetail(loaded) : null);
      })
      .catch((err) => {
        if (!cancelled) toast((err as Error).message, 'error');
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId, creating]);

  const sorted = [...skills].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'user' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const needle = query.trim().toLowerCase();
  const visible = sorted.filter((s) => {
    if (filter !== 'all' && s.source !== filter) return false;
    if (!needle) return true;
    return (
      s.name.toLowerCase().includes(needle) ||
      s.id.toLowerCase().includes(needle) ||
      s.description.toLowerCase().includes(needle) ||
      Boolean(s.triggers?.some((tr) => tr.toLowerCase().includes(needle)))
    );
  });

  const userCount = skills.filter((s) => s.source === 'user').length;
  const builtinCount = skills.filter((s) => s.source === 'builtin').length;

  const startCreate = (initial?: SkillDraft) => {
    setCreating(true);
    setDetail(null);
    setDraft(
      initial ?? {
        id: suggestCopyId('custom', skills).replace(/^custom-custom$/, 'my-skill'),
        name: '',
        description: '',
        triggersText: '',
        toolsText: '',
        instructions: '',
      },
    );
  };

  const duplicateBuiltin = () => {
    if (!detail) return;
    startCreate({
      id: suggestCopyId(detail.id, skills),
      name: t('{name}（副本）', { name: detail.name }).slice(0, 100),
      description: detail.description,
      triggersText: (detail.triggers ?? []).join(', '),
      toolsText: detail.tools.join(', '),
      instructions: detail.instructions,
    });
  };

  const handleImport = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      startCreate(parseMarkdownImport(text, file.name));
    } catch (err) {
      toast((err as Error).message, 'error');
    }
  };

  const saveSkill = async () => {
    if (!draft) return;
    const id = draft.id.trim().toLowerCase();
    if (!SKILL_ID.test(id)) return toast(t('技能 ID 只能用小写字母、数字和连字符（最长 64 字符）'), 'error');
    if (!draft.name.trim()) return toast(t('技能名称不能为空，且不超过 100 字'), 'error');
    if (!draft.description.trim()) return toast(t('技能简介不能为空，且不超过 500 字'), 'error');
    if (!draft.instructions.trim()) return toast(t('技能正文不能为空'), 'error');

    const payload: AgentSkillInput = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      triggers: parseList(draft.triggersText, /[,，、\n]+/),
      tools: parseList(draft.toolsText, /[,\n]+/),
      instructions: draft.instructions.trim(),
    };

    setBusy(true);
    try {
      const saved = await api.saveAgentSkill(id, payload);
      setCreating(false);
      setSelectedId(saved.id);
      setDetail(saved);
      setDraft(draftFromDetail(saved));
      await loadList(saved.id);
      await onChanged();
      toast(t('技能已保存'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const deleteSkill = async () => {
    if (!detail || detail.source !== 'user') return;
    if (!confirm(t('删除技能「{name}」？', { name: detail.name }))) return;
    setBusy(true);
    try {
      await api.deleteAgentSkill(detail.id);
      setCreating(false);
      setDetail(null);
      setDraft(null);
      setSelectedId(null);
      await loadList(null);
      await onChanged();
      toast(t('技能已删除'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const bytes = draft ? draftByteLength(draft) : 0;

  return (
    <Modal wide title={t('技能库')} onClose={onClose}>
      <p className="m-help fb-help">
        {t('专业技能会在相关任务时自动注入，也可以在发送消息前手动挂载最多 3 个；只提供创作规范，不会授予额外工具权限。')}
      </p>

      <div className="skills-bar">
        <div className="seg">
          <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>
            {t('全部')} <small>{skills.length}</small>
          </button>
          <button className={filter === 'user' ? 'on' : ''} onClick={() => setFilter('user')}>
            {t('我的技能')} <small>{userCount}</small>
          </button>
          <button className={filter === 'builtin' ? 'on' : ''} onClick={() => setFilter('builtin')}>
            {t('内置技能')} <small>{builtinCount}</small>
          </button>
        </div>

        <label className="skills-search">
          <Search />
          <input value={query} placeholder={t('搜索技能名称、简介或触发词')} onChange={(e) => setQuery(e.target.value)} />
        </label>

        <input ref={fileRef} type="file" accept=".md,.markdown,.txt" hidden onChange={(e) => void handleImport(e)} />
        <button className="btn ghost small" disabled={busy} onClick={() => fileRef.current?.click()}>
          <Upload /> {t('导入 .md')}
        </button>
        <button className="btn primary small" disabled={busy} onClick={() => startCreate()}>
          <Plus /> {t('新建技能')}
        </button>
      </div>

      <div className="skills-layout">
        <div className="skills-list" data-scrollable>
          {loadingList && !skills.length ? (
            <div className="fb-empty">
              <Loader2 className="spin" /> {t('加载中…')}
            </div>
          ) : visible.length === 0 ? (
            <div className="skills-empty">
              <BookOpen />
              <span>{needle || filter === 'user' ? t('没有符合条件的技能') : t('暂无技能')}</span>
            </div>
          ) : (
            visible.map((skill) => {
              const picked = pickedSkills.includes(skill.id);
              const active = !creating && selectedId === skill.id;
              return (
                <button
                  key={skill.id}
                  className={`skills-item ${active ? 'on' : ''}`}
                  onClick={() => {
                    setCreating(false);
                    setSelectedId(skill.id);
                  }}
                >
                  <div className="skills-item-top">
                    <span className="skills-item-name">{skill.name}</span>
                    {picked && <span className="fb-pill user">{t('已挂载')}</span>}
                    <span className={`fb-pill ${skill.source === 'user' ? 'ok' : 'muted'}`}>
                      {skill.source === 'user' ? t('我的') : t('内置')}
                    </span>
                  </div>
                  <div className="skills-item-desc">{skill.description}</div>
                </button>
              );
            })
          )}
        </div>

        <div className="skills-pane" data-scrollable>
          {loadingDetail ? (
            <div className="fb-empty">
              <Loader2 className="spin" /> {t('加载中…')}
            </div>
          ) : creating || (draft && detail?.source === 'user') ? (
            draft && (
              <div className="skills-form">
                <div className="skills-form-grid">
                  <label className="skills-field">
                    <span>{t('技能名称')}</span>
                    <input
                      className="m-input"
                      value={draft.name}
                      maxLength={100}
                      placeholder={t('例如：我家护肤品主图规范')}
                      disabled={busy}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    />
                  </label>
                  <label className="skills-field">
                    <span>{t('技能 ID')}</span>
                    <input
                      className="m-input"
                      value={draft.id}
                      maxLength={64}
                      spellCheck={false}
                      placeholder="my-skincare-style"
                      disabled={busy || !creating}
                      onChange={(e) => setDraft({ ...draft, id: e.target.value.toLowerCase() })}
                    />
                    <small className="m-help">
                      {creating ? t('小写字母、数字和连字符，创建后不可更改') : t('已创建技能的 ID 不可更改')}
                    </small>
                  </label>
                </div>

                <label className="skills-field">
                  <span>{t('简介')}</span>
                  <input
                    className="m-input"
                    value={draft.description}
                    maxLength={500}
                    placeholder={t('一句话说明适用场景与输出规范，用于自动匹配和目录展示')}
                    disabled={busy}
                    onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                  />
                </label>

                <label className="skills-field">
                  <span>{t('触发词（可选）')}</span>
                  <input
                    className="m-input"
                    value={draft.triggersText}
                    placeholder={t('用逗号分隔，例如：护肤品, 白底主图, 品牌海报')}
                    disabled={busy}
                    onChange={(e) => setDraft({ ...draft, triggersText: e.target.value })}
                  />
                </label>

                <label className="skills-field">
                  <span className="skills-field-head">
                    <span>{t('技能规范（Markdown）')}</span>
                    <small className={bytes > MAX_SKILL_BYTES ? 'bad' : ''}>
                      {(bytes / 1024).toFixed(1)} / 48 KB
                    </small>
                  </span>
                  <textarea
                    className="skills-textarea"
                    rows={9}
                    value={draft.instructions}
                    placeholder={t('写清楚角色、输入约束、步骤和验收要点…')}
                    disabled={busy}
                    onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                  />
                </label>

                <details className="cfg-more">
                  <summary>{t('高级：依赖工具（可选）')}</summary>
                  <label className="skills-field">
                    <input
                      className="m-input"
                      value={draft.toolsText}
                      spellCheck={false}
                      placeholder={t('用逗号分隔工具名（如 view_images, visual_critic），留空则始终可用')}
                      disabled={busy}
                      onChange={(e) => setDraft({ ...draft, toolsText: e.target.value })}
                    />
                  </label>
                </details>

                <div className="skills-actions">
                  <button className="btn primary" disabled={busy || bytes > MAX_SKILL_BYTES} onClick={() => void saveSkill()}>
                    {busy && <Loader2 className="spin" />} {t('保存')}
                  </button>
                  {creating ? (
                    <button
                      className="btn ghost"
                      disabled={busy}
                      onClick={() => {
                        setCreating(false);
                        setDraft(null);
                        if (!selectedId && skills[0]) setSelectedId(skills[0].id);
                      }}
                    >
                      {t('取消')}
                    </button>
                  ) : (
                    detail && (
                      <>
                        <button className="btn ghost" disabled={busy} onClick={() => onTogglePick(detail.id)}>
                          {pickedSkills.includes(detail.id) ? <Check /> : <Plus />}
                          {pickedSkills.includes(detail.id) ? t('取消挂载') : t('挂载到输入框')}
                        </button>
                        <button className="btn ghost skills-del" disabled={busy} onClick={() => void deleteSkill()}>
                          <Trash2 /> {t('删除')}
                        </button>
                      </>
                    )
                  )}
                </div>
              </div>
            )
          ) : detail ? (
            <div className="skills-preview">
              <div className="skills-preview-head">
                <div>
                  <div className="skills-preview-title">
                    <h3>{detail.name}</h3>
                    <span className="fb-pill muted">{t('内置')}</span>
                  </div>
                  <code className="skills-id">{detail.id}</code>
                </div>
                <div className="skills-preview-actions">
                  <button className="btn ghost small" onClick={() => onTogglePick(detail.id)}>
                    {pickedSkills.includes(detail.id) ? <Check /> : <Plus />}
                    {pickedSkills.includes(detail.id) ? t('取消挂载') : t('挂载到输入框')}
                  </button>
                  <button className="btn primary small" onClick={duplicateBuiltin}>
                    <Copy /> {t('复制为我的技能')}
                  </button>
                </div>
              </div>

              <p className="skills-preview-desc">{detail.description}</p>

              {(detail.triggers?.length || detail.tools.length) ? (
                <div className="skills-meta">
                  {detail.triggers && detail.triggers.length > 0 && (
                    <div className="skills-tags">
                      <span className="skills-tags-label">{t('触发词')}</span>
                      {detail.triggers.map((trigger) => (
                        <span key={trigger} className="skills-tag">
                          {trigger}
                        </span>
                      ))}
                    </div>
                  )}
                  {detail.tools.length > 0 && (
                    <div className="skills-tags">
                      <span className="skills-tags-label">{t('依赖工具')}</span>
                      {detail.tools.map((tool) => (
                        <code key={tool} className="skills-tag mono">
                          {tool}
                        </code>
                      ))}
                    </div>
                  )}
                </div>
              ) : null}

              <div className="skills-preview-body">
                <Markdown text={detail.instructions} />
              </div>
            </div>
          ) : (
            <div className="fb-empty">
              <BookOpen /> {t('选择一个技能查看详情，或点击「新建技能」创建规范')}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
