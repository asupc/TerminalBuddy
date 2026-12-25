import { useEffect, useState, type FC } from 'react';
import { Copy, Download, MessageSquare, Pin, SquareTerminal, Terminal, Trash2, X } from 'lucide-react';
import { aiSessionDelete, aiSessionGet, type AiSession } from '../../services/tauri';
import { useAppStore, type NativeAgentTab } from '../../stores/appStore';
import { describeAgentLaunchConfig, launchTerminalFromAgentTab } from '../../utils/agentTabTerminalLaunch';
import { handoffNativeSessionToTerminal } from '../../utils/agentTerminalHandoff';
import { downloadSessionMarkdown } from '../agent-chat/ChatExport';
import { showConfirmWithCheckbox } from '../../services/dialog';
import {
  AppContextMenu,
  AppContextMenuItem,
  AppContextMenuLabel,
  AppContextMenuSeparator,
} from '../shared/context-menu';

interface AgentTabContextMenuProps {
  x: number;
  y: number;
  tab: NativeAgentTab;
  onClose: () => void;
  onTogglePin?: () => void;
}

/**
 * 原生会话标签的右键菜单：所有宿主统一包含置顶；删除统一走确认框（可勾选删除前导出 Markdown 备份），
 * 不再单独平铺「先导出再删除」和免确认「删除会话」两个并排项。
 */
export const AgentTabContextMenu: FC<AgentTabContextMenuProps> = ({ x, y, tab, onClose, onTogglePin }) => {
  const closeAgentTab = useAppStore(state => state.closeAgentTab);
  const setActiveAgentTab = useAppStore(state => state.setActiveAgentTab);
  const showToast = useAppStore(state => state.showToast);
  // 供应商与模型只用于说明「以此配置新建终端」会沿用哪套配置。
  const [session, setSession] = useState<AiSession | null>(null);
  useEffect(() => {
    let disposed = false;
    aiSessionGet(tab.sessionId)
      .then(value => { if (!disposed) setSession(value); })
      .catch(() => {});
    return () => { disposed = true; };
  }, [tab.sessionId]);

  const providerLabel = tab.provider === 'codex' ? 'Codex' : tab.provider === 'antigravity' ? 'Antigravity' : 'Claude Code';
  const configLabel = session?.providerName || session?.model || tab.model || '服务端默认配置';
  const launchHint = describeAgentLaunchConfig(session);

  const exportMarkdown = async () => {
    onClose();
    try {
      const full = session ?? await aiSessionGet(tab.sessionId);
      const file = downloadSessionMarkdown(full);
      showToast(`已导出 ${file}`, 'success');
    } catch (reason) {
      showToast('导出失败：' + String(reason), 'error');
    }
  };

  const confirmDeleteSession = async () => {
    onClose();
    const { confirmed, checked } = await showConfirmWithCheckbox(
      `确定删除会话「${tab.title}」吗？底层 AI 会话记录将被删除。`,
      {
        title: '删除会话',
        confirmText: '删除',
        cancelText: '取消',
        danger: true,
        checkboxLabel: '删除前导出为 Markdown 备份',
        checkboxDefault: true,
      },
    );
    if (!confirmed) return;
    try {
      if (checked) {
        const full = session ?? await aiSessionGet(tab.sessionId);
        const file = downloadSessionMarkdown(full);
        showToast(`已导出 ${file}，正在删除会话`, 'success');
      }
      await aiSessionDelete(tab.sessionId);
      closeAgentTab(tab.key);
    } catch (reason) {
      showToast('导出或删除会话失败（未继续执行删除）：' + String(reason), 'error');
    }
  };

  const handleTogglePin = () => {
    if (onTogglePin) onTogglePin();
    else useAppStore.getState().updateAgentTab(tab.key, { pinned: !tab.pinned });
  };

  return (
    <AppContextMenu x={x} y={y} onClose={onClose} ariaLabel="AI 会话菜单">
      <AppContextMenuLabel header title={`${providerLabel} · ${tab.projectPath}`}>
        {providerLabel} · {configLabel}
      </AppContextMenuLabel>
      <AppContextMenuItem icon={<MessageSquare size={14} strokeWidth={1.6} />} onClick={() => { setActiveAgentTab(tab.key); onClose(); }}>
        打开会话
      </AppContextMenuItem>
      <AppContextMenuItem icon={<Terminal size={14} strokeWidth={1.6} />} title="使用底层 CLI 会话 ID 在终端中无损接管继续对话" onClick={() => {
        onClose();
        void handoffNativeSessionToTerminal(tab, session).catch(err => {
          showToast(`切换至 CLI 终端失败：${String(err)}`, 'error');
        });
      }}>
        接管到终端
      </AppContextMenuItem>
      <AppContextMenuItem
        icon={<SquareTerminal size={14} strokeWidth={1.6} />}
        badge={!launchHint.exact ? '基础命令' : undefined}
        title={launchHint.hint}
        onClick={() => {
          onClose();
          void launchTerminalFromAgentTab(tab);
        }}
      >
        以此配置新建终端
      </AppContextMenuItem>
      <AppContextMenuSeparator />
      <AppContextMenuItem icon={<Pin size={14} strokeWidth={1.6} />} onClick={() => { handleTogglePin(); onClose(); }}>
        {tab.pinned ? '取消置顶' : '置顶'}
      </AppContextMenuItem>
      <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
        navigator.clipboard.writeText(tab.projectPath).catch(() => {});
      }}>
        复制项目路径
      </AppContextMenuItem>
      <AppContextMenuItem icon={<Download size={14} strokeWidth={1.6} />} hint=".md" onClick={() => { void exportMarkdown(); }}>
        导出为 Markdown…
      </AppContextMenuItem>
      <AppContextMenuSeparator />
      <AppContextMenuItem icon={<X size={14} strokeWidth={1.6} />} onClick={() => { closeAgentTab(tab.key); onClose(); }}>
        关闭标签
      </AppContextMenuItem>
      <AppContextMenuSeparator />
      <AppContextMenuItem
        icon={<Trash2 size={14} strokeWidth={1.6} />}
        danger
        onClick={() => { void confirmDeleteSession(); }}
      >
        删除会话…
      </AppContextMenuItem>
    </AppContextMenu>
  );
};
