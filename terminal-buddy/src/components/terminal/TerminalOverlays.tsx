import { FC, MutableRefObject, RefObject } from 'react';
import { X } from 'lucide-react';
import type { Terminal } from '@xterm/xterm';
import type { SearchAddon } from '@xterm/addon-search';
import { getAllSuggestions, getTerminalSuggestions } from '../../data/commandTemplates';
import { getAppSettings } from '../../utils/settings';
import { PasteImageDialog } from '../claude-images/PasteImageDialog';
import { resolveSplitFontSize } from './instance-utils';
import {
  allowsTerminalAutocomplete,
  SUGGESTION_KIND_LABEL,
  type AutocompleteState,
  type TerminalContextMenuState,
} from './terminal-helpers';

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
  isSsh?: boolean;
  readOnly?: boolean;
  onContextMenuAction: (action: 'copy' | 'paste') => void;
  pasteImageOpen: boolean;
  setPasteImageOpen: (v: boolean) => void;
  onPasteImageInsert: (text: string, submit: boolean) => void;
  autocomplete: AutocompleteState | null;
  autocompletePopupRef: RefObject<HTMLDivElement | null>;
  autocompleteSearch: string;
  setAutocompleteSearch: (v: string) => void;
  updateAutocomplete: (val: AutocompleteState | null) => void;
  closeAutocomplete: () => void;
  acceptSearchPick: (command: string) => void;
  xtermRef: RefObject<Terminal | null>;
  splitMode?: 'off' | '2x1' | '2x2';
  scrollWrapperRef: RefObject<HTMLDivElement | null>;
  scrollThumbRef: RefObject<HTMLDivElement | null>;
  scrollViewportRef: RefObject<HTMLElement | null>;
  scrollThumbHeightRef: MutableRefObject<number>;
  scrollbarDragCleanupRef: MutableRefObject<(() => void) | null>;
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
  isSsh,
  readOnly,
  onContextMenuAction,
  pasteImageOpen,
  setPasteImageOpen,
  onPasteImageInsert,
  autocomplete,
  autocompletePopupRef,
  autocompleteSearch,
  setAutocompleteSearch,
  updateAutocomplete,
  closeAutocomplete,
  acceptSearchPick,
  xtermRef,
  splitMode,
  scrollWrapperRef,
  scrollThumbRef,
  scrollViewportRef,
  scrollThumbHeightRef,
  scrollbarDragCleanupRef,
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
          className={`context-menu-item${isSsh || readOnly ? ' disabled' : ''}`}
          title={isSsh ? 'SSH 远程会话读不到本地图片路径' : '剪贴板图片转为 @路径 引用（Claude Code）'}
          onClick={() => {
            if (isSsh || readOnly) return;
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
    {autocomplete?.inlineCompletion && (
      <div
        className="autocomplete-inline-ghost"
        style={{
          left: autocomplete.inlineX,
          top: autocomplete.inlineY,
          height: autocomplete.inlineHeight,
          lineHeight: `${autocomplete.inlineHeight}px`,
          fontSize: `${resolveSplitFontSize(splitMode ?? 'off', getAppSettings())}px`,
        }}
      >
        {autocomplete.inlineCompletion}
      </div>
    )}
    {autocomplete && (autocomplete.items.length > 0 || autocomplete.searchable) && (
      <div
        ref={autocompletePopupRef}
        className={`autocomplete-popup ${autocomplete.searchable ? 'has-search' : ''}`}
        style={{ left: autocomplete.x, top: autocomplete.y }}
      >
        {autocomplete.searchable && (
          <input
            className="autocomplete-search"
            type="text"
            placeholder="搜索命令或说明..."
            value={autocompleteSearch}
            autoFocus
            onChange={(e) => {
              const query = e.target.value;
              setAutocompleteSearch(query);
              const items = query ? getTerminalSuggestions(query) : getAllSuggestions();
              updateAutocomplete({ ...autocomplete, items, index: items.length > 0 ? 0 : -1 });
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeAutocomplete();
                return;
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                if (autocomplete.items.length === 0) return;
                e.preventDefault();
                e.stopPropagation();
                const delta = e.key === 'ArrowDown' ? 1 : -1;
                const next = Math.min(Math.max(autocomplete.index + delta, 0), autocomplete.items.length - 1);
                updateAutocomplete({ ...autocomplete, index: next });
                return;
              }
              if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
                const item = autocomplete.items[autocomplete.index >= 0 ? autocomplete.index : 0];
                if (!item) return;
                e.preventDefault();
                e.stopPropagation();
                acceptSearchPick(item.command);
              }
            }}
          />
        )}
        {autocomplete.items.length === 0 && (
          <div className="autocomplete-empty">无匹配命令</div>
        )}
        {autocomplete.items.map((cmd, i) => (
          <div
            key={cmd.command}
            className={`autocomplete-item ${i === autocomplete.index ? 'selected' : ''}`}
            onClick={() => {
              const buffer = xtermRef.current?.buffer.active;
              const term = xtermRef.current;
              if (!buffer || !term || !allowsTerminalAutocomplete(term)) {
                closeAutocomplete();
                return;
              }
              acceptSearchPick(cmd.command);
            }}
          >
            <span className="autocomplete-cmd">{cmd.command}</span>
            {cmd.kind && <span className="autocomplete-kind">{SUGGESTION_KIND_LABEL[cmd.kind]}</span>}
            <span className="autocomplete-desc">{cmd.desc}</span>
          </div>
        ))}
      </div>
    )}
    <div ref={scrollWrapperRef} className="terminal-scroll-wrapper" style={{ display: 'none' }}>
      <div className="terminal-scroll-track">
        <div
          ref={scrollThumbRef}
          className="terminal-scroll-thumb"
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const vp = scrollViewportRef.current;
            if (!vp) return;
            const startY = e.clientY;
            const startScrollTop = vp.scrollTop;
            const maxScrollTop = vp.scrollHeight - vp.clientHeight;
            const maxThumbTop = vp.clientHeight - scrollThumbHeightRef.current;
            const onMove = (ev: MouseEvent) => {
              if (maxThumbTop <= 0 || maxScrollTop <= 0) return;
              const delta = ev.clientY - startY;
              vp.scrollTop = startScrollTop + (delta / maxThumbTop) * maxScrollTop;
            };
            const cleanup = () => {
              document.removeEventListener('mousemove', onMove);
              document.removeEventListener('mouseup', onUp);
              if (scrollbarDragCleanupRef.current === cleanup) {
                scrollbarDragCleanupRef.current = null;
              }
            };
            const onUp = () => cleanup();
            scrollbarDragCleanupRef.current?.();
            scrollbarDragCleanupRef.current = cleanup;
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
          }}
        />
      </div>
    </div>
  </>
);
