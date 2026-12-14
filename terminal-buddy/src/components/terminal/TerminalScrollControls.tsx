import { ArrowDownToLine } from 'lucide-react';

interface TerminalScrollControlsProps {
  showScrollToBottom: boolean;
  onScrollToBottom: () => void;
  /** 是否为 SSH 终端（底部有 ServerMonitor 栏时抬高悬浮按钮） */
  offsetBottom?: boolean;
}

export function TerminalScrollControls({
  showScrollToBottom,
  onScrollToBottom,
  offsetBottom = false,
}: TerminalScrollControlsProps) {
  if (!showScrollToBottom) return null;

  return (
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
  );
}
