import { Loader2 } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { LANGS, type Lang } from '../../shared/i18n';
import type { ModelInstallInfo, ModelSource, Settings } from '../../shared/types';
import { refreshAgent } from '../assistant/AgentPanel';
import { openDownloads } from '../models/actions';
import { SourcePicker } from '../models/DownloadsModal';
import { api } from '../lib/api';
import { setComposer, toast, useStore } from '../store';

const DEEPSEEK_URL = 'https://api.deepseek.com';
const AGENT_PRESETS = ['deepseek-flash', 'deepseek-v4-pro'];
import { lang, rememberLang, rich, t } from '../i18n';
import { Modal } from '../components/Modal';

const close = () => useStore.setState({ modal: null });

interface SavedAgentSnapshot {
  model: string;
  baseUrl: string;
  contextWindow: string;
  reasoning: boolean;
  vision: boolean;
  embeddingModel: string;
  embeddingBaseUrl: string;
  auxModel: string;
  auxBaseUrl: string;
  auxVision: boolean;
}

const EMPTY_AGENT: SavedAgentSnapshot = {
  model: '',
  baseUrl: '',
  contextWindow: '',
  reasoning: false,
  vision: true,
  embeddingModel: '',
  embeddingBaseUrl: '',
  auxModel: '',
  auxBaseUrl: '',
  auxVision: true,
};

export function SettingsModal() {
  const workflows = useStore((s) => s.workflows);
  const [url, setUrl] = useState('');
  const [saved, setSaved] = useState('');
  const [commercial, setCommercial] = useState(false);
  const [agentModel, setAgentModel] = useState('');
  const [agentBaseUrl, setAgentBaseUrl] = useState('');
  const [agentApiKey, setAgentApiKey] = useState('');
  const [agentKeyConfigured, setAgentKeyConfigured] = useState(false);
  const [agentContextWindow, setAgentContextWindow] = useState('');
  const [agentReasoning, setAgentReasoning] = useState(false);
  const [agentVision, setAgentVision] = useState(true);
  const [agentEmbeddingModel, setAgentEmbeddingModel] = useState('');
  const [agentEmbeddingBaseUrl, setAgentEmbeddingBaseUrl] = useState('');
  const [agentEmbeddingApiKey, setAgentEmbeddingApiKey] = useState('');
  const [agentEmbeddingKeyConfigured, setAgentEmbeddingKeyConfigured] = useState(false);
  const [embeddingOpen, setEmbeddingOpen] = useState(false);
  const [agentAuxModel, setAgentAuxModel] = useState('');
  const [agentAuxBaseUrl, setAgentAuxBaseUrl] = useState('');
  const [agentAuxApiKey, setAgentAuxApiKey] = useState('');
  const [agentAuxKeyConfigured, setAgentAuxKeyConfigured] = useState(false);
  const [agentAuxVision, setAgentAuxVision] = useState(true);
  const [auxOpen, setAuxOpen] = useState(false);
  const savedAgentRef = useRef<SavedAgentSnapshot>(EMPTY_AGENT);
  const savingAgentRef = useRef(false);
  const [busy, setBusy] = useState<'test' | 'save' | 'license' | 'agent' | 'models' | null>(null);
  const [install, setInstall] = useState<ModelInstallInfo | null>(null);
  const [modelSource, setModelSource] = useState<ModelSource>('auto');
  const [modelEndpoint, setModelEndpoint] = useState('');
  const [hfToken, setHfToken] = useState('');
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const showAgent = (s: Settings) => {
    const model = s.agentModel ?? '';
    const baseUrl = s.agentBaseUrl ?? '';
    const contextWindow = s.agentContextWindow ? String(s.agentContextWindow) : '';
    const reasoning = Boolean(s.agentReasoning);
    const vision = s.agentVision !== false;
    const embeddingModel = s.agentEmbeddingModel ?? '';
    const embeddingBaseUrl = s.agentEmbeddingBaseUrl ?? '';
    const auxModel = s.agentAuxModel ?? '';
    const auxBaseUrl = s.agentAuxBaseUrl ?? '';
    const auxVision = s.agentAuxVision !== false;
    setAgentModel(model);
    setAgentBaseUrl(baseUrl);
    setAgentKeyConfigured(Boolean(s.agentApiKeyConfigured));
    setAgentContextWindow(contextWindow);
    setAgentReasoning(reasoning);
    setAgentVision(vision);
    setAgentEmbeddingModel(embeddingModel);
    setAgentEmbeddingBaseUrl(embeddingBaseUrl);
    setAgentEmbeddingKeyConfigured(Boolean(s.agentEmbeddingApiKeyConfigured));
    setAgentAuxModel(auxModel);
    setAgentAuxBaseUrl(auxBaseUrl);
    setAgentAuxKeyConfigured(Boolean(s.agentAuxApiKeyConfigured));
    setAgentAuxVision(auxVision);
    if (embeddingModel || embeddingBaseUrl || s.agentEmbeddingApiKeyConfigured) setEmbeddingOpen(true);
    if (auxModel || auxBaseUrl || s.agentAuxApiKeyConfigured || s.agentAuxVision === false) setAuxOpen(true);
    savedAgentRef.current = { model, baseUrl, contextWindow, reasoning, vision, embeddingModel, embeddingBaseUrl, auxModel, auxBaseUrl, auxVision };
  };

  useEffect(() => {
    void api.settings().then((s) => {
      setUrl(s.comfyUrl);
      setSaved(s.comfyUrl);
      setCommercial(Boolean(s.commercialOnly));
      showAgent(s);
    });
    void loadInstall();
  }, []);

  const loadInstall = async () => {
    try {
      const info = await api.modelInstall();
      setInstall(info);
      setModelSource(info.source);
      setModelEndpoint(info.endpoint ?? '');
    } catch {
      /* server offline */
    }
  };

  const saveModels = async (patch: { modelSource?: ModelSource; modelEndpoint?: string; hfToken?: string; clearHfToken?: boolean }) => {
    setBusy('models');
    try {
      await api.saveSettings(patch);
      setHfToken('');
      await loadInstall();
      toast(t('下载设置已保存'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };
  const pickSource = (source: ModelSource) => {
    setModelSource(source);
    // A custom endpoint is saved with its address below.
    if (source !== 'custom') void saveModels({ modelSource: source });
  };

  const switchCommercial = async (on: boolean) => {
    setBusy('license');
    setCommercial(on);
    try {
      const r = await api.saveSettings({ commercialOnly: on });
      useStore.setState({ caps: r.capabilities, comfyOnline: r.capabilities.comfyOnline });
      setCommercial(Boolean(r.settings.commercialOnly));
      // Research-only Qwen-Image 2.1 is off now: start new images with Z-Image Turbo instead.
      if (on && useStore.getState().composer.imageModel === 'qwen') setComposer({ imageModel: 'zimage' });
      toast(on ? t('已开启：不能商用的模型已停用') : t('已关闭：所有模型都可以用，许可证由你自己负责'), 'success');
    } catch (err) {
      setCommercial(!on);
      toast((err as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    try {
      const r = await api.testComfy(url);
      setResult(r.ok ? { ok: true, text: t('连接成功 · ComfyUI {version} · {gpu}', { version: r.version ?? '', gpu: r.gpu ?? '' }) } : { ok: false, text: r.error ?? t('连接失败') });
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    setBusy('save');
    try {
      const r = await api.saveSettings({ comfyUrl: url });
      useStore.setState({ caps: r.capabilities, comfyOnline: r.capabilities.comfyOnline });
      setUrl(r.settings.comfyUrl);
      setSaved(r.settings.comfyUrl);
      setResult(r.capabilities.comfyOnline ? { ok: true, text: t('已保存并连接') } : { ok: false, text: t('已保存，但现在连不上这个地址') });
    } catch (err) {
      setResult({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };

  const switchLang = async (next: Lang) => {
    rememberLang(next);
    await api.saveSettings({ language: next }).catch(() => {});
    location.reload();
  };

  const restoreAgent = () => {
    const snap = savedAgentRef.current;
    setAgentModel(snap.model);
    setAgentBaseUrl(snap.baseUrl);
    setAgentContextWindow(snap.contextWindow);
    setAgentReasoning(snap.reasoning);
    setAgentVision(snap.vision);
    setAgentEmbeddingModel(snap.embeddingModel);
    setAgentEmbeddingBaseUrl(snap.embeddingBaseUrl);
    setAgentAuxModel(snap.auxModel);
    setAgentAuxBaseUrl(snap.auxBaseUrl);
    setAgentAuxVision(snap.auxVision);
  };
  const blurOnEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
  };

  /** Changes apply as soon as they are made; a text field saves when it loses focus and actually changed. */
  const saveAgent = async (patch: Parameters<typeof api.saveSettings>[0]) => {
    if (savingAgentRef.current) return;
    savingAgentRef.current = true;
    setBusy('agent');
    try {
      const r = await api.saveSettings(patch);
      showAgent(r.settings);
      if (patch.agentApiKey !== undefined || patch.clearAgentApiKey) setAgentApiKey('');
      if (patch.agentEmbeddingApiKey !== undefined || patch.clearAgentEmbeddingApiKey) setAgentEmbeddingApiKey('');
      if (patch.agentAuxApiKey !== undefined || patch.clearAgentAuxApiKey) setAgentAuxApiKey('');
      void refreshAgent();
    } catch (err) {
      restoreAgent();
      toast((err as Error).message, 'error');
    } finally {
      savingAgentRef.current = false;
      setBusy(null);
    }
  };
  const pickAgentPreset = (id: string) => {
    if (savingAgentRef.current) return;
    const nextBase = agentBaseUrl.trim() || DEEPSEEK_URL;
    setAgentModel(id);
    setAgentBaseUrl(nextBase);
    setAgentReasoning(true);
    void saveAgent({ agentModel: id, agentBaseUrl: nextBase, agentReasoning: true });
  };
  const commitAgentBase = () => {
    const next = agentBaseUrl.trim();
    setAgentBaseUrl(next);
    if (next === savedAgentRef.current.baseUrl) return;
    void saveAgent({ agentBaseUrl: next });
  };
  const commitAgentKey = () => {
    const next = agentApiKey.trim();
    if (!next) return;
    void saveAgent({ agentApiKey: next });
  };
  const commitAgentModel = () => {
    const next = agentModel.trim();
    setAgentModel(next);
    if (next === savedAgentRef.current.model) return;
    void saveAgent({ agentModel: next });
  };
  const commitContextWindow = () => {
    const next = agentContextWindow.trim();
    setAgentContextWindow(next);
    if (next === savedAgentRef.current.contextWindow) return;
    if (!next) {
      void saveAgent({ agentContextWindow: null });
      return;
    }
    const n = Number(next);
    if (!Number.isInteger(n) || n < 16_000 || n > 10_000_000) {
      toast(t('上下文长度要填 {min}–{max} 之间的整数（单位 token）', { min: 16_000, max: 10_000_000 }), 'error');
      setAgentContextWindow(savedAgentRef.current.contextWindow);
      return;
    }
    void saveAgent({ agentContextWindow: n });
  };
  const switchReasoning = (on: boolean) => {
    if (savingAgentRef.current) return;
    if (on === savedAgentRef.current.reasoning) {
      setAgentReasoning(on);
      return;
    }
    setAgentReasoning(on);
    void saveAgent({ agentReasoning: on });
  };
  const switchVision = (on: boolean) => {
    if (savingAgentRef.current) return;
    if (on === savedAgentRef.current.vision) {
      setAgentVision(on);
      return;
    }
    setAgentVision(on);
    void saveAgent({ agentVision: on });
  };
  const commitEmbeddingModel = () => {
    const next = agentEmbeddingModel.trim();
    setAgentEmbeddingModel(next);
    if (next === savedAgentRef.current.embeddingModel) return;
    void saveAgent({ agentEmbeddingModel: next });
  };
  const commitEmbeddingBase = () => {
    const next = agentEmbeddingBaseUrl.trim();
    setAgentEmbeddingBaseUrl(next);
    if (next === savedAgentRef.current.embeddingBaseUrl) return;
    void saveAgent({ agentEmbeddingBaseUrl: next });
  };
  const commitEmbeddingKey = () => {
    const next = agentEmbeddingApiKey.trim();
    if (!next) return;
    void saveAgent({ agentEmbeddingApiKey: next });
  };
  const commitAuxModel = () => {
    const next = agentAuxModel.trim();
    setAgentAuxModel(next);
    if (next === savedAgentRef.current.auxModel) return;
    void saveAgent({ agentAuxModel: next });
  };
  const commitAuxBase = () => {
    const next = agentAuxBaseUrl.trim();
    setAgentAuxBaseUrl(next);
    if (next === savedAgentRef.current.auxBaseUrl) return;
    void saveAgent({ agentAuxBaseUrl: next });
  };
  const commitAuxKey = () => {
    const next = agentAuxApiKey.trim();
    if (!next) return;
    void saveAgent({ agentAuxApiKey: next });
  };
  const switchAuxVision = (on: boolean) => {
    if (savingAgentRef.current) return;
    if (on === savedAgentRef.current.auxVision) {
      setAgentAuxVision(on);
      return;
    }
    setAgentAuxVision(on);
    void saveAgent({ agentAuxVision: on });
  };

  return (
    <Modal title={t('设置')} onClose={close}>
      <section className="m-section">
        <div className="m-label">{t('界面语言')}</div>
        <div className="seg">
          {LANGS.map((l) => (
            <button key={l.id} className={l.id === lang ? 'on' : ''} onClick={() => l.id !== lang && void switchLang(l.id)}>
              {l.name}
            </button>
          ))}
        </div>
      </section>

      <section className="m-section">
        <div className="m-label">{t('ComfyUI 地址')}</div>
        <div className="m-row">
          <input
            className="m-input"
            value={url}
            placeholder="http://127.0.0.1:8188"
            spellCheck={false}
            onChange={(e) => {
              setUrl(e.target.value);
              setResult(null);
            }}
            onKeyDown={(e) => e.key === 'Enter' && void save()}
          />
          <button className="btn ghost" onClick={() => void test()} disabled={!url.trim() || busy !== null}>
            {busy === 'test' ? <Loader2 className="spin" /> : null}{t('测试')}
          </button>
          <button className="btn primary" onClick={() => void save()} disabled={!url.trim() || busy !== null || url === saved}>
            {busy === 'save' ? <Loader2 className="spin" /> : null}{t('保存')}
          </button>
        </div>
        {result && <div className={`m-result ${result.ok ? 'ok' : 'bad'}`}>{result.text}</div>}
        <div className="m-help">
          {rich(t('ComfyUI 在本机：填 {0}。在局域网或服务器上：ComfyUI 启动时加 {1} 后填它的地址，或者用 SSH 隧道把端口转到本机（在 {2} 里设置 {3}，{4} 会自动建隧道）。'), [
            <code>http://127.0.0.1:8188</code>,
            <code>--listen</code>,
            <code>.env</code>,
            <code>SSH_HOST</code>,
            <code>npm run dev</code>,
          ])}
        </div>
      </section>

      <section className="m-section">
        <div className="m-label">{t('Agent')}</div>
        <div className="cfg">
          <label className="cfg-row">
            <span className="cfg-key">{t('Base URL')}</span>
            <input
              className="cfg-input"
              value={agentBaseUrl}
              placeholder={t('例如 {url}（内置模型可留空）', { url: DEEPSEEK_URL })}
              spellCheck={false}
              disabled={busy === 'agent'}
              onChange={(e) => setAgentBaseUrl(e.target.value)}
              onBlur={commitAgentBase}
              onKeyDown={blurOnEnter}
            />
          </label>
          <label className="cfg-row">
            <span className="cfg-key">{t('API key')}</span>
            <input
              className="cfg-input"
              type="password"
              value={agentApiKey}
              placeholder={agentKeyConfigured ? t('已配置，留空保持不变') : 'sk-…'}
              autoComplete="off"
              disabled={busy === 'agent'}
              onChange={(e) => setAgentApiKey(e.target.value)}
              onBlur={commitAgentKey}
              onKeyDown={blurOnEnter}
            />
            {agentKeyConfigured && <button className="cfg-clear" disabled={busy === 'agent'} onClick={() => void saveAgent({ clearAgentApiKey: true })}>{t('清除')}</button>}
          </label>
          <label className="cfg-row">
            <span className="cfg-key">{t('模型')}</span>
            <input
              className="cfg-input"
              value={agentModel}
              placeholder="deepseek/deepseek-flash"
              spellCheck={false}
              disabled={busy === 'agent'}
              onChange={(e) => setAgentModel(e.target.value)}
              onBlur={commitAgentModel}
              onKeyDown={blurOnEnter}
            />
          </label>
          <div className="cfg-presets">
            <span className="cfg-preset-label">{t('常用预设')}</span>
            {AGENT_PRESETS.map((m) => (
              <button
                key={m}
                type="button"
                className={`chip ${agentModel === m ? 'on' : ''}`}
                disabled={busy === 'agent'}
                onClick={() => pickAgentPreset(m)}
              >
                {m}
              </button>
            ))}
          </div>
          <label className="cfg-row">
            <span className="cfg-key">{t('上下文长度')}</span>
            <input
              className="cfg-input"
              value={agentContextWindow}
              placeholder="128000"
              inputMode="numeric"
              spellCheck={false}
              disabled={busy === 'agent'}
              onChange={(e) => setAgentContextWindow(e.target.value)}
              onBlur={commitContextWindow}
              onKeyDown={blurOnEnter}
            />
          </label>
          <label className="cfg-row">
            <span className="cfg-key">{t('推理模式')}</span>
            <span className="m-check">
              <input
                type="checkbox"
                checked={agentReasoning}
                disabled={busy === 'agent'}
                onChange={(e) => switchReasoning(e.target.checked)}
              />
              <span>{t('模型支持思考等级')}</span>
            </span>
          </label>
          <label className="cfg-row">
            <span className="cfg-key">{t('视觉输入')}</span>
            <span className="m-check">
              <input
                type="checkbox"
                checked={agentVision}
                disabled={busy === 'agent'}
                onChange={(e) => switchVision(e.target.checked)}
              />
              <span>{t('模型支持查看图片')}</span>
            </span>
          </label>
        </div>
        <details className="cfg-more" open={auxOpen} onToggle={(e) => setAuxOpen(e.currentTarget.open)}>
          <summary>{t('辅助与审查模型（可选）')}</summary>
          <div className="cfg">
            <label className="cfg-row">
              <span className="cfg-key">{t('辅助模型')}</span>
              <input
                className="cfg-input"
                value={agentAuxModel}
                placeholder={t('例如 gpt-4o-mini（留空则由主模型承担审查与摘要）')}
                spellCheck={false}
                disabled={busy === 'agent'}
                onChange={(e) => setAgentAuxModel(e.target.value)}
                onBlur={commitAuxModel}
                onKeyDown={blurOnEnter}
              />
            </label>
            <label className="cfg-row">
              <span className="cfg-key">{t('辅助 URL')}</span>
              <input
                className="cfg-input"
                value={agentAuxBaseUrl}
                placeholder={t('留空则复用上方 Base URL')}
                spellCheck={false}
                disabled={busy === 'agent'}
                onChange={(e) => setAgentAuxBaseUrl(e.target.value)}
                onBlur={commitAuxBase}
                onKeyDown={blurOnEnter}
              />
            </label>
            <label className="cfg-row">
              <span className="cfg-key">{t('辅助 Key')}</span>
              <input
                className="cfg-input"
                type="password"
                value={agentAuxApiKey}
                placeholder={agentAuxKeyConfigured ? t('已配置，留空保持不变') : t('留空则同源时复用上方 API key')}
                autoComplete="off"
                disabled={busy === 'agent'}
                onChange={(e) => setAgentAuxApiKey(e.target.value)}
                onBlur={commitAuxKey}
                onKeyDown={blurOnEnter}
              />
              {agentAuxKeyConfigured && (
                <button className="cfg-clear" disabled={busy === 'agent'} onClick={() => void saveAgent({ clearAgentAuxApiKey: true })}>
                  {t('清除')}
                </button>
              )}
            </label>
            <label className="cfg-row">
              <span className="cfg-key">{t('视觉审查')}</span>
              <span className="m-check">
                <input
                  type="checkbox"
                  checked={agentAuxVision}
                  disabled={busy === 'agent'}
                  onChange={(e) => switchAuxVision(e.target.checked)}
                />
                <span>{t('支持独立视觉审查（纯文本主模型也能审图）')}</span>
              </span>
            </label>
          </div>
        </details>
        <details className="cfg-more" open={embeddingOpen} onToggle={(e) => setEmbeddingOpen(e.currentTarget.open)}>
          <summary>{t('语义记忆向量（可选）')}</summary>
          <div className="cfg">
            <label className="cfg-row">
              <span className="cfg-key">{t('Embedding 模型')}</span>
              <input
                className="cfg-input"
                value={agentEmbeddingModel}
                placeholder={t('例如 text-embedding-3-small（留空仅关键词检索）')}
                spellCheck={false}
                disabled={busy === 'agent'}
                onChange={(e) => setAgentEmbeddingModel(e.target.value)}
                onBlur={commitEmbeddingModel}
                onKeyDown={blurOnEnter}
              />
            </label>
            <label className="cfg-row">
              <span className="cfg-key">{t('Embedding URL')}</span>
              <input
                className="cfg-input"
                value={agentEmbeddingBaseUrl}
                placeholder={t('留空则复用上方 Base URL')}
                spellCheck={false}
                disabled={busy === 'agent'}
                onChange={(e) => setAgentEmbeddingBaseUrl(e.target.value)}
                onBlur={commitEmbeddingBase}
                onKeyDown={blurOnEnter}
              />
            </label>
            <label className="cfg-row">
              <span className="cfg-key">{t('Embedding Key')}</span>
              <input
                className="cfg-input"
                type="password"
                value={agentEmbeddingApiKey}
                placeholder={agentEmbeddingKeyConfigured ? t('已配置，留空保持不变') : t('留空则同源时复用上方 API key')}
                autoComplete="off"
                disabled={busy === 'agent'}
                onChange={(e) => setAgentEmbeddingApiKey(e.target.value)}
                onBlur={commitEmbeddingKey}
                onKeyDown={blurOnEnter}
              />
              {agentEmbeddingKeyConfigured && (
                <button className="cfg-clear" disabled={busy === 'agent'} onClick={() => void saveAgent({ clearAgentEmbeddingApiKey: true })}>
                  {t('清除')}
                </button>
              )}
            </label>
          </div>
        </details>
      </section>

      <section className="m-section">
        <div className="m-label">
          {t('模型下载')}
          <button className="btn ghost small dl-link" onClick={() => openDownloads([])}>{t('下载记录')}</button>
        </div>
        <div className="m-row dl-source">
          <span className="m-help">{t('下载源')}</span>
          <SourcePicker value={modelSource} endpoint={modelSource === 'custom' ? 'custom' : install?.endpoint} onChange={pickSource} disabled={busy !== null} />
        </div>
        {modelSource === 'custom' && (
          <div className="m-row">
            <input className="m-input" value={modelEndpoint} placeholder={t('https://hf.example.com（兼容 Hugging Face 的镜像地址）')} spellCheck={false} onChange={(e) => setModelEndpoint(e.target.value)} />
            <button className="btn primary" disabled={!modelEndpoint.trim() || busy !== null} onClick={() => void saveModels({ modelSource: 'custom', modelEndpoint })}>
              {busy === 'models' ? <Loader2 className="spin" /> : null}{t('保存')}
            </button>
          </div>
        )}
        <div className="m-row">
          <input
            className="m-input"
            type="password"
            value={hfToken}
            placeholder={install?.hfTokenConfigured ? t('Hugging Face token 已配置，留空保持不变') : t('Hugging Face token（下载需要申请的模型时才用，可留空）')}
            autoComplete="off"
            onChange={(e) => setHfToken(e.target.value)}
          />
          <button className="btn ghost" disabled={!hfToken.trim() || busy !== null} onClick={() => void saveModels({ hfToken })}>{t('保存 token')}</button>
          {install?.hfTokenConfigured && <button className="btn ghost" disabled={busy !== null} onClick={() => void saveModels({ clearHfToken: true })}>{t('清除')}</button>}
        </div>
      </section>

      <section className="m-section">
        <div className="m-label">{t('商用')}</div>
        <label className="m-check">
          <input type="checkbox" checked={commercial} disabled={busy !== null} onChange={(e) => void switchCommercial(e.target.checked)} />
          <span>{t('只用可以商用的模型')}</span>
        </label>
      </section>

      <section className="m-section">
        <div className="m-label">{t('我的工作流')}</div>
        <div className="m-row">
          <span className="m-help">{t('已导入 {n} 个', { n: workflows.length })}</span>
          <button className="btn ghost" onClick={() => useStore.setState({ modal: { type: 'workflows' } })}>
            {t('管理')}
          </button>
        </div>
      </section>
    </Modal>
  );
}
