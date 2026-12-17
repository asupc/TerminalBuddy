import { FC, RefObject } from 'react';
import { X } from 'lucide-react';
import type { SearchAddon } from '@xterm/addon-search';
import { PasteImageDialog } from '../claude-images/PasteImageDialog';
import { type TerminalContextMenuState } from './terminal-helpers';

export interface TerminalOverlaysProps {
  searchVisible: boolean;
  searchText: string;
  setSearchText: (v: string) => void;
  searchCaseSensitive: boolean;
  setSearchCaseSensitive: (v: boolean) => void;
  searchAddonRef: RefObject<SearchAddon | null>;
  onSearch: (direction?: 'next' | 'prev') => void;
  onCloseSearch: () => void;
  contextMenu: TerminalContextMenuState;
  setContextMenu: (v: TerminalContextMenuState) => void;
  contextMenuRef: RefObject<HTMLDivElement | null>;
  readOnly?: boolean;
  onContextMenuAction: (action: 'copy' | 'paste') => void;
  pasteImageOpen: boolean;
  setPasteImageOpen: (v: boolean) => void;
  onPasteImageInsert: (text: string, submit: boolean) => void;
}

export const TerminalOverlays: FC<TerminalOverlaysProps> = ({
  searchVisible,
  searchText,
  setSearchText,
  searchCaseSensitive,
  setSearchCaseSensitive,
  searchAddonRef,
  onSearch,
  onCloseSearch,
  contextMenu,
  setContextMenu,
  contextMenuRef,
  readOnly,
  onContextMenuAction,
  pasteImageOpen,
  setPasteImageOpen,
  onPasteImageInsert,
}) => (
  <>
    {searchVisible && (
      <div className="terminal-search-bar">
        <input
          className="terminal-search-input"
          value={searchText}
          onChange={(e) => {
            setSearchText(e.target.value);
            if (e.target.value) {
              searchAddonRef.current?.findNext(e.target.value, {
                caseSensitive: searchCaseSensitive,
                regex: false,
              });
            } else {
              searchAddonRef.current?.clearDecorations();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onSearch(e.shiftKey ? 'prev' : 'next');
            else if (e.key === 'Escape') onCloseSearch();
          }}
          placeholder="搜索终端输出..."
          autoFocus
        />
        <button
          className={`terminal-search-case ${searchCaseSensitive ? 'active' : ''}`}
          onClick={() => {
            const next = !searchCaseSensitive;
            setSearchCaseSensitive(next);
            if (searchAddonRef.current && searchText) {
              searchAddonRef.current.findNext(searchText, { caseSensitive: next, regex: false });
            }
          }}
          title="区分大小写"
        >
          Aa
        </button>
        <button className="terminal-search-nav" onClick={() => onSearch('prev')} title="上一个">▲</button>
        <button className="terminal-search-nav" onClick={() => onSearch('next')} title="下一个">▼</button>
        <button className="terminal-search-close" onClick={onCloseSearch} title="关闭 (Esc)" aria-label="关闭搜索">
          <X aria-hidden="true" />
        </button>
      </div>
    )}
    {contextMenu.visible && (
      <div
        ref={contextMenuRef}
        className="terminal-context-menu"
        style={{ left: contextMenu.x, top: contextMenu.y }}
      >
        <div
          className={`context-menu-item${contextMenu.selection ? '' : ' disabled'}`}
          aria-disabled={!contextMenu.selection}
          onClick={() => onContextMenuAction('copy')}
        >
          复制
        </div>
        <div className="context-menu-item" onClick={() => onContextMenuAction('paste')}>
          粘贴
        </div>
        <div
          className={`context-menu-item${readOnly ? ' disabled' : ''}`}
          title="剪贴板图片转为 @路径 引用（Claude Code）"
          onClick={() => {
            if (readOnly) return;
            setPasteImageOpen(true);
            setContextMenu({ x: 0, y: 0, anchorX: 0, anchorY: 0, visible: false });
          }}
        >
          粘贴图片…
        </div>
      </div>
    )}
    {pasteImageOpen && (
      <PasteImageDialog onClose={() => setPasteImageOpen(false)} onInsert={onPasteImageInsert} />
    )}
  </>
);
