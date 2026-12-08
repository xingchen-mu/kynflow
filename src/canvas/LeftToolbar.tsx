import { Flame, Hand, HelpCircle, ImagePlus, Images, MessageSquareText, MousePointer2, Scan, Search, StickyNote, Waypoints } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { addFiles, UPLOAD_ACCEPT } from '../assets/actions';
import { toggleAssets, useAssetDock } from '../assets/AssetDock';
import { startReplication } from '../assistant/AgentPanel';
import { addNote, addPrompt } from './items';
import { ensureVisible, fitAll } from './view';
import { select, setShowLinks, useStore } from '../store';
import { t } from '../i18n';

const SHORTCUTS: [string, string][] = [
  [t('双指滑动 / 滚轮'), t('平移画布')],
  [t('双指捏合 / ⌘ + 滚轮'), t('缩放')],
  [t('空格 + 拖动'), t('临时抓手')],
  ['V / H', t('选择 / 抓手')],
  [t('⇧ + 点击'), t('多选')],
  [t('双击图片'), t('全屏预览')],
  [t('双击文本'), t('编辑文本')],
  ['⌘Z / ⇧⌘Z', t('撤销 / 重做')],
  ['⌘C ⌘V / ⌘D', t('复制粘贴 / 复制一份')],
  ['Delete', t('删除')],
  ['⇧1', t('显示全部')],
  [t('拖动图片右侧 +'), t('拉出连线，在终点生成')],
  ['L', t('显示 / 隐藏连线')],
  ['/', t('聚焦输入框')],
  ['Enter', t('生成（⇧Enter 换行）')],
  ['[ / ]', t('调整笔刷大小')],
];

export function LeftToolbar() {
  const tool = useStore((s) => s.tool);
  const showLinks = useStore((s) => s.showLinks);
  const assetsOpen = useAssetDock((s) => s.open);
  const input = useRef<HTMLInputElement>(null);
  const [help, setHelp] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const items = useStore((s) => s.items);
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return items.filter((item) => {
      const prompt = item.request && 'prompt' in item.request ? item.request.prompt : '';
      return `${item.name ?? ''} ${item.id} ${item.text ?? ''} ${prompt}`.toLowerCase().includes(q);
    }).slice(0, 20);
  }, [items, query]);
  useEffect(() => {
    if (searchOpen) requestAnimationFrame(() => searchInput.current?.focus());
  }, [searchOpen]);
  const jump = (id: string) => {
    const item = useStore.getState().items.find((x) => x.id === id);
    if (!item) return;
    select([id]);
    ensureVisible(item);
    setSearchOpen(false);
  };
  return (
    <div className="leftbar" data-ui>
      <button className={`tool tool-select ${tool === 'select' ? 'on' : ''}`} data-tip={t('选择 (V)')} aria-label={t('选择 (V)')} onClick={() => useStore.setState({ tool: 'select' })}>
        <MousePointer2 />
      </button>
      <button className={`tool ${tool === 'hand' ? 'on' : ''}`} data-tip={t('抓手 (H)')} aria-label={t('抓手 (H)')} onClick={() => useStore.setState({ tool: 'hand' })}>
        <Hand />
      </button>
      <button className={`tool ${assetsOpen ? 'on' : ''}`} data-tip={t('展开或收起资产库 (⌘B)')} aria-label={t('资产库')} onClick={() => toggleAssets()}>
        <Images />
      </button>
      <div className="tool-sep" />
      <button className="tool" data-tip={t('上传文件')} aria-label={t('上传文件')} onClick={() => input.current?.click()}>
        <ImagePlus />
      </button>
      <button className="tool" data-tip={t('添加文本（剧本、分镜、备注）')} aria-label={t('添加文本（剧本、分镜、备注）')} onClick={addNote}>
        <StickyNote />
      </button>
      <button className="tool" data-tip={t('添加提示词节点')} aria-label={t('添加提示词节点')} onClick={() => addPrompt()}>
        <MessageSquareText />
      </button>
      <button className="tool" data-tip={t('爆款内容复刻')} aria-label={t('爆款内容复刻')} onClick={startReplication}>
        <Flame />
      </button>
      <button className="tool" data-tip={t('显示全部 (⇧1)')} aria-label={t('显示全部 (⇧1)')} onClick={fitAll}>
        <Scan />
      </button>
      <button className={`tool ${searchOpen ? 'on' : ''}`} data-tip={t('搜索画布')} aria-label={t('搜索画布')} onClick={() => setSearchOpen((v) => !v)}>
        <Search />
      </button>
      <button className={`tool ${showLinks ? 'on-soft' : ''}`} data-tip={showLinks ? t('隐藏连线 (L)') : t('显示连线 (L)')} aria-label={showLinks ? t('隐藏连线 (L)') : t('显示连线 (L)')} onClick={() => setShowLinks(!showLinks)}>
        <Waypoints />
      </button>
      <div className="tool-sep" />
      <button className={`tool ${help ? 'on' : ''}`} data-tip={t('快捷键')} aria-label={t('快捷键')} onClick={() => setHelp((v) => !v)}>
        <HelpCircle />
      </button>
      <input
        ref={input}
        type="file"
        accept={UPLOAD_ACCEPT}
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          void addFiles(files);
        }}
      />
      {help && (
        <div className="help-pop">
          <div className="help-title">{t('快捷操作')}</div>
          {SHORTCUTS.map(([k, v]) => (
            <div key={k} className="help-row">
              <kbd>{k}</kbd>
              <span>{v}</span>
            </div>
          ))}
        </div>
      )}
      {searchOpen && (
        <div className="canvas-search-pop" data-ui>
          <div className="canvas-search-input"><Search /><input ref={searchInput} value={query} placeholder={t('搜索节点、提示词或文本')} onChange={(e) => setQuery(e.target.value)} /></div>
          {query.trim() && !results.length && <div className="canvas-search-empty">{t('没有找到匹配节点')}</div>}
          {results.map((item) => (
            <button key={item.id} className="canvas-search-result" onClick={() => jump(item.id)}>
              <b>{item.name || item.id}</b>
              <small>{item.kind === 'text' || item.kind === 'prompt' ? item.text || t('空文本') : item.request && 'prompt' in item.request ? item.request.prompt || t('没有提示词') : t('媒体节点')}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
