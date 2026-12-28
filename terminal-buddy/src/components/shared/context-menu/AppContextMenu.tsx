import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type FC,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight } from 'lucide-react';
import { fitContextMenuToViewport, CONTEXT_MENU_MARGIN } from '../../../utils/contextMenu';
import './AppContextMenu.css';

interface MenuContextValue {
  closeRoot: () => void;
  zIndex: number;
  level: number;
}

const MenuContext = createContext<MenuContextValue>({ closeRoot: () => {}, zIndex: 1200, level: 0 });

interface BranchContextValue {
  openId: string | null;
  setOpenId: Dispatch<SetStateAction<string | null>>;
}

const BranchContext = createContext<BranchContextValue>({ openId: null, setOpenId: () => {} });

interface ParentHoverValue {
  cancelClose: () => void;
  scheduleClose: () => void;
}

const ParentHoverContext = createContext<ParentHoverValue | null>(null);

/** 自定义定位菜单复用分支状态；避免子菜单挂在缺省的空 Provider 上。 */
export const AppContextMenuScope: FC<{ children: ReactNode; onClose: () => void; zIndex?: number }> = ({ children, onClose, zIndex = 1200 }) => {
  const [openId, setOpenId] = useState<string | null>(null);
  return <MenuContext.Provider value={{ closeRoot: onClose, zIndex, level: 0 }}>
    <BranchContext.Provider value={{ openId, setOpenId }}>
      <ParentHoverContext.Provider value={null}>{children}</ParentHoverContext.Provider>
    </BranchContext.Provider>
  </MenuContext.Provider>;
};

export interface AppContextMenuProps {
  x: number;
  y: number;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  /** 默认 224；仅短菜单（如只有 2-3 项的小菜单）可传更小值。 */
  minWidth?: number;
  /** 位于高 z-index 弹窗内（如文件管理器抽屉）时传入更高层级，默认 1200。 */
  zIndex?: number;
  ariaLabel?: string;
}

function isInsideAppMenu(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.app-context-menu'));
}

/**
 * 统一右键菜单容器：Portal 到 body、实测尺寸视口修正、内容变化二次校正、Esc/方向键支持。
 * 自带文档级关闭监听（点击菜单外、外部滚轮、窗口缩放），无需宿主再渲染 .context-menu-overlay。
 * 在菜单外右键时关闭本菜单且不拦截事件，让新目标行能立即弹出它自己的菜单。
 */
export const AppContextMenu: FC<AppContextMenuProps> = ({
  x,
  y,
  onClose,
  children,
  className = '',
  minWidth,
  zIndex = 1200,
  ariaLabel,
}) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y, ready: false });
  const [openBranchId, setOpenBranchId] = useState<string | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const apply = () => {
      const el = menuRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const width = rect.width || el.offsetWidth;
      const height = rect.height || el.offsetHeight;
      const next = fitContextMenuToViewport(x, y, width, height);
      setPos(prev => (prev.x === next.x && prev.y === next.y && prev.ready ? prev : { ...next, ready: true }));
    };
    apply();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(apply);
      observer.observe(menu);
      return () => observer.disconnect();
    }
    return undefined;
  }, [x, y]);

  useEffect(() => {
    const handleMouseDown = (event: MouseEvent) => {
      if (isInsideAppMenu(event.target)) return;
      closeRef.current();
    };
    const handleContextMenu = (event: MouseEvent) => {
      if (isInsideAppMenu(event.target)) {
        event.preventDefault();
        return;
      }
      closeRef.current();
    };
    const handleWheel = (event: WheelEvent) => {
      if (isInsideAppMenu(event.target)) return;
      closeRef.current();
    };
    const handleResize = () => closeRef.current();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const menu = menuRef.current;
      if (!menu) return;
      const items = Array.from(menu.querySelectorAll<HTMLElement>('.acm-item:not(.disabled)')).filter(
        el => el.closest('.app-context-menu') === menu,
      );
      if (!items.length) return;
      event.preventDefault();
      event.stopPropagation();
      const currentIdx = items.indexOf(document.activeElement as HTMLElement);
      const nextIdx = event.key === 'ArrowDown'
        ? (currentIdx + 1) % items.length
        : (currentIdx <= 0 ? items.length - 1 : currentIdx - 1);
      items[nextIdx]?.focus();
    };

    document.addEventListener('mousedown', handleMouseDown, true);
    document.addEventListener('contextmenu', handleContextMenu, true);
    document.addEventListener('wheel', handleWheel, true);
    document.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown, true);
      document.removeEventListener('contextmenu', handleContextMenu, true);
      document.removeEventListener('wheel', handleWheel, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleResize);
    };
  }, []);

  return createPortal(
    <MenuContext.Provider value={{ closeRoot: onClose, zIndex, level: 0 }}>
      <BranchContext.Provider value={{ openId: openBranchId, setOpenId: setOpenBranchId }}>
        <ParentHoverContext.Provider value={null}>
          <div
            ref={menuRef}
            role="menu"
            aria-label={ariaLabel}
            className={`app-context-menu${className ? ` ${className}` : ''}`}
            style={{
              left: pos.x,
              top: pos.y,
              zIndex,
              minWidth: minWidth ?? 224,
              visibility: pos.ready ? 'visible' : 'hidden',
            }}
            onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
            onMouseDown={event => event.stopPropagation()}
          >
            {children}
          </div>
        </ParentHoverContext.Provider>
      </BranchContext.Provider>
    </MenuContext.Provider>,
    document.body,
  );
};

export interface AppContextMenuItemProps {
  /** 主文案（直接写 children 即可）。 */
  children: ReactNode;
  /** 左侧 Lucide 图标节点（建议 size={14}）；checked 为 true 时自动替换为勾选图标。 */
  icon?: ReactNode;
  /** 右侧快捷键或命令提示（如 F2、Ctrl+C、revert）。 */
  hint?: ReactNode;
  /** 右侧灰色胶囊徽标（如 基础命令、当前、3 项）。 */
  badge?: ReactNode;
  /** 自定义左侧类型徽标（如 PS、SSH），与 icon 二选一。 */
  typeBadge?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  onClick?: (event?: ReactMouseEvent<HTMLDivElement>) => void;
  /** 点击后保持菜单打开（默认点击执行后关闭根菜单）。 */
  keepOpen?: boolean;
  /** 传入子菜单内容后，本行成为子菜单触发项（悬停或点击展开）。 */
  submenu?: ReactNode;
  /** 等宽字体展示主文案（如模型 ID）。 */
  mono?: boolean;
  className?: string;
  submenuClassName?: string;
  dataAgent?: string;
}

const SUB_CLOSE_DELAY = 120;

export const AppContextMenuItem: FC<AppContextMenuItemProps> = ({
  children,
  icon,
  hint,
  badge,
  typeBadge,
  checked,
  danger,
  disabled,
  title,
  onClick,
  keepOpen,
  submenu,
  mono,
  className = '',
  submenuClassName = '',
  dataAgent,
}) => {
  const menuCtx = useContext(MenuContext);
  const branch = useContext(BranchContext);
  const parentHover = useContext(ParentHoverContext);
  const myId = useId();
  const isOpen = Boolean(submenu) && !disabled && branch.openId === myId;

  const itemRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [subPos, setSubPos] = useState<{ left: number; top: number } | null>(null);
  const [childOpenId, setChildOpenId] = useState<string | null>(null);

  const cancelCloseChain = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    parentHover?.cancelClose();
  };

  const scheduleCloseChain = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      branch.setOpenId(current => (current === myId ? null : current));
    }, SUB_CLOSE_DELAY);
    parentHover?.scheduleClose();
  };

  // 卸载时清理定时器，避免关闭菜单后回调触发
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  // 父分支切换或禁用后清理悬停残留
  useEffect(() => {
    if (!isOpen && timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [isOpen]);

  const openSub = () => {
    cancelCloseChain();
    const anchor = itemRef.current;
    if (!anchor || disabled || !submenu) return;
    const rect = anchor.getBoundingClientRect();
    setSubPos({ left: rect.right + 2, top: rect.top - 4 });
    branch.setOpenId(myId);
  };

  useLayoutEffect(() => {
    if (!isOpen) return undefined;
    const anchor = itemRef.current;
    const menu = subRef.current;
    if (!anchor || !menu) return undefined;
    const rect = anchor.getBoundingClientRect();
    const { width, height } = menu.getBoundingClientRect();
    let left = rect.right + 2;
    if (left + width + CONTEXT_MENU_MARGIN > window.innerWidth) {
      const flipped = rect.left - width - 2;
      left = flipped >= CONTEXT_MENU_MARGIN
        ? flipped
        : Math.max(CONTEXT_MENU_MARGIN, window.innerWidth - width - CONTEXT_MENU_MARGIN);
    }
    let top = rect.top - 4;
    if (top + height + CONTEXT_MENU_MARGIN > window.innerHeight) {
      // 优先贴着触发项底部向上展开，不够再整体贴视口底
      const bottomAligned = rect.bottom - height;
      top = bottomAligned >= CONTEXT_MENU_MARGIN
        ? bottomAligned
        : window.innerHeight - height - CONTEXT_MENU_MARGIN;
    }
    top = Math.max(CONTEXT_MENU_MARGIN, top);
    setSubPos(prev => (prev && Math.abs(prev.left - left) < 0.5 && Math.abs(prev.top - top) < 0.5 ? prev : { left, top }));
    return undefined;
  }, [isOpen, children, submenu]);

  // 外部滚动时收起子菜单（浮层内部滚动不收起）
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleScroll = (event: Event) => {
      if (event.target instanceof Node && subRef.current?.contains(event.target)) return;
      branch.setOpenId(null);
    };
    document.addEventListener('scroll', handleScroll, true);
    return () => document.removeEventListener('scroll', handleScroll, true);
  }, [isOpen, branch]);

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (disabled) return;
    if (submenu) {
      if (isOpen) branch.setOpenId(null);
      else openSub();
      return;
    }
    onClick?.(event);
    if (!keepOpen) menuCtx.closeRoot();
  };

  const itemClass = [
    'acm-item',
    danger ? 'danger' : '',
    disabled ? 'disabled' : '',
    checked ? 'acm-checked' : '',
    isOpen ? 'acm-expanded' : '',
    className,
  ].filter(Boolean).join(' ');

  return (
    <>
      <div
        ref={itemRef}
        role="menuitem"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled || undefined}
        aria-haspopup={submenu ? 'menu' : undefined}
        aria-expanded={submenu ? isOpen : undefined}
        data-launch-agent={dataAgent}
        className={itemClass}
        title={title}
        onClick={handleClick}
        onMouseEnter={() => {
          if (disabled || !submenu) return;
          openSub();
        }}
        onMouseLeave={() => {
          if (!submenu || disabled) return;
          scheduleCloseChain();
        }}
      >
        {typeBadge ? (
          <span className="acm-type-badge">{typeBadge}</span>
        ) : (
          <span className="acm-icon" aria-hidden="true">
            {checked ? <Check size={14} strokeWidth={2.2} /> : icon}
          </span>
        )}
        <span className={`acm-text${mono ? ' acm-text-mono' : ''}`}>{children}</span>
        {badge && <span className="acm-badge">{badge}</span>}
        {hint && <span className="acm-hint">{hint}</span>}
        {submenu && (
          <span className="acm-arrow" aria-hidden="true"><ChevronRight size={14} strokeWidth={1.6} /></span>
        )}
      </div>
      {isOpen && createPortal(
        <div
          ref={subRef}
          role="menu"
          className={`app-context-menu acm-submenu${submenuClassName ? ` ${submenuClassName}` : ''}`}
          style={{
            left: subPos?.left ?? 0,
            top: subPos?.top ?? 0,
            zIndex: menuCtx.zIndex + menuCtx.level + 1,
            visibility: subPos ? 'visible' : 'hidden',
          }}
          onMouseEnter={cancelCloseChain}
          onMouseLeave={scheduleCloseChain}
          onMouseDown={event => event.stopPropagation()}
          onClick={event => event.stopPropagation()}
          onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
        >
          <MenuContext.Provider value={{ closeRoot: menuCtx.closeRoot, zIndex: menuCtx.zIndex, level: menuCtx.level + 1 }}>
            <BranchContext.Provider value={{ openId: childOpenId, setOpenId: setChildOpenId }}>
              <ParentHoverContext.Provider value={{ cancelClose: cancelCloseChain, scheduleClose: scheduleCloseChain }}>
                {submenu}
              </ParentHoverContext.Provider>
            </BranchContext.Provider>
          </MenuContext.Provider>
        </div>,
        document.body,
      )}
    </>
  );
};

export const AppContextMenuSeparator: FC = () => <div className="acm-sep" role="separator" />;

export const AppContextMenuLabel: FC<{ children: ReactNode; header?: boolean; title?: string }> = ({
  children,
  header,
  title,
}) => (
  <div className={`acm-label${header ? ' acm-context-header' : ''}`} title={title}>{children}</div>
);
