import { useCallback, useRef, useState, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { useAppStore } from '../../../stores/appStore';
import type { TuiTurnSummary } from '../TuiMessageNavigator';
import {
  findTurnRow,
  inferAltScrollDirection,
  jumpInNormalBuffer,
  readVisibleScreenLines,
} from '../tuiMessageJump';

interface UseTerminalScrollControlOptions {
  terminalId: string;
  readOnly?: boolean;
  xtermRef: MutableRefObject<Terminal | null>;
  inAltBufferRef: MutableRefObject<boolean>;
  readOnlyRef: MutableRefObject<boolean>;
  onOutputRef: MutableRefObject<(sessionId: string, data: string) => void>;
}

/**
 * 封装回到底部与 TUI 窗口内用户消息快捷定位：
 * 1. 普通终端与全屏 TUI（alternate buffer）统一的「快速回到底部」；
 * 2. 点击用户消息导轨后的普通缓冲区行跳转 / 全屏 TUI 逐帧等待重绘定位。
 */
export function useTerminalScrollControl({
  terminalId,
  readOnly,
  xtermRef,
  inAltBufferRef,
  readOnlyRef,
  onOutputRef,
}: UseTerminalScrollControlOptions) {
  const [inAltBuffer, setInAltBuffer] = useState(false);
  const [normalAwayFromBottom, setNormalAwayFromBottom] = useState(false);
  const [altScrolledUp, setAltScrolledUp] = useState(false);
  const altScrolledUpRef = useRef(false);
  const altScrollBurstTimerRef = useRef<number | null>(null);
  const altJumpTimerRef = useRef<number | null>(null);
  const altJumpLabelTimerRef = useRef<number | null>(null);
  const [jumpingLabel, setJumpingLabel] = useState<string | null>(null);

  const setAltUp = useCallback((scrolledUp: boolean) => {
    if (scrolledUp === altScrolledUpRef.current) return;
    altScrolledUpRef.current = scrolledUp;
    setAltScrolledUp(scrolledUp);
  }, []);

  const stopAltScrollBurst = useCallback(() => {
    if (altScrollBurstTimerRef.current !== null) {
      window.clearInterval(altScrollBurstTimerRef.current);
      altScrollBurstTimerRef.current = null;
    }
  }, []);

  const cancelAltJump = useCallback(() => {
    if (altJumpTimerRef.current !== null) {
      window.clearTimeout(altJumpTimerRef.current);
      altJumpTimerRef.current = null;
    }
    if (altJumpLabelTimerRef.current !== null) {
      window.clearTimeout(altJumpLabelTimerRef.current);
      altJumpLabelTimerRef.current = null;
    }
    setJumpingLabel(null);
  }, []);

  const emitAltScrollSequence = useCallback((term: Terminal, direction: 'up' | 'down', ticks: number) => {
    if (readOnlyRef.current || ticks <= 0) return;
    const tracking = term.modes?.mouseTrackingMode;
    if (tracking && tracking !== 'none') {
      const code = direction === 'up' ? 64 : 65;
      const col = Math.max(1, Math.floor(term.cols / 2));
      const row = Math.max(1, Math.floor(term.rows / 2));
      onOutputRef.current(terminalId, `\x1b[<${code};${col};${row}M`.repeat(ticks));
    } else {
      const seq = direction === 'up' ? '\x1b[5~' : '\x1b[6~';
      const count = Math.max(1, Math.round(ticks / 4));
      onOutputRef.current(terminalId, seq.repeat(count));
    }
  }, [terminalId, readOnlyRef, onOutputRef]);

  const triggerScrollToBottom = useCallback(() => {
    const term = xtermRef.current;
    if (!term) return;
    stopAltScrollBurst();
    cancelAltJump();
    if (!inAltBufferRef.current) {
      term.scrollToBottom();
      term.focus();
      return;
    }
    setAltUp(false);
    term.focus();
    if (readOnlyRef.current) return;

    const tracking = term.modes?.mouseTrackingMode;
    if (tracking && tracking !== 'none') {
      const snapshotScreen = () => readVisibleScreenLines(term).join('\n');
      let prevSnap = snapshotScreen();
      let unchangedCount = 0;
      let batches = 0;
      emitAltScrollSequence(term, 'down', 12);
      batches += 1;
      altScrollBurstTimerRef.current = window.setInterval(() => {
        if (!inAltBufferRef.current || batches >= 8) {
          stopAltScrollBurst();
          return;
        }
        const currSnap = snapshotScreen();
        if (currSnap === prevSnap) {
          unchangedCount += 1;
          if (unchangedCount >= 2) {
            stopAltScrollBurst();
            return;
          }
        } else {
          unchangedCount = 0;
          prevSnap = currSnap;
        }
        emitAltScrollSequence(term, 'down', 12);
        batches += 1;
      }, 28);
    } else {
      onOutputRef.current(terminalId, '\x1b[F\x1b[6~\x1b[6~\x1b[6~');
    }
  }, [
    terminalId,
    xtermRef,
    inAltBufferRef,
    readOnlyRef,
    onOutputRef,
    stopAltScrollBurst,
    cancelAltJump,
    setAltUp,
    emitAltScrollSequence,
  ]);

  const handleJumpToTurn = useCallback((target: TuiTurnSummary, allTurns: TuiTurnSummary[]) => {
    const term = xtermRef.current;
    if (!term) return;
    stopAltScrollBurst();
    cancelAltJump();

    if (!inAltBufferRef.current) {
      if (!jumpInNormalBuffer(term, allTurns, target.index)) {
        useAppStore.getState().showToast('未能在当前终端回滚缓冲区中确认该消息的位置', 'info');
      }
      term.focus();
      return;
    }

    const initialLines = readVisibleScreenLines(term);
    if (findTurnRow(initialLines, allTurns, target.index) >= 0) {
      term.focus();
      return;
    }
    if (readOnlyRef.current) {
      useAppStore.getState().showToast('只读终端无法滚动搜索 TUI 历史', 'info');
      return;
    }

    let direction = inferAltScrollDirection(initialLines, allTurns, target.index) ?? 'up';
    let reversed = false;
    let beforeStep = initialLines.join('\n');
    let lastFrame = beforeStep;
    let sentAt = 0;
    let changedAt = 0;
    let steps = 0;
    const maxSteps = 240;
    const redrawTimeoutMs = 600;
    const framePollMs = 12;
    const settleMs = 16;
    const ticksPerStep = Math.max(1, Math.min(4, Math.floor(term.rows / 10)));

    const finish = (found: boolean) => {
      cancelAltJump();
      if (!found) {
        useAppStore.getState().showToast('未能在当前 TUI 历史范围内确认该消息的位置', 'info');
      }
      term.focus();
    };

    const sendStep = () => {
      beforeStep = lastFrame;
      sentAt = changedAt = performance.now();
      steps += 1;
      if (direction === 'up') setAltUp(true);
      emitAltScrollSequence(term, direction, ticksPerStep);
      altJumpTimerRef.current = window.setTimeout(checkFrame, framePollMs);
    };

    const checkFrame = () => {
      if (!inAltBufferRef.current || readOnlyRef.current) {
        cancelAltJump();
        return;
      }
      const lines = readVisibleScreenLines(term);
      const frame = lines.join('\n');
      const now = performance.now();
      if (frame !== lastFrame) {
        lastFrame = frame;
        changedAt = now;
      }
      if (frame !== beforeStep && now - changedAt >= settleMs) {
        if (findTurnRow(lines, allTurns, target.index) >= 0) {
          finish(true);
        } else if (steps >= maxSteps) {
          finish(false);
        } else {
          sendStep();
        }
      } else if (now - sentAt >= redrawTimeoutMs) {
        if (frame !== beforeStep || reversed || steps >= maxSteps) {
          finish(false);
        } else {
          reversed = true;
          direction = direction === 'up' ? 'down' : 'up';
          sendStep();
        }
      } else {
        altJumpTimerRef.current = window.setTimeout(checkFrame, framePollMs);
      }
    };

    altJumpLabelTimerRef.current = window.setTimeout(() => {
      setJumpingLabel(`正在定位第 #${target.index} 条消息…`);
    }, 180);
    sendStep();
  }, [xtermRef, inAltBufferRef, readOnlyRef, stopAltScrollBurst, cancelAltJump, setAltUp, emitAltScrollSequence]);

  const onAltBufferChanged = useCallback((inAlt: boolean) => {
    setInAltBuffer(inAlt);
    if (!inAlt) {
      stopAltScrollBurst();
      cancelAltJump();
      setAltUp(false);
    }
  }, [stopAltScrollBurst, cancelAltJump, setAltUp]);

  const onAltWheel = useCallback((deltaY: number) => {
    if (!inAltBufferRef.current) return;
    cancelAltJump();
    if (deltaY < 0) {
      stopAltScrollBurst();
      setAltUp(true);
    }
  }, [inAltBufferRef, cancelAltJump, stopAltScrollBurst, setAltUp]);

  const disposeScrollControl = useCallback(() => {
    stopAltScrollBurst();
    cancelAltJump();
  }, [stopAltScrollBurst, cancelAltJump]);

  return {
    showScrollToBottom: inAltBuffer ? !readOnly && altScrolledUp : normalAwayFromBottom,
    jumpingLabel,
    setNormalAway: setNormalAwayFromBottom,
    setAltUp,
    cancelAltJump,
    triggerScrollToBottom,
    handleJumpToTurn,
    onAltBufferChanged,
    onAltWheel,
    disposeScrollControl,
  };
}
