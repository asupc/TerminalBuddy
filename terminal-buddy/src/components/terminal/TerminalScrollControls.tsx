import { FC, useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, ChevronDown, ChevronUp } from 'lucide-react';

interface TerminalScrollControlsProps {
  /** 是否处于全屏 TUI（alternate screen buffer）模式 */
  inAltBuffer: boolean;
  /** 是否显示「快速回到底部」悬浮按钮 */
  showScrollToBottom: boolean;
  /** 触发快速回到底部 */
  onScrollToBottom: () => void;
  /** 全屏 TUI 模式下注入滚轮/翻页步进 */
  onAltScrollStep: (direction: 'up' | 'down', ticks: number) => void;
  /** 是否为 SSH 终端（底部有 ServerMonitor 栏时抬高悬浮按钮） */
  offsetBottom?: boolean;
}

/** 虚拟速滚条中心拖拽的最大可视位移（px） */
const SCRUB_MAX_OFFSET = 32;
/** 拖拽死区（px），小于该位移不触发滚屏 */
const SCRUB_DEADZONE = 4;

/**
 * 终端滚动增强控件：
 * 1. 普通终端与全屏 TUI 统一的「回到底部」悬浮按钮（对应 Ctrl+Shift+End）；
 * 2. 全屏 TUI（alternate buffer）无原生纵向滚动条时，在右侧提供轻量虚拟速滚条，
 *    支持点击上/下翻页、按住连续滚动以及拖拽摇杆式平滑速滚。
 */
export const TerminalScrollControls: FC<TerminalScrollControlsProps> = ({
  inAltBuffer,
  showScrollToBottom,
  onScrollToBottom,
  onAltScrollStep,
  offsetBottom = false,
}) => {
  const [scrubOffset, setScrubOffset] = useState(0);
  const [dragging, setDragging] = useState(false);

  const stepRef = useRef(onAltScrollStep);
  stepRef.current = onAltScrollStep;

  const holdTimerRef = useRef<number | null>(null);
  const scrubTimerRef = useRef<number | null>(null);
  const scrubDeltaRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const stopHold = () => {
    if (holdTimerRef.current !== null) {
      window.clearInterval(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  const stopScrub = () => {
    if (scrubTimerRef.current !== null) {
      window.clearInterval(scrubTimerRef.current);
      scrubTimerRef.current = null;
    }
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
    scrubDeltaRef.current = 0;
    setDragging(false);
    setScrubOffset(0);
  };

  useEffect(() => {
    if (!inAltBuffer) {
      stopHold();
      stopScrub();
    }
  }, [inAltBuffer]);

  useEffect(() => () => {
    stopHold();
    stopScrub();
  }, []);

  const startHoldStep = (direction: 'up' | 'down') => {
    stopHold();
    stepRef.current(direction, 8);
    holdTimerRef.current = window.setInterval(() => {
      stepRef.current(direction, 4);
    }, 70);
  };

  const handleThumbMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    stopScrub();

    const startY = e.clientY;
    setDragging(true);

    const onMove = (ev: MouseEvent) => {
      const raw = ev.clientY - startY;
      const clamped = Math.max(-SCRUB_MAX_OFFSET, Math.min(SCRUB_MAX_OFFSET, raw));
      scrubDeltaRef.current = clamped;
      setScrubOffset(clamped);
    };

    const onUp = () => {
      stopScrub();
    };

    scrubTimerRef.current = window.setInterval(() => {
      const delta = scrubDeltaRef.current;
      if (Math.abs(delta) <= SCRUB_DEADZONE) return;
      const dir: 'up' | 'down' = delta < 0 ? 'up' : 'down';
      const intensity = (Math.abs(delta) - SCRUB_DEADZONE) / (SCRUB_MAX_OFFSET - SCRUB_DEADZONE);
      const ticks = Math.max(1, Math.round(1 + intensity * 7));
      stepRef.current(dir, ticks);
    }, 55);

    const cleanup = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
    dragCleanupRef.current = cleanup;
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  };

  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.terminal-tui-scroll-thumb')) return;
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const clickY = e.clientY - rect.top;
    const dir: 'up' | 'down' = clickY < rect.height / 2 ? 'up' : 'down';
    stepRef.current(dir, 12);
  };

  return (
    <>
      {inAltBuffer && (
        <div
          className={`terminal-tui-scroll-rail${dragging ? ' dragging' : ''}${offsetBottom ? ' offset-bottom' : ''}`}
          aria-label="全屏终端虚拟滚动条"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="terminal-tui-scroll-btn"
            title="向上翻页（按住连续上滚）"
            aria-label="向上翻页"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              startHoldStep('up');
            }}
            onMouseUp={stopHold}
            onMouseLeave={stopHold}
          >
            <ChevronUp size={12} aria-hidden="true" />
          </button>
          <div
            className="terminal-tui-scroll-track"
            title="点击上半/下半快速翻页，按住滑块上下拖拽连续滚屏"
            onClick={handleTrackClick}
          >
            <div
              className="terminal-tui-scroll-thumb"
              style={{ transform: `translateY(${scrubOffset}px)` }}
              onMouseDown={handleThumbMouseDown}
            />
          </div>
          <button
            type="button"
            className="terminal-tui-scroll-btn"
            title="向下翻页（按住连续下滚）"
            aria-label="向下翻页"
            onMouseDown={(e) => {
              e.preventDefault();
              e.stopPropagation();
              startHoldStep('down');
            }}
            onMouseUp={stopHold}
            onMouseLeave={stopHold}
          >
            <ChevronDown size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {showScrollToBottom && (
        <button
          type="button"
          className={`terminal-scroll-bottom-btn${offsetBottom ? ' offset-bottom' : ''}`}
          title="快速回到底部 (Ctrl+Shift+End)"
          aria-label="快速回到底部"
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onScrollToBottom();
          }}
        >
          <ArrowDownToLine size={14} aria-hidden="true" />
          <span>回到底部</span>
        </button>
      )}
    </>
  );
};
