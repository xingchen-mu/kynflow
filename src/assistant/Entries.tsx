import { Bell, Box, CircleAlert, CircleCheck, FileText, FoldVertical, Hourglass, Loader2, MessageSquareText, Music, RotateCcw, StickyNote, X } from 'lucide-react';
import { useState } from 'react';
import { redoneVersion } from '../../shared/frames';
import { boundsOf } from '../../shared/geometry';
import { thumbUrl } from '../../shared/media';
import type { AgentEntry, AgentQuestion } from '../../shared/types';
import { kindLabel } from '../canvas/items';
import { ensureVisible } from '../canvas/view';
import { Markdown } from '../components/Markdown';
import { t } from '../i18n';
import { api } from '../lib/api';
import { select, toast, useStore } from '../store';
import { QuestionCard } from './Question';
import { answerQuestion, rewind, sendText, useAgent } from './store';

function focusItems(ids: string[]) {
  const items = useStore.getState().items.filter((i) => ids.includes(i.id));
  const bounds = boundsOf(items);
  if (!bounds) return toast(t('这些节点已经不在画布上了'), 'info');
  select(items.map((i) => i.id));
  ensureVisible(bounds);
}

function ItemChip({ id }: { id: string }) {
  const item = useStore((s) => s.items.find((i) => i.id === id));
  if (!item) return <span className="agent-chip gone" title={t('已不在画布上')} />;
  const media = item.asset;
  return (
    <button className="agent-chip" title={item.name ?? t('在画布上查看')} onClick={() => focusItems([id])}>
      {media ? (
        media.kind === 'image' || media.kind === 'video' ? (
          <img src={thumbUrl(media.url)} alt="" />
        ) : media.kind === 'audio' ? (
          <Music />
        ) : media.kind === 'model3d' ? (
          <Box />
        ) : (
          <FileText />
        )
      ) : item.kind === 'text' ? (
        <StickyNote />
      ) : item.kind === 'prompt' ? (
        <MessageSquareText />
      ) : item.error ? (
        <CircleAlert className="bad" />
      ) : (
        <Loader2 className="spin" />
      )}
    </button>
  );
}

/** A selected item the message will carry: click it to find it on the board, × to leave it out. */
function AttachedChip({ id }: { id: string }) {
  const item = useStore((s) => s.items.find((i) => i.id === id));
  if (!item) return null;
  const media = item.asset;
  const kind = item.kind === 'text' ? t('文本') : item.kind === 'prompt' ? t('提示词') : kindLabel(item.kind);
  const textual = item.kind === 'text' || item.kind === 'prompt';
  return (
    <span className="agent-attached-chip">
      <button className={`agent-chip ${textual ? 'agent-chip-note' : ''}`} title={item.name ? `${kind} · ${item.name}` : kind} onClick={() => ensureVisible(item)}>
        {media ? (
          media.kind === 'image' || media.kind === 'video' ? (
            <img src={thumbUrl(media.url)} alt="" />
          ) : media.kind === 'audio' ? (
            <Music />
          ) : media.kind === 'model3d' ? (
            <Box />
          ) : (
            <FileText />
          )
        ) : item.kind === 'text' ? (
          <>
            <StickyNote />
            <span>{item.name || kind}</span>
          </>
        ) : item.kind === 'prompt' ? (
          <>
            <MessageSquareText />
            <span>{item.name || kind}</span>
          </>
        ) : item.error ? (
          <CircleAlert className="bad" />
        ) : (
          <Loader2 className="spin" />
        )}
      </button>
      <button className="agent-attached-remove" title={t('不带这个节点')} onClick={() => select([id], 'toggle')}>
        <X />
      </button>
    </span>
  );
}

/** What the message will carry: the items selected on the board, shown above the input. */
export function Attached({ ids }: { ids: string[] }) {
  return (
    <div className="agent-attached">
      <div className="agent-attached-head">
        <span>{t('会带上选中的 {n} 个节点', { n: ids.length })}</span>
        <button onClick={() => select([])}>{t('都不带')}</button>
      </div>
      <div className="agent-chips">
        {ids.slice(0, 12).map((id) => (
          <AttachedChip key={id} id={id} />
        ))}
        {ids.length > 12 && <span className="agent-chip more">+{ids.length - 12}</span>}
      </div>
    </div>
  );
}

function Chips({ ids }: { ids: string[] }) {
  return (
    <div className="agent-chips">
      {ids.slice(0, 12).map((id) => (
        <ItemChip key={id} id={id} />
      ))}
      {ids.length > 12 && (
        <button className="agent-chip more" onClick={() => focusItems(ids)}>
          +{ids.length - 12}
        </button>
      )}
    </div>
  );
}

export function Entry({ entry }: { entry: AgentEntry }) {
  const running = useAgent((s) => s.running);
  const ready = useAgent((s) => Boolean(s.status?.ready));
  if (entry.kind === 'user') {
    return (
      <div className="agent-msg user">
        <div className="agent-bubble-row">
          {entry.rewind && (
            <button className="icon-btn small agent-rewind" disabled={running} title={t('回到这里：画布和对话都恢复到发这条消息之前，消息回到输入框里可以改了再发')} onClick={() => void rewind(entry.id)}>
              <RotateCcw />
            </button>
          )}
          <div className="agent-bubble">{entry.text}</div>
        </div>
        {entry.selection && <Chips ids={entry.selection} />}
      </div>
    );
  }
  if (entry.kind === 'assistant') {
    return (
      <div className="agent-msg assistant">
        {entry.text && <Markdown text={entry.text} className="agent-text" />}
        {entry.error && (
          <div className="agent-error">
            <CircleAlert /> {entry.error}
            {!running && ready && (
              <button className="agent-retry" title={t('接着上一步继续，不用重新说一遍')} onClick={() => void sendText(t('继续'))}>
                {t('重试')}
              </button>
            )}
          </div>
        )}
      </div>
    );
  }
  if (entry.kind === 'event' && entry.detail) {
    return (
      <details className="agent-event agent-summary">
        <summary>
          <FoldVertical /> <span>{entry.text}</span>
        </summary>
        <Markdown text={entry.detail} className="agent-text" />
      </details>
    );
  }
  if (entry.kind === 'event') {
    return (
      <div className="agent-event">
        <Bell /> <span>{entry.text}</span>
      </div>
    );
  }
  return (
    <div className={`agent-tool ${entry.status}`}>
      <span className="agent-tool-icon">
        {entry.status === 'running' ? (
          <Loader2 className="spin" />
        ) : entry.status === 'done' ? (
          <CircleCheck />
        ) : entry.status === 'waiting' ? (
          <Hourglass />
        ) : (
          <CircleAlert />
        )}
      </span>
      <div className="agent-tool-main">
        <div className="agent-tool-line" title={entry.summary}>
          <b>{entry.label}</b>
          {entry.summary && <span>{entry.summary}</span>}
        </div>
        {entry.items && <Chips ids={entry.items} />}
        {entry.status === 'waiting' && entry.approval && <Approval id={entry.id} approval={entry.approval} />}
        {entry.question && <QuestionCard question={entry.question as AgentQuestion} onAnswer={(answer) => answerQuestion(entry.id, answer)} />}
      </div>
    </div>
  );
}

/** Work the agent holds until the user agrees, e.g. a batch of long video generations. */
function Approval({ id, approval }: { id: string; approval: NonNullable<Extract<AgentEntry, { kind: 'tool' }>['approval']> }) {
  const [busy, setBusy] = useState(false);
  // The prompts as the user is editing them.
  const [prompts, setPrompts] = useState(() => approval.prompts?.map((p) => p.text) ?? []);
  const items = useStore((s) => s.items);
  // What will be submitted: a keyframe redone after the card was made replaces its old version.
  const frames = approval.frames?.map((id) => {
    const frame = items.find((i) => i.id === id);
    return (frame && approval.since !== undefined ? redoneVersion(items, frame, approval.since, (i) => Boolean(i.asset))?.id : undefined) ?? id;
  });
  const redone = frames?.filter((f, i) => f !== approval.frames![i]).length ?? 0;
  const answer = async (ok: boolean) => {
    const { projectId } = useAgent.getState();
    if (!projectId) return;
    setBusy(true);
    try {
      await api.approveAgent(projectId, id, ok, ok && approval.prompts ? prompts : undefined);
    } catch (err) {
      toast((err as Error).message, 'error');
      setBusy(false);
    }
  };
  return (
    <div className="agent-approval">
      <b>{approval.title}</b>
      {approval.detail && <span>{approval.detail}</span>}
      {approval.body && <Markdown text={approval.body} className="agent-text agent-plan" />}
      {approval.prompts?.map((p, i) => (
        <div key={i} className="agent-prompt">
          <div className="agent-prompt-head">
            <b>{p.label || t('第 {n} 条', { n: i + 1 })}</b>
            {prompts[i] !== p.text && <span className="agent-prompt-edited">{t('已修改')}</span>}
          </div>
          {p.refs && p.refs.length > 0 && <Chips ids={p.refs} />}
          <textarea
            value={prompts[i] ?? ''}
            disabled={busy}
            rows={Math.min(10, Math.max(3, Math.ceil((prompts[i] ?? '').length / 48)))}
            onChange={(e) => setPrompts((all) => all.map((x, j) => (j === i ? e.target.value : x)))}
          />
        </div>
      ))}
      {frames && <Chips ids={frames} />}
      {redone > 0 && <span>{t('{n} 段的首帧用的是确认卡之后重做的版本', { n: redone })}</span>}
      <div className="agent-approval-bar">
        <button className="btn ghost small" disabled={busy} onClick={() => void answer(false)}>
          {approval.reject ?? t('不要')}
        </button>
        <button className="btn primary small" disabled={busy} onClick={() => void answer(true)}>
          {approval.confirm ?? t('开始')}
        </button>
      </div>
    </div>
  );
}
