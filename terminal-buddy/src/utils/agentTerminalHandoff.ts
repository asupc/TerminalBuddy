import {
  aiSessionGet,
  aiSessionResumeHistory,
  aiSessionStop,
  type AiSession,
} from '../services/tauri';
import { useAppStore, type NativeAgentTab } from '../stores/appStore';
import { resumeClaudeSession } from '../components/claude-history/resumeClaudeSession';
import { resumeCodexSession } from '../components/claude-history/resumeCodexSession';
import { resumeAntigravitySession } from '../components/claude-history/resumeAntigravitySession';
import { launchTerminalFromAgentTab } from './agentTabTerminalLaunch';

/**
 * 原生会话 → 原始 CLI 终端：
 * - 若底层已有 CLI `threadId`，优先以 `--resume <threadId>` 无损接管同一会话；
 * - 若会话正在运行，先优雅停止原生回合防止并发写同一会话文件；
 * - 若尚未产生底层线程（空会话），回退到「以此配置新建终端」。
 */
export async function handoffNativeSessionToTerminal(
  tab: NativeAgentTab,
  cachedSession?: AiSession | null,
): Promise<void> {
  const showToast = useAppStore.getState().showToast;
  const session = cachedSession ?? await aiSessionGet(tab.sessionId).catch(() => null);
  const workDir = session?.worktree?.path || session?.projectPath || tab.projectPath;
  const threadId = session?.threadId?.trim();

  if (session && ['running', 'approval', 'background', 'stopping'].includes(session.status)) {
    try {
      await aiSessionStop(tab.sessionId);
    } catch {
      // 忽略停止异常，继续尝试打开终端。
    }
  }

  if (!threadId) {
    await launchTerminalFromAgentTab(tab);
    showToast('当前会话尚未产生 CLI 线程，已按相同配置打开终端', 'info');
    return;
  }

  const vendorRef = session?.providerId && !session.providerId.startsWith('default:') && session.model
    ? {
        providerId: session.providerId,
        modelId: session.model,
        reasoningEffort: session.reasoningEffort ?? undefined,
      }
    : undefined;

  const target = {
    sessionId: threadId,
    title: session?.title || tab.title,
    projectDir: workDir,
  };

  if (tab.provider === 'claude') {
    await resumeClaudeSession(target, vendorRef, { forceNew: true });
  } else if (tab.provider === 'codex') {
    await resumeCodexSession(target, vendorRef);
  } else {
    const accountId = session?.providerId && !session.providerId.startsWith('default:')
      ? session.providerId
      : undefined;
    await resumeAntigravitySession(target, accountId !== undefined ? { accountId } : undefined);
  }
  showToast('已在 CLI 终端中接管当前会话', 'success');
}

/**
 * 原始 CLI 终端 → 原生会话：
 * 根据终端绑定的底层 CLI 会话 ID，通过 `aiSessionResumeHistory` 打开/定位对应的原生聊天标签页。
 */
export async function handoffTerminalToNativeSession(
  provider: 'claude' | 'codex' | 'antigravity',
  cliSessionId: string,
  fallbackTitle?: string,
): Promise<void> {
  const store = useAppStore.getState();
  const trimmedId = cliSessionId.trim();
  if (!trimmedId) {
    store.showToast('尚未检测到该终端的 CLI 会话 ID，请先发送一条消息后再切换', 'info');
    return;
  }
  const resumed = await aiSessionResumeHistory(provider, trimmedId);
  store.openAgentTab({
    key: `native:${resumed.id}`,
    shape: 'native',
    sessionId: resumed.id,
    provider: resumed.provider,
    title: resumed.title || fallbackTitle || `${provider.toUpperCase()} 会话`,
    projectPath: resumed.projectPath,
    model: resumed.model ?? undefined,
    openedAt: Date.now(),
  });
  store.showToast('已在原生会话中接管该 CLI 会话', 'success');
}
