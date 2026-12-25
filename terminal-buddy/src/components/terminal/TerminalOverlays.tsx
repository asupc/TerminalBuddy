import { FC, RefObject } from 'react';
import { Clipboard, Copy, Image as ImageIcon, TextSelect, X } from 'lucide-react';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';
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
  readOnly?: boolean;
  onContextMenuAction: (action: 'copy' | 'paste' | 'selectAll') => void;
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
      <AppContextMenu
        x={contextMenu.x}
        y={contextMenu.y}
        onClose={() => setContextMenu({ x: 0, y: 0, anchorX: 0, anchorY: 0, visible: false })}
        minWidth={208}
        ariaLabel="终端右键菜单"
      >
        <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} hint="Ctrl+C" disabled={!contextMenu.selection} onClick={() => onContextMenuAction('copy')}>
          复制
        </AppContextMenuItem>
        <AppContextMenuItem icon={<Clipboard size={14} strokeWidth={1.6} />} hint="Ctrl+V" disabled={Boolean(readOnly)} onClick={() => onContextMenuAction('paste')}>
          粘贴
        </AppContextMenuItem>
        <AppContextMenuItem
          icon={<ImageIcon size={14} strokeWidth={1.6} />}
          disabled={Boolean(readOnly)}
          title="剪贴板图片转为 @路径 引用（Claude Code）"
          onClick={() => {
            if (readOnly) return;
            setPasteImageOpen(true);
          }}
        >
          粘贴图片…
        </AppContextMenuItem>
        <AppContextMenuSeparator />
        <AppContextMenuItem icon={<TextSelect size={14} strokeWidth={1.6} />} onClick={() => onContextMenuAction('selectAll')}>
          全选
        </AppContextMenuItem>
      </AppContextMenu>
    )}
    {pasteImageOpen && (
      <PasteImageDialog onClose={() => setPasteImageOpen(false)} onInsert={onPasteImageInsert} />
    )}
  </>
);
