import { useCallback } from 'react';
import { aiSessionResumeHistory, type ClaudeSessionItem } from '../../services/tauri';
import { getAppSettings } from '../../utils/settings';
import { openExistingAgentSession } from '../../utils/openAgentChat';
import { sessionHistory } from '../../services/sessionHistory';
import { runWithToast } from '../../utils/asyncAction';
import { resumeAntigravitySession } from './resumeAntigravitySession';
import type { ClaudeVendorRef } from './resumeClaudeSession';
import type { SessionHistoryProvider } from '../../types';

export interface UseAgentSessionActionsOptions {
  provider: SessionHistoryProvider;
  isLiveSession: (sessionId: string) => boolean;
  onRefresh: () => Promise<void>;
  onAfterResume?: () => void;
}

const sessionTitle = (item: ClaudeSessionItem): string => item.customTitle || item.title;

const detectAntigravityProviderId = (filePath?: string | null): string => {
  if (!filePath) return 'default:antigravity';
  const match = filePath.match(/[\\/]antigravity-profiles[\\/]([^\\/]+)[\\/]/i);
  return match?.[1] ? `antigravity:${match[1]}` : 'default:antigravity';
};

/**
 * 侧边栏会话历史与底部状态栏历史浮层共用的会话操作集合：
 * 恢复会话 / 指定模型或账号恢复 / 收藏与归档 / 重命名 / 批量删除。
 */
export function useAgentSessionActions({
  provider,
  isLiveSession,
  onRefresh,
  onAfterResume,
}: UseAgentSessionActionsOptions) {
  const history = sessionHistory(provider);

  const resume = useCallback(async (item: ClaudeSessionItem, vendorRef?: ClaudeVendorRef) => {
    const title = sessionTitle(item);
    await runWithToast(async () => {
      if (!isLiveSession(item.sessionId) && getAppSettings().nativeChatSessions) {
        const providerId = provider === 'antigravity'
          ? (vendorRef?.providerId || detectAntigravityProviderId(item.filePath))
          : (vendorRef?.providerId || null);
        const session = await aiSessionResumeHistory(
          provider,
          item.sessionId,
          providerId,
          vendorRef?.modelId || null,
          vendorRef?.reasoningEffort,
        );
        openExistingAgentSession(session);
      } else {
        await history.resume(
          {
            sessionId: item.sessionId,
            title,
            projectDir: item.projectDir,
            ...(vendorRef ? {} : { filePath: item.filePath }),
          },
          vendorRef,
        );
      }
      onAfterResume?.();
    }, { errorPrefix: '恢复会话失败' });
  }, [history, isLiveSession, onAfterResume, provider]);

  const resumeAntigravityWithAccount = useCallback(async (
    item: ClaudeSessionItem,
    accountId: string | null,
  ) => {
    await runWithToast(async () => {
      if (!isLiveSession(item.sessionId) && getAppSettings().nativeChatSessions) {
        const session = await aiSessionResumeHistory(
          'antigravity',
          item.sessionId,
          accountId ? `antigravity:${accountId}` : 'default:antigravity',
          null,
        );
        openExistingAgentSession(session);
      } else {
        await resumeAntigravitySession(
          { sessionId: item.sessionId, title: sessionTitle(item), projectDir: item.projectDir, filePath: item.filePath },
          { accountId },
        );
      }
      onAfterResume?.();
    }, { errorPrefix: '恢复会话失败' });
  }, [isLiveSession, onAfterResume]);

  const toggleFlag = useCallback(async (
    item: ClaudeSessionItem,
    flags: { starred?: boolean; archived?: boolean },
  ) => {
    await runWithToast(async () => {
      await history.setFlags(item.sessionId, flags);
      await onRefresh();
    }, { errorPrefix: '操作失败' });
  }, [history, onRefresh]);

  const rename = useCallback(async (item: ClaudeSessionItem, nextTitle: string) => {
    const trimmed = nextTitle.trim();
    if (!trimmed || trimmed === sessionTitle(item)) return;
    await runWithToast(async () => {
      await history.rename(item.sessionId, trimmed);
      await onRefresh();
    }, { errorPrefix: '重命名失败' });
  }, [history, onRefresh]);

  const deleteMany = useCallback(async (targets: ClaudeSessionItem[]): Promise<boolean> => {
    if (targets.length === 0) return false;
    const result = await runWithToast(async () => {
      await history.deleteMany(targets.map(item => item.sessionId));
      return true;
    }, {
      success: `已删除 ${targets.length} 条记录`,
      errorPrefix: '删除失败',
    });
    if (result) {
      await onRefresh();
      return true;
    }
    return false;
  }, [history, onRefresh]);

  return {
    resume,
    resumeAntigravityWithAccount,
    toggleFlag,
    rename,
    deleteMany,
  };
}
