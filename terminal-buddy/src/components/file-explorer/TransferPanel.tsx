import { FC, useMemo, useState } from 'react';
import { Copy, FolderOpen, X } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { openInExplorer } from '../../services/tauri';
import { supportsSystemExplorerOpen } from '../../services/platform';
import type { TransferItem } from '../../types';
import { AppContextMenu, AppContextMenuItem, AppContextMenuSeparator } from '../shared/context-menu';

function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

const statusLabels: Record<TransferItem['status'], string> = {
  active: '传输中',
  completed: '已完成',
  failed: '失败',
};

interface TransferPanelProps {
  terminalId: string;
  profileId?: string;
}

export const TransferPanel: FC<TransferPanelProps> = ({ terminalId, profileId }) => {
  const allTransfers = useAppStore((s) => s.transfers);
  const clearCompletedTransfers = useAppStore((s) => s.clearCompletedTransfers);
  const clearCompletedTransfersByProfile = useAppStore((s) => s.clearCompletedTransfersByProfile);
  const removeTransfer = useAppStore((s) => s.removeTransfer);

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; item: TransferItem } | null>(null);

  const transfers = useMemo(
    () => allTransfers.filter((t) => profileId ? t.profileId === profileId : t.terminalId === terminalId),
    [allTransfers, terminalId, profileId]
  );

  const sorted = useMemo(() =>
    [...transfers].sort((a, b) => {
    const order: Record<TransferItem['status'], number> = { active: 0, failed: 1, completed: 2 };
    return order[a.status] - order[b.status];
  }), [transfers]);

  const completedCount = transfers.filter((t) => t.status === 'completed').length;

  if (sorted.length === 0) {
    return (
      <div className="transfer-empty" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
        <span style={{ fontSize: 24, opacity: 0.4 }}>↓↑</span>
        <span>暂无传输记录</span>
        <span style={{ fontSize: 11, opacity: 0.6 }}>右键文件可下载，右键空白处可上传</span>
      </div>
    );
  }

  return (
    <div className="transfer-panel">
      {sorted.map((item) => (
        <div
          key={item.id}
          className={`transfer-item transfer-item-${item.status}`}
          onContextMenu={(e) => {
            e.preventDefault();
            setContextMenu({ x: e.clientX, y: e.clientY, item });
          }}
        >
          <div className="transfer-item-header">
            <span className="transfer-direction-icon">
              {item.direction === 'download' ? '↓' : '↑'}
            </span>
            <span className="transfer-item-name" title={item.remotePath}>
              {item.fileName}
            </span>
            <span className={`transfer-item-status transfer-status-${item.status}`}>
              {item.status === 'active'
                ? `${Math.round(item.percent)}%`
                : statusLabels[item.status]}
            </span>
          </div>
          {item.status === 'active' && (
            <div className="transfer-progress-bar">
              <div
                className="transfer-progress-fill"
                style={{ width: `${Math.min(item.percent, 100)}%` }}
              />
            </div>
          )}
          <div className="transfer-item-info">
            {item.status === 'active' && (
              <span>{formatSize(item.transferred)} / {formatSize(item.total)}</span>
            )}
            {item.status === 'completed' && (
              <span>{formatSize(item.total)}</span>
            )}
            {item.status === 'failed' && item.error && (
              <span className="transfer-error-text">{item.error}</span>
            )}
          </div>
          {(item.status === 'completed' || item.status === 'failed') && (
            <div className="transfer-item-actions">
              <span className="transfer-item-path" title={(item.direction === 'download' ? item.localPath : item.remotePath).replace(/\//g, '\\')}>
                {(item.direction === 'download' ? item.localPath : item.remotePath).replace(/\//g, '\\')}
              </span>
              <button onClick={() => removeTransfer(item.id)}>移除</button>
            </div>
          )}
        </div>
      ))}
      {completedCount > 0 && (
        <div className="transfer-footer">
          <button className="transfer-clear-btn" onClick={() => profileId ? clearCompletedTransfersByProfile(profileId) : clearCompletedTransfers(terminalId)}>
            清除已完成
          </button>
        </div>
      )}
      {contextMenu && (() => {
        const { item } = contextMenu;
        const canReveal = item.status === 'completed' && item.direction === 'download' && supportsSystemExplorerOpen();
        return (
          <AppContextMenu x={contextMenu.x} y={contextMenu.y} onClose={() => setContextMenu(null)} minWidth={180} ariaLabel="传输记录菜单">
            {canReveal && (
              <AppContextMenuItem icon={<FolderOpen size={14} strokeWidth={1.6} />} onClick={() => {
                const path = item.localPath.replace(/\//g, '\\');
                const sep = path.lastIndexOf('\\');
                const dir = sep >= 0 ? path.substring(0, sep) : path;
                openInExplorer(dir).catch(console.error);
              }}>
                在资源管理器中显示
              </AppContextMenuItem>
            )}
            <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
              navigator.clipboard.writeText(item.localPath).catch(() => {});
            }}>
              复制本地路径
            </AppContextMenuItem>
            <AppContextMenuItem icon={<Copy size={14} strokeWidth={1.6} />} onClick={() => {
              navigator.clipboard.writeText(item.remotePath).catch(() => {});
            }}>
              复制远程路径
            </AppContextMenuItem>
            {item.status !== 'active' && (
              <>
                <AppContextMenuSeparator />
                <AppContextMenuItem
                  icon={<X size={14} strokeWidth={1.6} />}
                  title="仅从列表移除该记录，不删除磁盘文件"
                  onClick={() => removeTransfer(item.id)}
                >
                  从列表移除该记录
                </AppContextMenuItem>
              </>
            )}
          </AppContextMenu>
        );
      })()}
    </div>
  );
};
