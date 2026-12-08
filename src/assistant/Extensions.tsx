import { Bot, Brain, ChevronDown, CircleCheck, Copy, Loader2, Puzzle, RefreshCw, Sparkles, Terminal } from 'lucide-react';
import { useState } from 'react';
import type { AgentExtension } from '../../shared/types';
import { t } from '../i18n';
import { toast } from '../store';
import { loadExtensions, useAgent } from './store';

/** Copies text and flashes the button that did it. */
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

interface ExtInfo {
  name: string;
  description: string;
  icon: typeof Bot;
}

const EXT_INFO: Record<string, ExtInfo> = {
  claude: {
    name: 'Claude Code',
    description: t('Anthropic 的命令行助手，通过 MCP 读取画布并生成内容。'),
    icon: Sparkles,
  },
  codex: {
    name: 'Codex',
    description: t('OpenAI 的命令行助手，通过 MCP 在画布上生成和整理素材。'),
    icon: Terminal,
  },
  gemini: {
    name: 'Gemini CLI',
    description: t('Google 的命令行助手，配置后可通过 MCP 操作画布。'),
    icon: Brain,
  },
  cursor: {
    name: 'Cursor',
    description: t('把 Kynflow 的 MCP 服务加进 Cursor 配置，就能在编辑器里直接操作画布。'),
    icon: Bot,
  },
};

/** One outside assistant: what it is, whether this machine has it, and how to connect it. */
function ExtensionCard({ ext }: { ext: AgentExtension }) {
  const info = EXT_INFO[ext.id] ?? { name: ext.id, description: '', icon: Bot };
  const Icon = info.icon;
  const { copied, copy } = useCopied();
  // Already connected assistants stay quiet; the rest open with the setup steps.
  const [open, setOpen] = useState(!ext.mcpConfigured);
  return (
    <div className="agent-ext">
      <div className="agent-ext-top">
        <span className="agent-ext-icon">
          <Icon />
        </span>
        <div className="agent-ext-name">
          <strong>{info.name}</strong>
          <small>{ext.bin}</small>
        </div>
        <div className="agent-ext-badges">
          <span className={ext.installed ? 'ok' : ''}>{ext.installed ? t('已安装') : t('未检测到')}</span>
          {ext.mcpConfigured && <span className="ok">{t('已接入')}</span>}
        </div>
      </div>
      <p className="agent-ext-desc">{info.description}</p>
      {open && (
        <>
          <div className="agent-ext-meta">
            <span>{t('配置文件')}</span>
            <code>{ext.configPath}</code>
          </div>
          {!ext.installed && ext.install && (
            <>
              <div className="agent-ext-label">{t('安装')}</div>
              <div className="agent-command">
                <code>{ext.install}</code>
                <button className="icon-btn small" title={t('复制命令')} onClick={() => void copy(ext.install, 'install')}>
                  {copied === 'install' ? <CircleCheck /> : <Copy />}
                </button>
              </div>
            </>
          )}
          <div className="agent-ext-label">{ext.connectKind === 'json' ? t('写入配置文件') : t('接入')}</div>
          <div className="agent-command">
            <code>{ext.connect}</code>
            <button className="icon-btn small" title={t('复制命令')} onClick={() => void copy(ext.connect, 'connect')}>
              {copied === 'connect' ? <CircleCheck /> : <Copy />}
            </button>
          </div>
        </>
      )}
      <div className="agent-ext-foot">
        {ext.mcpConfigured ? (
          <div className="agent-ext-ok">
            <CircleCheck /> {t('这个助手已经配置好 Kynflow。')}
          </div>
        ) : (
          <span />
        )}
        <button className="agent-ext-toggle" onClick={() => setOpen((v) => !v)}>
          {open ? t('收起配置') : t('查看配置')}
          <ChevronDown className={open ? 'open' : ''} />
        </button>
      </div>
    </div>
  );
}

/** Extension list: outside assistants detected on this machine. */
export function Extensions() {
  const extensions = useAgent((s) => s.extensions);
  const loading = useAgent((s) => s.extensionsLoading);
  return (
    <div className="agent-source-body" data-scrollable>
      <div className="agent-ext-head">
        <div className="agent-source-title">
          <Puzzle /> {t('助手扩展')}
        </div>
        <button className="icon-btn small" title={t('重新检测')} onClick={() => void loadExtensions()} disabled={loading}>
          <RefreshCw className={loading ? 'spin' : ''} />
        </button>
      </div>
      <p className="agent-source-note">{t('安装下面任意一个助手，它就能通过 MCP 直接操作当前画布。')}</p>
      {loading && !extensions ? (
        <div className="agent-ext-loading">
          <Loader2 className="spin" /> {t('正在检测本机环境…')}
        </div>
      ) : (
        (extensions ?? []).map((ext) => <ExtensionCard key={ext.id} ext={ext} />)
      )}
    </div>
  );
}
