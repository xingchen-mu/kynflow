import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Copy,
  Cpu,
  Loader2,
  Plug,
  RefreshCw,
  Search,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ExtAgentEntry, ExtAgentId, ExtAgentInfo, ExtAgentMode, ExtAgentModelOption, ExtAgentQuotaBucket } from '../../shared/types';
import { Dropdown } from '../components/Dropdown';
import { Markdown } from '../components/Markdown';
import { t } from '../i18n';
import { toast, useStore } from '../store';
import { Attached } from './Entries';
import {
  abortExt,
  connectExtMcp,
  deleteExtSession,
  loadExtModels,
  loadExtQuota,
  loadExtStatus,
  openExtSession,
  refreshExtAgent,
  selectExtAgent,
  sendExt,
  sendExtText,
  setExtEffort,
  setExtMode,
  setExtModel,
  useExtAgent,
} from './extStore';

export const AGENT_ICONS: Record<ExtAgentId, string> = {
  agy: '/brand/agents/agy.png',
  codex: '/brand/agents/codex.png',
  claude: '/brand/agents/claude.png',
};

export function AgentBrandIcon({ agentId, size = 14, className = '' }: { agentId: ExtAgentId; size?: number; className?: string }) {
  return (
    <img
      src={AGENT_ICONS[agentId]}
      alt=""
      width={size}
      height={size}
      draggable={false}
      className={`ext-brand-icon ext-brand-${agentId} ${className}`}
      style={{ width: size, height: size }}
    />
  );
}

const AGENT_META: Record<ExtAgentId, { label: string; subtitle: string }> = {
  agy: {
    label: 'agy',
    subtitle: t('直接驱动本机 Antigravity CLI'),
  },
  codex: {
    label: 'Codex',
    subtitle: t('直接驱动本机 Codex CLI'),
  },
  claude: {
    label: 'Claude',
    subtitle: t('直接驱动本机 Claude Code CLI'),
  },
};

const SUGGESTIONS = [
  t('读取当前画布和选中的节点，帮我梳理下一步方案'),
  t('用 kynflow MCP 帮我在画布上生成一张概念图'),
  t('检查当前画布里的内容，提出改进建议'),
];

function useCopied() {
  const [copied, setCopied] = useState('');
  const copy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(''), 1500);
    } catch {
      toast(t('复制失败，请手动选择'), 'error');
    }
  };
  return { copied, copy };
}

function formatReset(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const diff = ts - Date.now();
  const mm = d.getMonth() + 1;
  const dd = d.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  if (diff <= 0) return `${mm}/${dd} ${hh}:${mi}`;
  const hours = Math.floor(diff / 3600_000);
  const mins = Math.floor((diff % 3600_000) / 60_000);
  const rel = hours >= 24 ? t('{n} 天后', { n: Math.floor(hours / 24) }) : hours > 0 ? t('{n} 小时后', { n: hours }) : t('{n} 分钟后', { n: Math.max(1, mins) });
  return `${mm}/${dd} ${hh}:${mi} (${rel})`;
}

function quotaTone(frac: number): string {
  if (frac <= 0.1) return 'bad';
  if (frac <= 0.3) return 'warn';
  return 'ok';
}

function pickQuotaBuckets(agentId: ExtAgentId, buckets: ExtAgentQuotaBucket[], model: string): ExtAgentQuotaBucket[] {
  if (!buckets.length) return [];
  if (agentId !== 'agy') return buckets;
  const want3p = /^(claude|gpt|o\d)/i.test(model.trim());
  const matched = buckets.filter((b) => (want3p ? /claude|gpt/i.test(b.group) : /gemini/i.test(b.group)));
  return matched.length ? matched : buckets.slice(0, 2);
}

function QuotaStrip({ agentId }: { agentId: ExtAgentId }) {
  const quota = useExtAgent((s) => s.quotas[agentId]);
  const loading = useExtAgent((s) => Boolean(s.quotaLoading[agentId]));
  const model = useExtAgent((s) => s.models[agentId] ?? '');
  const shown = pickQuotaBuckets(agentId, quota?.buckets ?? [], model);
  const b5h = shown.find((b) => b.window === '5h');
  const bWeek = shown.find((b) => b.window === 'weekly');

  if (!loading && quota && !shown.length) return null;

  const renderPill = (label: string, bucket?: ExtAgentQuotaBucket) => {
    if (!bucket) return null;
    const pct = Math.round(bucket.remainingFraction * 100);
    const reset = formatReset(bucket.resetAt);
    const tip = [
      `${bucket.group} · ${label}`,
      t('剩余 {n}%', { n: pct }),
      reset ? `${t('重置')}: ${reset}` : '',
      quota?.plan ? `(${quota.plan})` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const tone = quotaTone(bucket.remainingFraction);
    return (
      <div className={`ext-quota-pill ${tone}`} title={tip}>
        <span className="ext-quota-lbl">{label}</span>
        <span className="ext-quota-track">
          <span className="ext-quota-fill" style={{ width: `${pct}%` }} />
        </span>
        <span className="ext-quota-pct">{pct}%</span>
      </div>
    );
  };

  return (
    <div className="ext-quota-strip">
      {loading && !shown.length ? (
        <span className="ext-quota-loading">
          <Loader2 className="spin" /> {t('读取限额中…')}
        </span>
      ) : (
        <div className="ext-quota-items">
          {renderPill(t('5小时'), b5h)}
          {renderPill(t('周'), bWeek)}
        </div>
      )}
      <button
        type="button"
        className="icon-btn small ext-quota-refresh"
        title={t('刷新限额')}
        disabled={loading}
        onClick={() => void loadExtQuota(agentId, true)}
      >
        <RefreshCw className={loading ? 'spin' : ''} />
      </button>
    </div>
  );
}

const EMPTY_MODELS: ExtAgentModelOption[] = [];

const DEFAULT_EFFORTS: Record<ExtAgentId, string[]> = {
  agy: ['low', 'medium', 'high', 'xhigh'],
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
};

function effortLabel(level: string): string {
  switch (level) {
    case 'default':
      return t('默认');
    case 'none':
      return t('关');
    case 'low':
      return t('低');
    case 'medium':
      return t('中');
    case 'high':
      return t('高强度');
    case 'xhigh':
      return t('极高');
    case 'max':
      return t('最高');
    case 'ultra':
      return 'Ultra';
    case 'persistent':
      return t('持续');
    default:
      return level;
  }
}

function findModelOption(models: ExtAgentModelOption[], value: string): ExtAgentModelOption | undefined {
  if (!value) return undefined;
  return models.find((m) => m.id === value || Object.values(m.effortVariants ?? {}).includes(value));
}

function ModelPicker({ agentId }: { agentId: ExtAgentId }) {
  const value = useExtAgent((s) => s.models[agentId] ?? '');
  const models = useExtAgent((s) => s.modelLists[agentId] ?? EMPTY_MODELS);
  const loading = useExtAgent((s) => Boolean(s.modelsLoading[agentId]));
  const effort = useExtAgent((s) => s.efforts[agentId] ?? 'default');
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<'models' | 'effort'>('models');
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState<{ left: number; width: number; bottom: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setOpen(false);
    setStep('models');
    setQuery('');
  }, [agentId]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) {
      setPos(null);
      return;
    }
    const r = btnRef.current.getBoundingClientRect();
    const width = Math.min(300, window.innerWidth - 16);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
    setPos({ left, width, bottom: window.innerHeight - r.top + 8 });
  }, [open, step]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (btnRef.current?.contains(e.target as Node) || menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const currentOpt = findModelOption(models, value);
  const modelLabel = !value ? t('默认模型') : currentOpt?.label ?? value;
  const noVariants =
    Boolean(currentOpt && currentOpt.efforts && currentOpt.efforts.length === 0) ||
    (agentId === 'agy' && Boolean(currentOpt) && !currentOpt?.efforts?.length);
  const activeLevels = noVariants ? [] : currentOpt?.efforts?.length ? currentOpt.efforts : DEFAULT_EFFORTS[agentId];
  const activeEffort = activeLevels.includes(effort) ? effort : 'default';
  const showEffortInTrigger = !noVariants && activeEffort !== 'default';
  const defaultHint = currentOpt?.defaultEffort ? ` (${effortLabel(currentOpt.defaultEffort)})` : '';

  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();
  const filtered = needle
    ? models.filter((m) => m.label.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle))
    : models;
  const exactMatch = trimmed && models.some((m) => m.id.toLowerCase() === needle);

  const chooseModel = (modelId: string, option?: ExtAgentModelOption) => {
    setExtModel(agentId, modelId);
    setQuery('');
    const nextNoVariants =
      Boolean(option && option.efforts && option.efforts.length === 0) ||
      (agentId === 'agy' && Boolean(option) && !option?.efforts?.length);
    if (nextNoVariants) {
      setOpen(false);
      setStep('models');
      return;
    }
    setStep('effort');
  };

  const chooseEffort = (lv: string) => {
    setExtEffort(agentId, lv);
    setOpen(false);
    setStep('models');
  };

  return (
    <div className="ext-model-picker">
      <button
        ref={btnRef}
        type="button"
        className={`dd-btn ext-model-btn ${open ? 'open' : ''} ${value || showEffortInTrigger ? 'custom' : ''}`}
        title={`${modelLabel}${showEffortInTrigger ? ` · ${effortLabel(activeEffort)}` : ''}`}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) {
            setStep('models');
            void loadExtModels(agentId, false);
          }
        }}
      >
        <Cpu className="ext-model-ico" />
        <span className="ext-model-label">{modelLabel}</span>
        {showEffortInTrigger && <span className="ext-model-effort-pill">{effortLabel(activeEffort)}</span>}
        <ChevronDown className="dd-caret" />
      </button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            className="dd-menu ext-model-menu"
            style={{ position: 'fixed', left: pos.left, width: pos.width, bottom: pos.bottom, top: 'auto' }}
          >
            {step === 'effort' ? (
              <>
                <div className="ext-effort-head">
                  <button type="button" className="ext-effort-back" onClick={() => setStep('models')}>
                    <ChevronLeft />
                    <span>{modelLabel}</span>
                  </button>
                  <span className="ext-effort-sub">{t('思考强度')}</span>
                </div>
                <div className="ext-model-list" data-scrollable>
                  <button type="button" className={`dd-item ${activeEffort === 'default' ? 'on' : ''}`} onClick={() => chooseEffort('default')}>
                    <div className="dd-item-main">
                      <span>{`${t('默认')}${defaultHint}`}</span>
                      <small>{t('跟随模型默认设置')}</small>
                    </div>
                    {activeEffort === 'default' && <Check className="dd-check" />}
                  </button>
                  {activeLevels.map((lv) => (
                    <button key={lv} type="button" className={`dd-item ${activeEffort === lv ? 'on' : ''}`} onClick={() => chooseEffort(lv)}>
                      <div className="dd-item-main">
                        <span>{effortLabel(lv)}</span>
                      </div>
                      {activeEffort === lv && <Check className="dd-check" />}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="ext-model-search">
                  <Search />
                  <input
                    autoFocus
                    value={query}
                    placeholder={t('搜索或输入自定义模型 ID')}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === 'Enter' && trimmed) {
                        e.preventDefault();
                        const hit = exactMatch ? filtered[0] : undefined;
                        chooseModel(hit ? hit.id : trimmed, hit);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="icon-btn small"
                    title={t('刷新模型列表')}
                    disabled={loading}
                    onClick={() => void loadExtModels(agentId, true)}
                  >
                    <RefreshCw className={loading ? 'spin' : ''} />
                  </button>
                </div>
                {!needle && !noVariants && (
                  <button type="button" className="ext-effort-shortcut" onClick={() => setStep('effort')}>
                    <span className="ext-effort-shortcut-k">{t('思考强度')}</span>
                    <span className="ext-effort-shortcut-v">
                      {effortLabel(activeEffort)}
                      <ChevronRight />
                    </span>
                  </button>
                )}
                <div className="ext-model-list" data-scrollable>
                  {!needle && (
                    <button type="button" className={`dd-item ${!value ? 'on' : ''}`} onClick={() => chooseModel('')}>
                      <div className="dd-item-main">
                        <span>{t('默认模型')}</span>
                        <small>{t('跟随 CLI 本地配置')}</small>
                      </div>
                      {!value ? <Check className="dd-check" /> : <ChevronRight className="ext-row-caret" />}
                    </button>
                  )}
                  {trimmed && !exactMatch && (
                    <button type="button" className="dd-item ext-custom-opt" onClick={() => chooseModel(trimmed)}>
                      <div className="dd-item-main">
                        <span>{t('使用自定义模型：{model}', { model: trimmed })}</span>
                      </div>
                      <ChevronRight className="ext-row-caret" />
                    </button>
                  )}
                  {loading && !models.length ? (
                    <div className="ext-model-empty">
                      <Loader2 className="spin" /> {t('正在获取可用模型…')}
                    </div>
                  ) : filtered.length === 0 ? (
                    <div className="ext-model-empty">{t('没有匹配的模型，可直接回车使用自定义 ID')}</div>
                  ) : (
                    filtered.map((m, i) => {
                      const isCurrent = currentOpt?.id === m.id;
                      const fixed = (m.efforts && m.efforts.length === 0) || (agentId === 'agy' && !m.efforts?.length);
                      return (
                        <div key={m.id}>
                          {m.group && m.group !== filtered[i - 1]?.group && <div className="dd-section">{m.group}</div>}
                          <button type="button" className={`dd-item ${isCurrent ? 'on' : ''}`} onClick={() => chooseModel(m.id, m)}>
                            <div className="dd-item-main">
                              <span>{m.label}</span>
                              {m.label !== m.id && !m.effortVariants && <small className="ext-model-id">{m.id}</small>}
                            </div>
                            {isCurrent ? <Check className="dd-check" /> : !fixed ? <ChevronRight className="ext-row-caret" /> : null}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

function formatDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return t('{n} 秒', { n: sec });
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? t('{m} 分 {s} 秒', { m, s }) : t('{n} 分钟', { n: m });
}

function isCommandTool(name: string): boolean {
  return /^(shell|bash|run_command|command|terminal|exec)/i.test(name);
}

function toolPreview(entry: Extract<ExtAgentEntry, { kind: 'tool' }>): string {
  const raw = entry.input?.trim();
  if (!raw) return entry.name;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pick = parsed.CommandLine ?? parsed.command ?? parsed.cmd ?? parsed.path ?? parsed.Path ?? parsed.query ?? parsed.url;
    if (typeof pick === 'string' && pick.trim()) return pick.replace(/\s+/g, ' ').trim();
  } catch {
    /* plain text */
  }
  return raw.replace(/\s+/g, ' ').trim();
}

function LiveElapsed({ startedAt, label }: { startedAt: number; label: 'working' | 'done' }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const text = formatDuration(now - startedAt);
  return (
    <div className="ext-elapsed live">
      <Loader2 className="spin" />
      <span>{label === 'working' ? t('正在工作 {time}', { time: text }) : t('已工作 {time}', { time: text })}</span>
    </div>
  );
}

function ProcessToolRow({ entry }: { entry: Extract<ExtAgentEntry, { kind: 'tool' }> }) {
  const [open, setOpen] = useState(entry.status === 'error');
  const hasDetail = Boolean(entry.input || entry.output);
  const cmd = isCommandTool(entry.name);
  const preview = toolPreview(entry);
  const statusText =
    entry.status === 'running'
      ? t('运行中…')
      : entry.exitCode !== undefined
        ? t('退出码 {n}', { n: entry.exitCode })
        : entry.status === 'error'
          ? t('失败')
          : entry.durationMs !== undefined && entry.durationMs >= 1000
            ? formatDuration(entry.durationMs)
            : t('完成');
  return (
    <div className={`ext-step ${entry.status}`}>
      <button type="button" className="ext-step-row" onClick={() => hasDetail && setOpen((v) => !v)} title={preview}>
        <span className="ext-step-icon">
          {entry.status === 'running' ? (
            <Loader2 className="spin" />
          ) : entry.status === 'error' ? (
            <CircleAlert className="bad" />
          ) : cmd ? (
            <Terminal />
          ) : (
            <Wrench />
          )}
        </span>
        <span className="ext-step-text">{preview}</span>
        <span className={`ext-step-status ${entry.status}`}>{statusText}</span>
        {hasDetail && <ChevronRight className={`ext-step-caret ${open ? 'open' : ''}`} />}
      </button>
      {open && hasDetail && (
        <div className="agent-tool-body ext-tool-body">
          {entry.input && <pre>{entry.input}</pre>}
          {entry.output && <pre className={entry.status === 'error' ? 'bad' : ''}>{entry.output}</pre>}
        </div>
      )}
    </div>
  );
}

function ProcessGroup({
  tools,
  active,
  defaultOpen,
}: {
  tools: Extract<ExtAgentEntry, { kind: 'tool' }>[];
  active: boolean;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen || active);
  const hasRunning = tools.some((x) => x.status === 'running');
  const hasError = tools.some((x) => x.status === 'error');
  const allCmd = tools.every((x) => isCommandTool(x.name));
  const last = tools[tools.length - 1];
  const preview = last ? toolPreview(last) : '';
  const n = tools.length;
  const heading = hasRunning
    ? allCmd
      ? t('正在运行 {n} 条命令', { n })
      : t('正在执行 {n} 个步骤', { n })
    : allCmd
      ? t('已运行 {n} 条命令', { n })
      : t('已执行 {n} 个步骤', { n });

  useEffect(() => {
    if (hasRunning) setOpen(true);
  }, [hasRunning]);

  return (
    <div className={`ext-proc ${hasError ? 'error' : hasRunning ? 'running' : 'done'}`}>
      <button type="button" className="ext-proc-head" onClick={() => setOpen((v) => !v)}>
        <span className="ext-proc-ico">
          {hasRunning ? <Loader2 className="spin" /> : allCmd ? <Terminal /> : <Wrench />}
        </span>
        <span className="ext-proc-title">{heading}</span>
        {preview && <span className="ext-proc-preview">{preview}</span>}
        <ChevronRight className={`ext-step-caret ${open ? 'open' : ''}`} />
      </button>
      {open && (
        <div className="ext-proc-list">
          {tools.map((tool) => (
            <ProcessToolRow key={tool.id} entry={tool} />
          ))}
        </div>
      )}
    </div>
  );
}

type LogBlock =
  | { kind: 'entry'; entry: Exclude<ExtAgentEntry, { kind: 'tool' }> }
  | { kind: 'tools'; id: string; tools: Extract<ExtAgentEntry, { kind: 'tool' }>[] };

function groupLogEntries(entries: ExtAgentEntry[]): LogBlock[] {
  const blocks: LogBlock[] = [];
  for (const entry of entries) {
    if (entry.kind === 'tool') {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'tools') prev.tools.push(entry);
      else blocks.push({ kind: 'tools', id: `grp-${entry.id}`, tools: [entry] });
    } else {
      blocks.push({ kind: 'entry', entry });
    }
  }
  return blocks;
}

function ExtEntryView({ entry, running, ready }: { entry: Exclude<ExtAgentEntry, { kind: 'tool' }>; running: boolean; ready: boolean }) {
  if (entry.kind === 'user') {
    return (
      <div className="agent-msg user">
        <div className="agent-bubble-row">
          <div className="agent-bubble">{entry.text}</div>
        </div>
        {entry.selection && entry.selection.length > 0 && (
          <div className="ext-selection-note">{t('已附带 {n} 个画布节点', { n: entry.selection.length })}</div>
        )}
      </div>
    );
  }
  if (entry.kind === 'assistant') {
    if (!entry.text && !entry.error) return null;
    return (
      <div className="agent-msg assistant">
        {entry.durationMs !== undefined && entry.durationMs >= 1000 && !running && (
          <div className="ext-elapsed done">{t('已工作 {time}', { time: formatDuration(entry.durationMs) })}</div>
        )}
        {entry.text && <Markdown text={entry.text} className="agent-text" />}
        {entry.error && (
          <div className="agent-error">
            <CircleAlert /> <span>{entry.error}</span>
            {!running && ready && (
              <button className="agent-retry" onClick={() => void sendExtText(t('继续'))}>
                {t('重试')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="agent-event">
      <span>{entry.text}</span>
    </div>
  );
}

function SetupCard({ info, connecting, onClose }: { info: ExtAgentInfo; connecting: boolean; onClose: () => void }) {
  const { copied, copy } = useCopied();
  const modelValue = useExtAgent((s) => s.models[info.id] ?? '');
  return (
    <div className="ext-setup-pop">
      <div className="ext-setup-head">
        <span className="ext-setup-title">
          <AgentBrandIcon agentId={info.id} size={15} />
          {t('{name} 连接配置', { name: info.name })}
        </span>
        <button className="icon-btn small" title={t('关闭')} onClick={onClose}>
          <X />
        </button>
      </div>
      <div className="ext-setup-grid">
        <span className="ext-setup-k">{t('命令')}</span>
        <code>{info.bin}</code>
        <span className="ext-setup-k">{t('配置文件')}</span>
        <code>{info.configPath}</code>
        <span className="ext-setup-k">{t('状态')}</span>
        <span className={info.installed ? 'ext-ok-text' : 'ext-warn-text'}>
          {info.installed ? t('已安装') : t('未检测到')}
          {' · '}
          {info.mcpConfigured ? t('MCP 已接入') : info.mcpAutoInject ? t('运行时自动注入 MCP') : t('MCP 未接入')}
        </span>
      </div>
      {!info.installed && info.install && (
        <>
          <div className="agent-ext-label">{t('安装命令')}</div>
          <div className="agent-command">
            <code>{info.install}</code>
            <button className="icon-btn small" title={t('复制命令')} onClick={() => void copy(info.install, 'install')}>
              {copied === 'install' ? <CircleCheck /> : <Copy />}
            </button>
          </div>
        </>
      )}
      <div className="agent-ext-label">{t('接入 MCP')}</div>
      <div className="agent-command">
        <code>{info.mcpConnectCommand}</code>
        <button className="icon-btn small" title={t('复制命令')} onClick={() => void copy(info.mcpConnectCommand, 'mcp')}>
          {copied === 'mcp' ? <CircleCheck /> : <Copy />}
        </button>
      </div>
      {info.installed && !info.mcpConfigured && (
        <button className="btn primary small ext-connect-btn" disabled={connecting} onClick={() => void connectExtMcp(info.id)}>
          {connecting ? <Loader2 className="spin" /> : <Plug />}
          {t('一键接入 MCP')}
        </button>
      )}
      <div className="agent-ext-label">{t('模型覆盖（留空使用 CLI 默认）')}</div>
      <input
        className="ext-model-input"
        value={modelValue}
        placeholder={t('例如：claude-sonnet-4-5 / o3')}
        onChange={(e) => setExtModel(info.id, e.target.value)}
      />
    </div>
  );
}

/** Direct Orca-style chat panel for locally installed agy / Codex / Claude CLIs. */
export function Extensions() {
  const {
    agents,
    connectingMcp,
    agentId,
    mode,
    entries,
    running,
    sessions,
    sessionId,
    cliSessionId,
    draft,
    loadingView,
    historyOpen,
    setupOpen,
  } = useExtAgent();
  const projectId = useStore((s) => s.projectId);
  const selection = useStore((s) => s.selection);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [query, setQuery] = useState('');
  const setHistoryOpen = (v: boolean) => useExtAgent.setState({ historyOpen: v });
  const setSetupOpen = (v: boolean) => useExtAgent.setState({ setupOpen: v });

  useEffect(() => {
    if (!agents) void loadExtStatus(true);
  }, [agents]);

  useEffect(() => {
    if (projectId) void refreshExtAgent();
  }, [projectId, agentId]);

  useEffect(() => {
    void loadExtModels(agentId, false);
    void loadExtQuota(agentId, false);
  }, [agentId]);

  useLayoutEffect(() => {
    const el = log.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [entries, running]);

  const info = agents?.find((a) => a.id === agentId);
  const meta = AGENT_META[agentId];
  const installed = Boolean(info?.installed);
  const last = entries[entries.length - 1];
  const activeAssistant = running && last?.kind === 'assistant' ? last : undefined;
  const blocks = groupLogEntries(entries);
  const canSend = installed && Boolean(projectId) && !running && Boolean(draft.trim());
  const needle = query.trim().toLowerCase();
  const shownSessions = needle ? sessions.filter((s) => s.title.toLowerCase().includes(needle)) : sessions;

  return (
    <div className="ext-shell">
      <div className="ext-switcher-bar">
        <div className="ext-switcher" role="tablist" aria-label={t('选择外部智能体')}>
          {(['agy', 'codex', 'claude'] as ExtAgentId[]).map((id) => {
            const item = agents?.find((a) => a.id === id);
            const active = agentId === id;
            return (
              <button
                key={id}
                role="tab"
                aria-selected={active}
                className={`ext-pill ${active ? 'on' : ''}`}
                title={item?.installed ? `${AGENT_META[id].label} · ${t('已安装')}` : `${AGENT_META[id].label} · ${t('未检测到')}`}
                onClick={() => {
                  setHistoryOpen(false);
                  void selectExtAgent(id);
                }}
              >
                <span className={`ext-dot ${item?.installed ? 'ok' : ''}`} />
                <AgentBrandIcon agentId={id} size={15} />
                <span>{AGENT_META[id].label}</span>
              </button>
            );
          })}
        </div>

        {historyOpen && (
          <div className="agent-history-pop ext-pop">
            <div className="agent-history-head">
              <span>{t('{name} 历史对话', { name: meta.label })}</span>
              <button className="icon-btn small" title={t('关闭')} onClick={() => setHistoryOpen(false)}>
                <X />
              </button>
            </div>
            <div className="agent-history">
              <label className="agent-history-search">
                <Search />
                <input value={query} placeholder={t('搜索对话')} onChange={(e) => setQuery(e.target.value)} />
              </label>
              {shownSessions.length === 0 ? (
                <div className="agent-history-empty">{t('还没有历史对话。')}</div>
              ) : (
                shownSessions.map((s) => (
                  <div key={s.id} className={`agent-history-row ${s.id === sessionId ? 'on' : ''}`}>
                    <button
                      className="agent-history-open"
                      onClick={() => {
                        if (s.id === sessionId) setHistoryOpen(false);
                        else void openExtSession(s.id).then((ok) => ok && setHistoryOpen(false));
                      }}
                    >
                      <span className="agent-history-title">{s.title}</span>
                      <span className="agent-history-when">
                        {s.id === sessionId ? `${t('当前')} · ` : ''}
                        {new Date(s.updatedAt).toLocaleString(undefined, {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </button>
                    <div className="agent-history-actions">
                      <button
                        className="icon-btn small"
                        title={t('删除')}
                        disabled={running}
                        onClick={() => void deleteExtSession(s.id)}
                      >
                        <Trash2 />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {setupOpen && info && <SetupCard info={info} connecting={connectingMcp} onClose={() => setSetupOpen(false)} />}
      </div>

      {(historyOpen || setupOpen) && (
        <div
          className="agent-history-scrim"
          onClick={() => {
            setHistoryOpen(false);
            setSetupOpen(false);
          }}
        />
      )}

      {info && !info.installed && (
        <div className="ext-banner warn">
          <CircleAlert />
          <span>{t('未检测到 {bin} 命令，请先在本机安装。', { bin: info.bin })}</span>
          <button className="ext-banner-btn" onClick={() => setSetupOpen(true)}>
            {t('查看安装')}
          </button>
        </div>
      )}

      {info && info.installed && <QuotaStrip agentId={agentId} />}

      {info && info.installed && !info.mcpConfigured && (
        <div className={`ext-banner ${info.mcpAutoInject ? 'subtle' : 'warn'}`}>
          {info.mcpAutoInject ? <CircleCheck /> : <CircleAlert />}
          <span>{info.mcpAutoInject ? t('运行时自动注入 Kynflow MCP') : t('尚未接入 Kynflow MCP')}</span>
          <button className="ext-banner-btn" disabled={connectingMcp} onClick={() => void connectExtMcp(info.id)}>
            {connectingMcp ? t('接入中…') : t('一键接入')}
          </button>
        </div>
      )}

      <div
        className="agent-log"
        ref={log}
        data-scrollable
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {loadingView && !entries.length ? (
          <div className="agent-ext-loading">
            <Loader2 className="spin" /> {t('正在加载对话…')}
          </div>
        ) : !entries.length ? (
          <div className="agent-empty">
            <AgentBrandIcon agentId={agentId} size={36} className="ext-hero-icon" />
            <div className="ext-empty-sub">{meta.subtitle}</div>
            {cliSessionId && <div className="ext-session-tag">{cliSessionId.slice(0, 8)}</div>}
            {SUGGESTIONS.map((s) => (
              <button key={s} className="agent-suggest" disabled={!installed} onClick={() => useExtAgent.setState({ draft: s })}>
                {s}
              </button>
            ))}
          </div>
        ) : (
          blocks.map((b, idx) =>
            b.kind === 'tools' ? (
              <ProcessGroup
                key={b.id}
                tools={b.tools}
                active={running && idx >= blocks.length - 2}
                defaultOpen={b.tools.some((x) => x.status === 'running' || x.status === 'error')}
              />
            ) : (
              <ExtEntryView key={b.entry.id} entry={b.entry} running={running} ready={installed} />
            ),
          )
        )}
        {running && (
          <LiveElapsed startedAt={activeAssistant?.startedAt ?? last?.at ?? Date.now()} label="working" />
        )}
      </div>

      <div className={`agent-input ${mode === 'plan' ? 'plan' : ''}`}>
        {selection.length > 0 && <Attached ids={selection} />}
        <textarea
          value={draft}
          rows={3}
          disabled={!installed}
          placeholder={
            !installed
              ? t('请先安装 {bin} CLI', { bin: meta.label })
              : mode === 'plan'
                ? t('计划模式：只分析不修改')
                : t('直接发消息给 {name}…', { name: meta.label })
          }
          onChange={(e) => useExtAgent.setState({ draft: e.target.value })}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (canSend) void sendExt();
            }
          }}
        />
        <div className="agent-input-bar ext-input-bar">
          <div className="ext-input-left">
            <ModelPicker agentId={agentId} />
            <span className="agent-tune">
              <Dropdown
                wide
                value={mode}
                options={[
                  { value: 'auto', label: t('自动'), desc: t('自动评估并执行操作') },
                  { value: 'acceptEdits', label: t('自动编辑'), desc: t('允许编辑文件与画布') },
                  { value: 'plan', label: t('只读计划'), desc: t('只读取分析，不执行修改') },
                  { value: 'bypass', label: t('跳过审批'), desc: t('跳过 CLI 权限确认（谨慎使用）') },
                ]}
                onChange={(v) => setExtMode(v as ExtAgentMode)}
              />
            </span>
          </div>
          <div className="ext-input-right">
            {running ? (
              <button className="btn ghost small" onClick={() => void abortExt()}>
                <Square /> {t('停止')}
              </button>
            ) : (
              <button className="btn primary small" disabled={!canSend} onClick={() => void sendExt()}>
                <ArrowUp /> {t('发送')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
