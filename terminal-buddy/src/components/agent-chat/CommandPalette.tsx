import { useEffect, useMemo, useRef, useState } from 'react';
import { Command, Search, X } from 'lucide-react';

export interface PaletteAction {
  id: string;
  label: string;
  description?: string;
  category: string;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}

/** 全局命令面板（Ctrl+K / F1）：模糊检索会话操作、模式切换、导出与文件引用。 */
export function CommandPalette({
  open,
  actions,
  onClose,
}: {
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(action => (
      action.label.toLowerCase().includes(q)
      || action.category.toLowerCase().includes(q)
      || (action.description?.toLowerCase().includes(q) ?? false)
    ));
  }, [actions, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex(i => (filtered.length === 0 ? 0 : (i + 1) % filtered.length));
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex(i => (filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length));
      } else if (event.key === 'Enter') {
        const picked = filtered[activeIndex];
        if (picked && !picked.disabled) {
          event.preventDefault();
          onClose();
          picked.onSelect();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, filtered, activeIndex, onClose]);

  if (!open) return null;

  return (
    <div className="agent-palette-backdrop" role="dialog" aria-modal="true" aria-label="命令面板" onClick={onClose}>
      <div className="agent-palette-modal" onClick={e => e.stopPropagation()}>
        <div className="agent-palette-header">
          <Search aria-hidden="true" className="agent-palette-search-icon" />
          <input
            ref={inputRef}
            className="agent-palette-input"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="输入命令、切换 Plan 模式、压缩/清空、导出或搜索文件…"
          />
          <button type="button" className="agent-palette-close" onClick={onClose} aria-label="关闭命令面板">
            <X aria-hidden="true" />
          </button>
        </div>
        <div className="agent-palette-list">
          {filtered.length === 0 ? (
            <div className="agent-palette-empty">未找到匹配的命令</div>
          ) : (
            filtered.map((action, idx) => (
              <button
                key={action.id}
                type="button"
                disabled={action.disabled}
                className={`agent-palette-item${idx === activeIndex ? ' active' : ''}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => {
                  if (action.disabled) return;
                  onClose();
                  action.onSelect();
                }}
              >
                <span className="agent-palette-item-main">
                  <span className="agent-palette-item-cat">{action.category}</span>
                  <span className="agent-palette-item-label">{action.label}</span>
                  {action.description && <span className="agent-palette-item-desc">{action.description}</span>}
                </span>
                {action.shortcut && <kbd className="agent-palette-kbd">{action.shortcut}</kbd>}
              </button>
            ))
          )}
        </div>
        <div className="agent-palette-footer">
          <span><Command aria-hidden="true" /> ↑↓ 选择 · Enter 执行 · Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}
