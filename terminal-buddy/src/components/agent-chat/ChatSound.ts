/** 原生会话完成与待审批提示音（Web Audio API 零外部资源合成）与静音开关持久化。 */

const GLOBAL_SOUND_KEY = 'tb-agent-sound-enabled-v1';
const MUTED_SESSIONS_KEY = 'tb-agent-muted-sessions-v1';

let audioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctx();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function isGlobalSoundEnabled(): boolean {
  try {
    const raw = localStorage.getItem(GLOBAL_SOUND_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function setGlobalSoundEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(GLOBAL_SOUND_KEY, enabled ? '1' : '0');
  } catch {
    // 忽略存储异常
  }
}

function readMutedSet(): Set<string> {
  try {
    const raw = localStorage.getItem(MUTED_SESSIONS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

export function isSessionMuted(sessionId: string): boolean {
  return readMutedSet().has(sessionId);
}

export function toggleSessionMute(sessionId: string): boolean {
  const set = readMutedSet();
  let muted: boolean;
  if (set.has(sessionId)) {
    set.delete(sessionId);
    muted = false;
  } else {
    set.add(sessionId);
    muted = true;
  }
  try {
    localStorage.setItem(MUTED_SESSIONS_KEY, JSON.stringify(Array.from(set).slice(-200)));
  } catch {
    // 忽略存储异常
  }
  return muted;
}

function playToneSequence(notes: { freq: number; delay: number; duration: number; gain: number }[]): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  const now = ctx.currentTime;
  for (const note of notes) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(note.freq, now + note.delay);
    gain.gain.setValueAtTime(0.0001, now + note.delay);
    gain.gain.exponentialRampToValueAtTime(note.gain, now + note.delay + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + note.delay + note.duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now + note.delay);
    osc.stop(now + note.delay + note.duration + 0.02);
  }
}

/** 回合完成柔和双音提示（仅在未静音且页面处于后台或非活跃状态时播放）。 */
export function playTurnCompleteSound(sessionId: string, force = false): void {
  if (!isGlobalSoundEnabled() || isSessionMuted(sessionId)) return;
  if (!force && typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()) {
    return;
  }
  playToneSequence([
    { freq: 523.25, delay: 0, duration: 0.14, gain: 0.07 },
    { freq: 659.25, delay: 0.11, duration: 0.22, gain: 0.07 },
  ]);
}

/** 待审批提醒音（略微明亮的三音提醒）。 */
export function playApprovalSound(sessionId: string, force = false): void {
  if (!isGlobalSoundEnabled() || isSessionMuted(sessionId)) return;
  if (!force && typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()) {
    return;
  }
  playToneSequence([
    { freq: 587.33, delay: 0, duration: 0.12, gain: 0.08 },
    { freq: 783.99, delay: 0.11, duration: 0.12, gain: 0.08 },
    { freq: 880.0, delay: 0.22, duration: 0.2, gain: 0.07 },
  ]);
}
