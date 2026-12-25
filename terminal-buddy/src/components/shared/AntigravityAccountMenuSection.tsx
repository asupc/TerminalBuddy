import { type FC } from 'react';
import { Settings2 } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { AgentIcon } from '../agent-chat/AgentIcon';
import {
  AppContextMenuItem,
  AppContextMenuLabel,
  AppContextMenuSeparator,
} from './context-menu';

interface AntigravityAccountMenuSectionProps {
  /** 分组/子菜单标题：启动场景默认「Antigravity 账号」，历史恢复可传「指定账号恢复」。 */
  title?: string;
  /** flat 在一级菜单平铺展开（项目启动场景）或 submenu 收进一个子菜单项（默认）。 */
  mode?: 'submenu' | 'flat';
  /** 选择某个账号启动：`null` 表示系统当前默认登录态，否则为已录入账号 ID。 */
  onPickAccount: (accountId: string | null) => void;
  /** 跳转到设置页管理 Antigravity 多账号。 */
  onManageAccounts: () => void;
  /** @deprecated 兼容旧调用参数。 */
  itemClassName?: string;
  /** @deprecated 兼容旧调用参数。 */
  separatorClassName?: string;
}

/**
 * Antigravity 账号菜单区：默认收进子菜单；flat 模式带分组标题在一级菜单平铺全部账号，
 * 底部常驻「管理/配置 Antigravity 账号…」入口。账号标签使用统一 badge 样式，不再出现裸文本。
 */
export const AntigravityAccountMenuSection: FC<AntigravityAccountMenuSectionProps> = ({
  title = 'Antigravity 账号',
  mode = 'submenu',
  onPickAccount,
  onManageAccounts,
}) => {
  const accountState = useAppStore(s => s.antigravityAccountState);
  const accounts = accountState?.accounts ?? [];

  const accountRows = (
    <>
      {accounts.map(account => {
        const badges = [account.planTier, account.isDefault ? '默认' : ''].filter(Boolean);
        return (
          <AppContextMenuItem
            key={account.id}
            icon={<AgentIcon provider="antigravity" />}
            dataAgent="antigravity"
            badge={badges.length > 0 ? badges.join(' · ') : undefined}
            title={account.email ? `${account.alias} (${account.email})` : account.alias}
            onClick={() => onPickAccount(account.id)}
          >
            {account.alias}
          </AppContextMenuItem>
        );
      })}
      <AppContextMenuItem
        icon={<AgentIcon provider="antigravity" />}
        dataAgent="antigravity"
        title="使用本机系统当前登录的 agy 账号"
        onClick={() => onPickAccount(null)}
      >
        {accounts.length > 0 ? '系统默认登录' : '默认账号启动'}
      </AppContextMenuItem>
      <AppContextMenuSeparator />
      <AppContextMenuItem
        icon={<Settings2 size={14} strokeWidth={1.6} />}
        onClick={() => onManageAccounts()}
      >
        {accounts.length === 0 ? '配置 Antigravity 账号…' : '管理 Antigravity 账号…'}
      </AppContextMenuItem>
    </>
  );

  if (mode === 'flat') {
    return (
      <>
        <AppContextMenuLabel>{title}</AppContextMenuLabel>
        {accountRows}
      </>
    );
  }

  return (
    <AppContextMenuItem
      icon={<AgentIcon provider="antigravity" />}
      submenu={accountRows}
    >
      {title}
    </AppContextMenuItem>
  );
};
