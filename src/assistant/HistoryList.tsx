import { Pencil, Search, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { AgentSessionInfo } from '../../shared/types';
import { t } from '../i18n';
import { deleteSession, renameSession } from './store';

/** The board's past conversations, shown inside the assistant panel: open, rename, search or delete one. */
export function HistoryList({
  sessions,
  current,
  running,
  onClose,
  onOpen,
}: {
  sessions: AgentSessionInfo[];
  current: string;
  running: boolean;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const needle = query.trim().toLowerCase();
  const shown = needle ? sessions.filter((s) => s.title.toLowerCase().includes(needle)) : sessions;

  const save = async (id: string) => {
    if (!draft.trim()) return;
    setBusy(true);
    if (await renameSession(id, draft)) setEditing('');
    setBusy(false);
  };

  const remove = async (id: string) => {
    setBusy(true);
    await deleteSession(id);
    setBusy(false);
  };

  return (
    <div className="agent-history">
      <label className="agent-history-search">
        <Search />
        <input value={query} placeholder={t('搜索对话')} onChange={(e) => setQuery(e.target.value)} />
      </label>
      {shown.length === 0 ? (
        <div className="agent-history-empty">
          {needle ? t('没有匹配的对话') : t('还没有历史对话。开始新对话后，这里会保留之前的对话。')}
        </div>
      ) : (
        shown.map((session) => (
          <div key={session.id} className={`agent-history-row ${session.id === current ? 'on' : ''}`}>
            {editing === session.id ? (
              <input
                className="agent-history-rename"
                autoFocus
                value={draft}
                title={t('回车保存，Esc 取消')}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void save(session.id);
                  if (e.key === 'Escape') setEditing('');
                }}
              />
            ) : (
              <button
                className="agent-history-open"
                onClick={() => (session.id === current ? onClose() : onOpen(session.id))}
              >
                <span className="agent-history-title">{session.title}</span>
                <span className="agent-history-when">
                  {session.id === current ? `${t('当前')} · ` : ''}
                  {new Date(session.updatedAt).toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </button>
            )}
            <div className="agent-history-actions">
              <button
                className="icon-btn small"
                title={t('重命名')}
                disabled={busy || running}
                onClick={() => {
                  setEditing(session.id);
                  setDraft(session.title);
                }}
              >
                <Pencil />
              </button>
              <button
                className="icon-btn small"
                title={t('删除')}
                disabled={busy || running}
                onClick={() => void remove(session.id)}
              >
                <Trash2 />
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
