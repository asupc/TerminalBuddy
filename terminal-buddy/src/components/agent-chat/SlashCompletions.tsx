import { useEffect, useRef } from 'react';
import type { SlashCatalog } from '../../services/tauri';

export interface ActiveSlashCommand {
  /** `/` 或 `／` 在草稿中的起始下标 */
  start: number;
  /** 当前光标结束下标 */
  end: number;
  /** `/` 之后的检索关键词 */
  query: string;
}

export interface SlashCommandItem {
  name: string;
  group: 'skill' | 'goal' | 'builtin' | 'template';
  description?: string;
}

/**
 * 检测光标处是否正在输入 `/<query>` 斜杠命令或 Skill：
 * - 允许在句首、换行后、空白后或左括号 `([（【` 后唤起列表；
 * - 自动排除 URL（`https://...`）、相对路径（`src/foo`）、注释（`//`）与多级路径（`/Users/foo`）。
 */
export function detectActiveSlash(text: string, cursor: number): ActiveSlashCommand | null {
  if (!text) return null;
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const prefix = text.slice(0, safeCursor);
  let tokenStart = safeCursor;
  while (tokenStart > 0 && !/[\s([（【]/.test(prefix[tokenStart - 1])) {
    tokenStart -= 1;
  }
  const token = prefix.slice(tokenStart);
  if (!token || (token[0] !== '/' && token[0] !== '／')) return null;
  const query = token.slice(1);
  if (/[\/／\\\s]/.test(query)) return null;
  return { start: tokenStart, end: safeCursor, query };
}

/**
 * `/` 补全候选：`slashCommands` 排除纯 TUI 命令，`skills` 集合内的归入 Skills 组，`goal` 单独标识目标模式。
 * 支持按命令名称（前缀优先、其次包含）及描述关键词检索，不再硬截断前 12 条。
 */
export function filterSlashCommands(catalog: SlashCatalog | null | undefined, query: string): SlashCommandItem[] {
  if (!catalog) return [];
  const terminal = new Set(catalog.terminalSlashCommands);
  const skills = new Set(catalog.skills.map(s => s.trim()).filter(Boolean));
  const descriptions = catalog.descriptions ?? {};
  const normalized = query.trim().toLowerCase();
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const raw of [...catalog.slashCommands, ...catalog.skills]) {
    const command = raw.trim();
    if (!command || seen.has(command)) continue;
    if (!skills.has(command) && terminal.has(command)) continue;
    seen.add(command);
    candidates.push(command);
  }
  let matched: string[];
  if (!normalized) {
    matched = candidates;
  } else {
    const prefixMatches: string[] = [];
    const nameContains: string[] = [];
    const descContains: string[] = [];
    for (const command of candidates) {
      const lower = command.toLowerCase();
      if (lower.startsWith(normalized)) {
        prefixMatches.push(command);
      } else if (lower.includes(normalized)) {
        nameContains.push(command);
      } else if ((descriptions[command] ?? '').toLowerCase().includes(normalized)) {
        descContains.push(command);
      }
    }
    matched = [...prefixMatches, ...nameContains, ...descContains];
  }
  return matched.map(command => ({
    name: command,
    group: command === 'goal' ? 'goal' as const : (skills.has(command) ? 'skill' as const : 'builtin' as const),
    description: descriptions[command]?.trim() || undefined,
  }));
}

export function SlashCompletions({
  items,
  activeIndex,
  onPick,
}: {
  items: SlashCommandItem[];
  activeIndex: number;
  onPick: (command: string) => void;
}) {
  const activeItemRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, items.length]);

  if (items.length === 0) return null;
  return (
    <div className="agent-slash-menu" role="listbox" aria-label="斜杠命令与技能">
      {items.map((item, index) => {
        const isActive = index === activeIndex;
        const groupLabel = item.group === 'skill' ? 'Skill' : item.group === 'goal' ? '目标' : item.group === 'template' ? '编排模板' : '命令';
        return (
          <button
            key={item.name}
            ref={isActive ? activeItemRef : null}
            type="button"
            role="option"
            aria-selected={isActive}
            title={item.description ? `/${item.name} — ${item.description}` : `/${item.name}`}
            className={`agent-slash-item group-${item.group}${isActive ? ' active' : ''}`}
            onMouseDown={event => { event.preventDefault(); onPick(item.name); }}
          >
            <span className={`agent-slash-group group-${item.group}`}>{groupLabel}</span>
            <span className="agent-slash-name">/{item.name}</span>
            {item.description && (
              <span className="agent-slash-desc">{item.description}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
