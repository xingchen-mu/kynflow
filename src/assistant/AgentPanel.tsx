import { ArrowUp, BookOpen, Bot, Brain, Check, CircleAlert, ClipboardCheck, ClipboardList, FoldVertical, History, Loader2, MoreHorizontal, Plug, RefreshCw, Search, Square, SquarePen, X } from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentSkillInfo, AgentUsage, ApprovalMode } from '../../shared/types';
import { Dropdown } from '../components/Dropdown';
import { lang, t } from '../i18n';
import { api } from '../lib/api';
import { toast, useStore } from '../store';
import { CommandsModal, SlashMenu, type SlashItem, slashItems } from './Commands';
import { Attached, Entry } from './Entries';
import { AgentBrandIcon, Extensions } from './Extensions';
import { HistoryList } from './HistoryList';
import { TaskAcceptance } from './TaskAcceptance';
import { Todos } from './Todos';
import {
  SOURCES,
  WIDTH_KEY,
  condenseNow,
  loadCommands,
  loadSkills,
  newSession,
  openSession,
  refreshAgent,
  send,
  setPlan,
  setSource,
  stop,
  toggleAgent,
  useAgent,
} from './store';
import { loadExtStatus, newExtSession, useExtAgent } from './extStore';

export { onAgentEvent, refreshAgent, startReplication, toggleAgent, useAgent } from './store';
export { onExtAgentEvent } from './extStore';

const FeedbackModal = lazy(() => import('./FeedbackModal').then((m) => ({ default: m.FeedbackModal })));
const MemoryModal = lazy(() => import('./Memory').then((m) => ({ default: m.MemoryModal })));
const SkillsModal = lazy(() => import('./SkillsModal').then((m) => ({ default: m.SkillsModal })));

const SUGGESTIONS = [t('把选中的图做成 5 秒视频'), t('雨夜街头：人物三连拍'), t('检查选中的图，有问题就重生成')];

const compact = new Intl.NumberFormat(lang === 'zh' ? 'zh-CN' : 'en', { notation: 'compact', maximumFractionDigits: 1 });

/** Costs come in US dollars (model list prices); the Chinese interface shows yuan at this rough fixed rate. */
const CNY_PER_USD = 7.2;

export function AgentDock() {
  const open = useAgent((s) => s.open);
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(saved) ? Math.max(360, Math.min(560, saved)) : 400;
  });
  const widthRef = useRef(width);

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = width;
    const move = (ev: PointerEvent) => {
      const next = Math.max(360, Math.min(560, w0 + (x0 - ev.clientX)));
      widthRef.current = next;
      setWidth(next);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      localStorage.setItem(WIDTH_KEY, String(widthRef.current));
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  if (!open) return null;
  return (
    <div className="agent-dock" style={{ width }} data-ui>
      <div className="agent-resize" onPointerDown={startResize} title={t('拖动调整宽度')} />
      <AgentPanel />
    </div>
  );
}

/** "1.2万 tokens · ¥0.022" / "12.3K tokens · $0.003" */
function usageText(u: AgentUsage): string {
  const tokens = compact.format(u.tokens);
  if (!(u.cost > 0)) return `${tokens} tokens`;
  const cost = lang === 'zh' ? u.cost * CNY_PER_USD : u.cost;
  return `${tokens} tokens · ${lang === 'zh' ? '¥' : '$'}${cost.toFixed(cost < 0.1 ? 3 : 2)}`;
}

export function AgentPanel() {
  const { open, source, status, entries, running, usage, draft, todos, taskGraph, execution, plan, context, commands, skills, pickedSkills, condense, sessionId, sessions } = useAgent();
  const extAgentId = useExtAgent((s) => s.agentId);
  const extEntriesLen = useExtAgent((s) => s.entries.length);
  const extRunning = useExtAgent((s) => s.running);
  const extStatusLoading = useExtAgent((s) => s.statusLoading);
  const extHistoryOpen = useExtAgent((s) => s.historyOpen);
  const extSetupOpen = useExtAgent((s) => s.setupOpen);
  const projectId = useStore((s) => s.projectId);
  const selection = useStore((s) => s.selection);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [active, setActive] = useState(0);
  const [managing, setManaging] = useState(false);
  const [remembering, setRemembering] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [skillQuery, setSkillQuery] = useState('');
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [history, setHistory] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  /** Thinking level and approval mode: changed here, saved as soon as they change. */
  const [tuning, setTuning] = useState<{ thinking: string; approval: ApprovalMode } | null>(null);

  useEffect(() => {
    if (!open) return;
    void api
      .settings()
      .then((s) => setTuning({ thinking: s.agentThinking ?? 'low', approval: s.agentApprovalMode ?? 'risky' }))
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (open && projectId) void refreshAgent();
  }, [open, projectId]);

  useEffect(() => {
    if (open) {
      void loadCommands();
      void loadSkills();
    }
  }, [open]);

  useEffect(() => {
    if (!skillPickerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSkillPickerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [skillPickerOpen]);

  // Follow the conversation unless the user scrolled up to read.
  useLayoutEffect(() => {
    const el = log.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [entries, running, open]);

  const closeMemory = useCallback(() => setRemembering(false), []);
  const closeSkills = useCallback(() => setSkillsOpen(false), []);
  const closeFeedback = useCallback(() => setFeedbackOpen(false), []);

  const skillDisabledReason = (skill: AgentSkillInfo): string | null => {
    if (!status) return null;
    if (!status.vision && skill.tools.some((tool) => tool === 'view_images' || tool === 'view_video_frames')) {
      return t('当前模型未启用视觉输入，无法使用该技能');
    }
    if (status.canCritique === false && skill.tools.includes('visual_critic')) {
      return t('需要开启视觉输入或配置视觉审查模型后才可使用该技能');
    }
    return null;
  };

  const togglePickedSkill = (id: string) => {
    const current = useAgent.getState().pickedSkills;
    if (current.includes(id)) {
      useAgent.setState({ pickedSkills: current.filter((x) => x !== id) });
      return;
    }
    const skill = useAgent.getState().skills.find((s) => s.id === id);
    const reason = skill ? skillDisabledReason(skill) : null;
    if (reason) return toast(reason, 'info');
    if (current.length >= 3) return toast(t('每次最多挂载 {n} 个技能', { n: 3 }), 'info');
    useAgent.setState({ pickedSkills: [...current, id] });
  };

  const sortedSkills = [...skills].sort((a, b) => {
    if (a.source !== b.source) return a.source === 'user' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const skillNeedle = skillQuery.trim().toLowerCase();
  const pickerSkills = skillNeedle
    ? sortedSkills.filter(
        (s) =>
          s.name.toLowerCase().includes(skillNeedle) ||
          s.id.toLowerCase().includes(skillNeedle) ||
          s.description.toLowerCase().includes(skillNeedle),
      )
    : sortedSkills;
  const tune = (patch: { thinking?: string; approval?: ApprovalMode }) => {
    setTuning((v) => v && { ...v, ...patch });
    void api
      .saveSettings({
        ...(patch.thinking ? { agentThinking: patch.thinking } : {}),
        ...(patch.approval ? { agentApprovalMode: patch.approval } : {}),
      })
      .catch((err) => toast((err as Error).message, 'error'));
  };
  const slash = slashItems(draft, commands);
  useEffect(() => setActive(0), [draft]);

  if (!open) return null;
  const last = entries[entries.length - 1];
  const thinking = running && (!last || last.kind === 'user' || last.kind === 'event' || (last.kind === 'tool' && last.status !== 'running'));
  const ready = Boolean(status?.ready);
  const full = context ? Math.min(100, Math.round((context.used / context.limit) * 100)) : 0;

  /** A command picked from the menu: run when it was typed out in full, else fill it in. */
  const pick = (item: SlashItem) => {
    if (draft.trim().toLowerCase() === `/${item.name.toLowerCase()}`) return void send();
    useAgent.setState({ draft: `/${item.name} ` });
  };

  return (
    <div className="agent-panel" data-ui>
      <div className="agent-head">
        <Bot className="agent-logo" />
        <span className="agent-title">Agent</span>
        {source === 'builtin' && status?.model && (
          <span className="agent-model" title={status.model}>
            {status.model.split('/').pop()}
          </span>
        )}
        {source === 'extensions' && (
          <span className="agent-model ext-head-badge">
            <AgentBrandIcon agentId={extAgentId} size={13} />
            {extAgentId === 'codex' ? 'Codex' : extAgentId === 'claude' ? 'Claude' : 'agy'}
          </span>
        )}
        <span className="agent-head-gap" />
        <div className="agent-head-actions">
          {source === 'builtin' && (
            <>
              <button
                className="icon-btn small"
                title={t('历史对话')}
                onClick={() => {
                  setMoreOpen(false);
                  setHistory((shown) => !shown);
                }}
                disabled={!projectId || running}
              >
                <History />
              </button>
              <button className="icon-btn small" title={t('新对话')} onClick={() => void newSession()} disabled={!entries.length || running}>
                <SquarePen />
              </button>
              <button
                className="icon-btn small"
                title={t('更多操作')}
                onClick={() => {
                  setHistory(false);
                  setMoreOpen((shown) => !shown);
                }}
              >
                <MoreHorizontal />
              </button>
            </>
          )}
          {source === 'extensions' && (
            <>
              <button
                className={`icon-btn small ${extHistoryOpen ? 'on' : ''}`}
                title={t('历史对话')}
                disabled={!projectId || extRunning}
                onClick={() => useExtAgent.setState({ setupOpen: false, historyOpen: !extHistoryOpen })}
              >
                <History />
              </button>
              <button
                className="icon-btn small"
                title={t('新对话')}
                disabled={!extEntriesLen || extRunning}
                onClick={() => void newExtSession()}
              >
                <SquarePen />
              </button>
              <button
                className={`icon-btn small ${extSetupOpen ? 'on' : ''}`}
                title={t('连接与模型设置')}
                onClick={() => useExtAgent.setState({ historyOpen: false, setupOpen: !extSetupOpen })}
              >
                <Plug />
              </button>
              <button
                className="icon-btn small"
                title={t('重新检测')}
                disabled={extStatusLoading}
                onClick={() => void loadExtStatus(false)}
              >
                <RefreshCw className={extStatusLoading ? 'spin' : ''} />
              </button>
            </>
          )}
          <button className="icon-btn small" title={t('收起')} onClick={() => toggleAgent(false)}>
            <X />
          </button>
        </div>
        {moreOpen && source === 'builtin' && (
          <div className="menu agent-more-pop">
            <button
              className="menu-item"
              disabled={!projectId}
              onClick={() => {
                setMoreOpen(false);
                setRemembering(true);
              }}
            >
              <Brain /> {t('记忆')}
            </button>
            <button
              className="menu-item"
              onClick={() => {
                setMoreOpen(false);
                setSkillsOpen(true);
              }}
            >
              <BookOpen /> {t('技能库')}
            </button>
            <button
              className="menu-item"
              disabled={!projectId}
              onClick={() => {
                setMoreOpen(false);
                setFeedbackOpen(true);
              }}
            >
              <ClipboardCheck /> {t('经验与运行反馈')}
            </button>
            <button
              className="menu-item"
              disabled={!ready || running || entries.length < 4 || condense !== null}
              onClick={() => {
                setMoreOpen(false);
                useAgent.setState({ condense: { focus: '', busy: false } });
              }}
            >
              <FoldVertical /> {t('整理对话')}
            </button>
          </div>
        )}
        {history && (
          <div className="agent-history-pop">
            <div className="agent-history-head">
              <span>{t('历史对话')}</span>
              <button className="icon-btn small" title={t('关闭')} onClick={() => setHistory(false)}>
                <X />
              </button>
            </div>
            <HistoryList
              sessions={sessions}
              current={sessionId}
              running={running}
              onClose={() => setHistory(false)}
              onOpen={async (id) => {
                if (await openSession(id)) setHistory(false);
              }}
            />
          </div>
        )}
      </div>
      {(history || moreOpen) && (
        <div
          className="agent-history-scrim"
          onClick={() => {
            setHistory(false);
            setMoreOpen(false);
          }}
        />
      )}

      <div className="agent-sources">
        {SOURCES.map((item) => (
          <button key={item.id} className={source === item.id ? 'on' : ''} onClick={() => setSource(item.id)}>
            {item.label}
          </button>
        ))}
      </div>

      {source === 'extensions' ? (
        <Extensions />
      ) : (
        <>
          {!(taskGraph && taskGraph.tasks.length > 0) && <Todos todos={todos} />}
          {projectId && <TaskAcceptance key={`${projectId}/${sessionId}`} graph={taskGraph} projectId={projectId} sessionId={sessionId} running={running} changed={(graph) => { if (useAgent.getState().sessionId === sessionId && useAgent.getState().projectId === projectId) useAgent.setState({ taskGraph: graph }); }} />}

          <div
            className="agent-log"
            ref={log}
            data-scrollable
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
          >
            {!entries.length && (
              <div className="agent-empty">
                <Bot />
                {SUGGESTIONS.map((s) => (
                  <button key={s} className="agent-suggest" onClick={() => useAgent.setState({ draft: s })}>
                    {s}
                  </button>
                ))}
              </div>
            )}
            {entries.map((e) => (
              <Entry key={e.id} entry={e} />
            ))}
            {thinking && (
              <div className="agent-thinking">
                <Loader2 className="spin" /> {t('思考中…')}
              </div>
            )}
          </div>

          {status && !ready && (
            <div className="agent-setup">
              <CircleAlert /> {status.reason}
            </div>
          )}

          {condense && (
            <div className="agent-condense">
              <input
                autoFocus
                value={condense.focus}
                disabled={condense.busy}
                maxLength={500}
                placeholder={t('整理较早的对话：重点保留什么（可以不填）')}
                onChange={(e) => useAgent.setState({ condense: { ...condense, focus: e.target.value } })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) void condenseNow(condense.focus);
                  else if (e.key === 'Escape' && !condense.busy) useAgent.setState({ condense: null });
                }}
              />
              <button className="btn ghost small" disabled={condense.busy} onClick={() => useAgent.setState({ condense: null })}>
                {t('取消')}
              </button>
              <button className="btn primary small" disabled={condense.busy} onClick={() => void condenseNow(condense.focus)}>
                {condense.busy && <Loader2 className="spin" />} {t('整理')}
              </button>
            </div>
          )}

          {skillPickerOpen && <div className="agent-skill-scrim" onClick={() => setSkillPickerOpen(false)} />}
          <div className={`agent-input ${plan ? 'plan' : ''} ${skillPickerOpen ? 'picking' : ''}`}>
            {slash && <SlashMenu items={slash} active={active} onPick={pick} onHover={setActive} onManage={() => setManaging(true)} />}
            {skillPickerOpen && (
              <div className="agent-skill-pop">
                <div className="agent-skill-search">
                  <Search />
                  <input
                    autoFocus
                    value={skillQuery}
                    placeholder={t('搜索并挂载技能（最多 3 个）')}
                    onChange={(e) => setSkillQuery(e.target.value)}
                  />
                </div>
                <div className="agent-skill-list" data-scrollable>
                  {pickerSkills.length === 0 ? (
                    <div className="agent-slash-empty">{t('没有符合条件的技能')}</div>
                  ) : (
                    pickerSkills.map((skill) => {
                      const picked = pickedSkills.includes(skill.id);
                      const disabledReason = skillDisabledReason(skill);
                      return (
                        <button
                          key={skill.id}
                          type="button"
                          className={`agent-skill-row ${picked ? 'on' : ''} ${disabledReason ? 'disabled' : ''}`}
                          title={disabledReason ?? skill.description}
                          onClick={() => togglePickedSkill(skill.id)}
                        >
                          <span className="agent-skill-check">{picked && <Check />}</span>
                          <span className="agent-skill-meta">
                            <b>{skill.name}</b>
                            <span>{skill.description}</span>
                          </span>
                          <span className={`fb-pill ${skill.source === 'user' ? 'ok' : 'muted'}`}>
                            {skill.source === 'user' ? t('我的') : t('内置')}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
                <button
                  type="button"
                  className="agent-slash-item manage"
                  onClick={() => {
                    setSkillPickerOpen(false);
                    setSkillsOpen(true);
                  }}
                >
                  {t('管理技能库…')}
                </button>
              </div>
            )}
            {selection.length > 0 && <Attached ids={selection} />}
            {pickedSkills.length > 0 && (
              <div className="agent-picked-skills">
                {pickedSkills.map((id) => {
                  const skill = skills.find((s) => s.id === id);
                  return (
                    <span key={id} className="agent-skill-chip" title={skill?.description ?? id}>
                      <BookOpen />
                      <span>{skill?.name ?? id}</span>
                      <button type="button" title={t('取消挂载')} onClick={() => togglePickedSkill(id)}>
                        <X />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
            <textarea
              value={draft}
              rows={3}
              disabled={!ready}
              placeholder={plan ? t('计划模式：助手只读画布、出方案，你确认后才动手') : t('想让助手做什么？打 / 用命令')}
              onChange={(e) => useAgent.setState({ draft: e.target.value })}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (slash?.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                  e.preventDefault();
                  setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : slash.length - 1)) % slash.length);
                } else if (slash?.length && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey))) {
                  e.preventDefault();
                  pick(slash[Math.min(active, slash.length - 1)]);
                } else if (slash && e.key === 'Escape') {
                  useAgent.setState({ draft: '' });
                } else if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="agent-input-bar">
              <button
                className={`agent-plan-toggle ${plan ? 'on' : ''}`}
                disabled={!ready || !projectId}
                title={t('计划模式：助手先只读画布、写出方案给你确认，确认后才出图、改画布')}
                onClick={() => void setPlan(!plan)}
              >
                <ClipboardList /> {t('计划模式')}
              </button>
              <button
                className={`agent-skill-toggle ${pickedSkills.length || skillPickerOpen ? 'on' : ''}`}
                disabled={!ready || !projectId}
                title={t('为下一条消息挂载专业技能（最多 3 个）')}
                onClick={() => {
                  setSkillPickerOpen((v) => !v);
                  setSkillQuery('');
                }}
              >
                <BookOpen /> {pickedSkills.length ? t('技能 {n}', { n: pickedSkills.length }) : t('技能')}
              </button>
              {tuning && (
                <>
                  <span className="agent-tune">
                    <Dropdown
                      value={tuning.thinking}
                      options={[
                        { value: 'off', label: t('思考：关') },
                        { value: 'minimal', label: t('思考：极低') },
                        { value: 'low', label: t('思考：低') },
                        { value: 'medium', label: t('思考：中') },
                        { value: 'high', label: t('思考：高') },
                      ]}
                      onChange={(thinking) => tune({ thinking })}
                    />
                  </span>
                  <span className="agent-tune">
                    <Dropdown
                      wide
                      value={tuning.approval}
                      title={t('助手什么时候先问你')}
                      options={[
                        { value: 'risky', label: t('高风险'), desc: t('只在删除内容、整批视频、接受方案时先问') },
                        { value: 'prompts', label: t('看提示词'), desc: t('每次生成前先确认提示词，可以直接改') },
                        { value: 'always', label: t('逐项审批'), desc: t('每一项修改画布或提交任务都先审批') },
                      ]}
                      onChange={(approval) => tune({ approval: approval as ApprovalMode })}
                    />
                  </span>
                </>
              )}
              {context && (
                <span
                  className={`agent-context ${full >= 80 ? 'full' : ''}`}
                  title={t('上下文用了 {used} tokens。到 {limit} 时会把较早的对话整理成摘要，用到一半时会先清掉旧的工具结果', {
                    used: compact.format(context.used),
                    limit: compact.format(context.limit),
                  })}
                >
                  {t('上下文 {n}%', { n: full })}
                </span>
              )}
              {usage.tokens > 0 && (
                <span
                  className="agent-usage"
                  title={
                    lang === 'zh'
                      ? t('这段对话用掉的 tokens 和费用。tokens 不算命中缓存的部分，那部分几乎不花钱；费用按模型的公开价格估算，美元按 1:{rate} 换成人民币，以服务商账单为准', { rate: CNY_PER_USD })
                      : t('这段对话用掉的 tokens 和费用。tokens 不算命中缓存的部分，那部分几乎不花钱；费用按模型的公开价格估算，以服务商账单为准')
                  }
                >
                  {usageText(usage)}
                </span>
              )}
              {execution && execution.sessionGenerationLimit > 0 && (execution.sessionGenerationAttempts > 0 || running) && (
                <span
                  className={`agent-budget ${execution.sessionGenerationAttempts / execution.sessionGenerationLimit >= 0.8 ? 'full' : ''}`}
                  title={
                    execution.runUsage
                      ? t('本会话已提交 {used}/{limit} 次生成；本轮工具 {calls} 次、模型 {models} 次', {
                          used: execution.sessionGenerationAttempts,
                          limit: execution.sessionGenerationLimit,
                          calls: execution.runUsage.toolCalls,
                          models: execution.runUsage.modelCalls,
                        })
                      : t('本会话已提交 {used}/{limit} 次生成', {
                          used: execution.sessionGenerationAttempts,
                          limit: execution.sessionGenerationLimit,
                        })
                  }
                >
                  {t('生成 {used}/{limit}', {
                    used: execution.sessionGenerationAttempts,
                    limit: execution.sessionGenerationLimit,
                  })}
                </span>
              )}
              {running && (
                <button className="btn ghost small" onClick={() => void stop()}>
                  <Square /> {t('停止')}
                </button>
              )}
              <button className="btn primary small" disabled={!ready || !draft.trim()} onClick={() => void send()}>
                <ArrowUp /> {t('发送')}
              </button>
            </div>
          </div>
        </>
      )}

      <Suspense fallback={null}>
        {remembering && projectId && <MemoryModal projectId={projectId} onClose={closeMemory} />}
        {skillsOpen && <SkillsModal onClose={closeSkills} onChanged={loadSkills} pickedSkills={pickedSkills} onTogglePick={togglePickedSkill} />}
        {feedbackOpen && projectId && <FeedbackModal projectId={projectId} sessionId={sessionId} onClose={closeFeedback} />}
      </Suspense>
      {managing && <CommandsModal onClose={() => setManaging(false)} onSaved={(list) => useAgent.setState({ commands: list })} />}
    </div>
  );
}
