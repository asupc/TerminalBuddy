import type { MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { acknowledgeTerminalOutput, resizeTerminal } from '../../services/tauri';
import { useAppStore } from '../../stores/appStore';
import { isLightBackground, normalizeAnsiForLightBackground, type TerminalColors } from '../../utils/terminalTheme';
import { adaptCodexInputBackground } from './instance-utils';
import { allowsTerminalAutocomplete, type AutocompleteState } from './terminal-helpers';

const MAX_TERMINAL_WRITE_BACKLOG_CHARS = 512_000;
const MAX_PRE_OPEN_BUFFER_CHARS = 256_000;
const MAX_PENDING_LIVE_OUTPUT_CHARS = 256_000;
const ACK_CHUNK_CHARS = 32 * 1024;
const ACK_IDLE_FLUSH_MS = 100;

function trimBufferedOutput(
  list: string[],
  totalChars: number,
  limit: number,
  acknowledge: (chars: number) => void,
): number {
  while (totalChars > limit && list.length > 1) {
    const dropped = list.shift()!;
    totalChars -= dropped.length;
    acknowledge(dropped.length);
  }
  return totalChars;
}

export function createPtyResizeQueue(deps: {
  terminalId: string;
  isDisposed: () => boolean;
  visibleRef: MutableRefObject<boolean>;
  lastPtyDimensionsRef: MutableRefObject<{ rows: number; cols: number } | null>;
}) {
  let resizeInFlight = false;
  let pendingPtyResize: { rows: number; cols: number } | null = null;

  const flushPtyResize = async () => {
    if (resizeInFlight || deps.isDisposed()) return;
    resizeInFlight = true;
    try {
      while (!deps.isDisposed() && pendingPtyResize) {
        if (!deps.visibleRef.current) {
          pendingPtyResize = null;
          break;
        }
        const next = pendingPtyResize;
        pendingPtyResize = null;
        deps.lastPtyDimensionsRef.current = next;
        try {
          await resizeTerminal(deps.terminalId, next.rows, next.cols);
        } catch { /* terminal may have closed while the resize was queued */ }
      }
    } finally {
      resizeInFlight = false;
      if (!deps.isDisposed() && pendingPtyResize) void flushPtyResize();
    }
  };

  const queuePtyResize = (rows: number, cols: number, redeclare = false) => {
    if (deps.isDisposed() || !deps.visibleRef.current || rows < 1 || cols < 1) return;
    const next = { rows, cols };
    const pending = pendingPtyResize;
    const last = deps.lastPtyDimensionsRef.current;
    if (!redeclare) {
      if (pending?.rows === rows && pending.cols === cols) return;
      if (last?.rows === rows && last.cols === cols) {
        pendingPtyResize = null;
        return;
      }
    }
    pendingPtyResize = next;
    void flushPtyResize();
  };

  return {
    queuePtyResize,
    clearPending: () => { pendingPtyResize = null; },
  };
}

export function createTerminalOutputPipeline(deps: {
  terminalId: string;
  isDisposed: () => boolean;
  xtermRef: MutableRefObject<Terminal | null>;
  colorThemeRef: MutableRefObject<TerminalColors | undefined>;
  codexTuiRef: MutableRefObject<boolean>;
  autocompleteRef: MutableRefObject<AutocompleteState | null>;
  clearAutocomplete: () => void;
}) {
  let unsentAckCharCount = 0;
  let ackFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingWriteChars = 0;
  const preOpenOutputBuffer: string[] = [];
  const pendingLiveOutput: string[] = [];
  let preOpenChars = 0;
  let pendingLiveChars = 0;
  let terminalOutputAttached = false;
  let workingDebounce: ReturnType<typeof setTimeout> | null = null;
  let workingFallback: ReturnType<typeof setTimeout> | null = null;

  const checkBufferForPrompt = () => {
    if (deps.isDisposed() || !deps.xtermRef.current) return false;
    const buf = deps.xtermRef.current.buffer.active;
    const absY = buf.baseY + buf.cursorY;
    for (let offset = 0; offset <= 2; offset++) {
      const line = buf.getLine(absY - offset);
      if (line && /(?:PS )?([A-Za-z]:\\[^\s>]*)>/.test(line.translateToString(true))) return true;
    }
    return false;
  };

  const checkWorkingState = () => {
    if (deps.isDisposed()) return;
    if (checkBufferForPrompt()) {
      useAppStore.getState().setTerminalFallbackWorking(deps.terminalId, false);
      if (workingFallback) clearTimeout(workingFallback);
    }
  };

  const flushPendingAck = () => {
    if (ackFlushTimer !== null) {
      clearTimeout(ackFlushTimer);
      ackFlushTimer = null;
    }
    if (unsentAckCharCount <= 0) return;
    const count = unsentAckCharCount;
    unsentAckCharCount = 0;
    acknowledgeTerminalOutput(deps.terminalId, count).catch(() => {});
  };

  const acknowledgeRendered = (charCount: number) => {
    if (deps.isDisposed() || charCount <= 0) return;
    unsentAckCharCount += charCount;
    if (unsentAckCharCount >= ACK_CHUNK_CHARS) {
      flushPendingAck();
    } else if (ackFlushTimer === null) {
      ackFlushTimer = setTimeout(flushPendingAck, ACK_IDLE_FLUSH_MS);
    }
  };

  const writeTerminalOutput = (output: string) => {
    if (deps.isDisposed() || !output) return;
    const term = deps.xtermRef.current;
    if (!term) {
      preOpenOutputBuffer.push(output);
      preOpenChars = trimBufferedOutput(
        preOpenOutputBuffer,
        preOpenChars + output.length,
        MAX_PRE_OPEN_BUFFER_CHARS,
        acknowledgeRendered,
      );
      return;
    }
    if (pendingWriteChars >= MAX_TERMINAL_WRITE_BACKLOG_CHARS) {
      acknowledgeRendered(output.length);
      return;
    }

    const currentTheme = deps.colorThemeRef.current;
    const lightBackground = !!currentTheme?.lightOptimized
      || isLightBackground(currentTheme?.background || '#1e1e1e');
    const tuiAdaptedOutput = deps.codexTuiRef.current
      ? adaptCodexInputBackground(output, lightBackground)
      : output;
    const renderedOutput = normalizeAnsiForLightBackground(tuiAdaptedOutput, lightBackground);

    const outputLen = output.length;
    pendingWriteChars += outputLen;
    term.write(renderedOutput, () => {
      if (deps.isDisposed()) return;
      pendingWriteChars = Math.max(0, pendingWriteChars - outputLen);
      if (deps.autocompleteRef.current && !allowsTerminalAutocomplete(term)) {
        deps.clearAutocomplete();
      }
      acknowledgeRendered(outputLen);
    });
  };

  const handleOutput = (output: string) => {
    if (deps.isDisposed() || !output) return;
    if (!deps.codexTuiRef.current && /OpenAI Codex|codex-cli/.test(output)) {
      deps.codexTuiRef.current = true;
    }
    writeTerminalOutput(output);
    if (workingDebounce) clearTimeout(workingDebounce);
    if (workingFallback) clearTimeout(workingFallback);
    workingDebounce = setTimeout(checkWorkingState, 300);
    workingFallback = setTimeout(() => {
      if (!deps.isDisposed()) {
        useAppStore.getState().setTerminalFallbackWorking(deps.terminalId, false);
      }
    }, 1500);
  };

  return {
    handleOutput,
    handleLiveOutput: (output: string) => {
      if (terminalOutputAttached) {
        handleOutput(output);
      } else if (output) {
        pendingLiveOutput.push(output);
        pendingLiveChars = trimBufferedOutput(
          pendingLiveOutput,
          pendingLiveChars + output.length,
          MAX_PENDING_LIVE_OUTPUT_CHARS,
          acknowledgeRendered,
        );
      }
    },
    flushPreOpen: () => {
      if (preOpenOutputBuffer.length === 0) return;
      const combined = preOpenOutputBuffer.join('');
      preOpenOutputBuffer.length = 0;
      preOpenChars = 0;
      writeTerminalOutput(combined);
    },
    clearPreOpen: () => {
      preOpenOutputBuffer.length = 0;
      preOpenChars = 0;
    },
    setAttached: (attached: boolean) => { terminalOutputAttached = attached; },
    flushPendingLiveOutput: () => {
      terminalOutputAttached = true;
      if (pendingLiveOutput.length === 0) return;
      const pending = pendingLiveOutput.join('');
      pendingLiveOutput.length = 0;
      pendingLiveChars = 0;
      handleOutput(pending);
    },
    dispose: () => {
      if (workingDebounce) { clearTimeout(workingDebounce); workingDebounce = null; }
      if (workingFallback) { clearTimeout(workingFallback); workingFallback = null; }
      unsentAckCharCount += pendingWriteChars + preOpenChars + pendingLiveChars;
      pendingWriteChars = 0;
      preOpenChars = 0;
      pendingLiveChars = 0;
      flushPendingAck();
      preOpenOutputBuffer.length = 0;
      pendingLiveOutput.length = 0;
    },
  };
}
