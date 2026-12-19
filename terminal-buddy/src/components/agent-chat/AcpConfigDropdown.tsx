import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import type { AiConfigOption } from '../../services/tauri';

interface AcpConfigDropdownProps {
  option: AiConfigOption;
  disabled?: boolean;
  running?: boolean;
  onSelect: (configId: string, value: string) => void;
  placement?: 'up' | 'down';
}

const MIN_MENU_WIDTH = 148;

/**
 * Antigravity ACP 动态配置项（思考等级 / Mode 模式等）自定义主题下拉菜单。
 * 替代原生 `<select>`，通过 Portal 渲染在主题变量作用域内，避免深色/皮肤主题下弹出白色系统菜单。
 */
export function AcpConfigDropdown({
  option,
  disabled = false,
  running = false,
  onSelect,
  placement = 'up',
}: AcpConfigDropdownProps) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number; minWidth: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const currentChoice = option.options.find(item => item.value === option.currentValue);
  const currentLabel = currentChoice?.name || option.currentValue || option.name;

  const openMenu = () => {
    if (disabled) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const minWidth = Math.max(MIN_MENU_WIDTH, Math.round(rect.width));
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - minWidth - 8));
      if (placement === 'up') {
        const spaceAbove = rect.top - 8;
        if (spaceAbove >= 140 || spaceAbove >= window.innerHeight - rect.bottom) {
          setMenuPos({ left, bottom: Math.max(8, window.innerHeight - rect.top + 6), minWidth });
        } else {
          setMenuPos({ left, top: rect.bottom + 6, minWidth });
        }
      } else {
        setMenuPos({ left, top: rect.bottom + 6, minWidth });
      }
    }
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  return (
    <div className="agent-acp-dropdown">
      <button
        type="button"
        ref={triggerRef}
        className={`agent-acp-config-trigger${open ? ' open' : ''}`}
        aria-label={option.name}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={running ? `${option.name}（当前运行中，修改将在下一次发送消息时生效）` : `切换${option.name}`}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        <span className="agent-acp-config-label">{currentLabel}</span>
        <ChevronDown className="agent-model-caret" aria-hidden="true" />
      </button>
      {open && menuPos && createPortal(
        <div
          ref={menuRef}
          className="agent-model-menu agent-acp-config-menu"
          role="listbox"
          aria-label={option.name}
          style={{
            left: menuPos.left,
            ...(menuPos.bottom != null ? { bottom: menuPos.bottom } : { top: menuPos.top }),
            minWidth: menuPos.minWidth,
          }}
        >
          <div className="agent-model-group-title">{option.name}{running ? ' · 下条消息生效' : ''}</div>
          {option.options.map(choice => {
            const active = choice.value === option.currentValue;
            return (
              <button
                key={choice.value}
                type="button"
                role="option"
                aria-selected={active}
                className={`agent-model-option agent-acp-config-item${active ? ' active' : ''}`}
                onClick={() => {
                  setOpen(false);
                  if (choice.value !== option.currentValue) {
                    onSelect(option.id, choice.value);
                  }
                }}
              >
                <span className="agent-acp-config-item-text">{choice.name}</span>
                {active && <Check className="agent-acp-config-check" aria-hidden="true" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </div>
  );
}
