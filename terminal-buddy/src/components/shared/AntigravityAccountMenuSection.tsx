import { type FC, useEffect } from 'react';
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
  /** 选择默认/本机授权账号下的具体模型启动（flat 模式自动展开可选模型时调用）。 */
  onPickModel?: (accountId: string | null, modelId: string) => void;
  /** 跳转到设置页管理 Antigravity 多账号。 */
  onManageAccounts: () => void;
  /** @deprecated 兼容旧调用参数。 */
  itemClassName?: string;
  /** @deprecated 兼容旧调用参数。 */
  separatorClassName?: string;
}

/**
 * Antigravity 账号菜单区：
 * - flat 模式（项目启动场景）：当已设定默认账号，或尚未添加任何账号且本机已有授权时，
 *   直接在一级菜单平铺该账号缓存的可选模型（与 Claude/Codex 默认供应商一致），其余账号收进「其他账号 / 启动项 ›」。
 * - submenu 模式（历史恢复等）：收进子菜单展示账号列表。
 */
export const AntigravityAccountMenuSection: FC<AntigravityAccountMenuSectionProps> = ({
  title = 'Antigravity 账号',
  mode = 'submenu',
  onPickAccount,
  onPickModel,
  onManageAccounts,
}) => {
  const accountState = useAppStore(s => s.antigravityAccountState);
  const modelsByProvider = useAppStore(s => s.antigravityModelsByProvider);
  const catalogLoaded = useAppStore(s => s.antigravityCatalogLoaded);
  const refreshAntigravityAccounts = useAppStore(s => s.refreshAntigravityAccounts);
  const refreshAntigravityModels = useAppStore(s => s.refreshAntigravityModels);
  const accounts = accountState?.accounts ?? [];

  useEffect(() => {
    if (mode !== 'flat' || !onPickModel) return;
    if (!accountState) {
      void refreshAntigravityAccounts();
    } else if (!catalogLoaded) {
      void refreshAntigravityModels();
    }
  }, [mode, onPickModel, accountState, catalogLoaded, refreshAntigravityAccounts, refreshAntigravityModels]);

  const manageItem = (
    <AppContextMenuItem
      icon={<Settings2 size={14} strokeWidth={1.6} />}
      onClick={() => onManageAccounts()}
    >
      {accounts.length === 0 ? '配置 Antigravity 账号…' : '管理 Antigravity 账号…'}
    </AppContextMenuItem>
  );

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
      {manageItem}
    </>
  );

  if (mode === 'flat') {
    const defaultAccount = accounts.find(a => a.isDefault) ?? null;
    const localModels = (modelsByProvider['default:antigravity'] ?? []).filter(m => m.id.trim().length > 0);
    const expandLocal = !defaultAccount && accounts.length === 0
      && (accountState?.hasLocalAuth === true || (accountState?.hasLocalAuth === undefined && localModels.length > 0));
    if ((defaultAccount || expandLocal) && onPickModel) {
      const targetAccountId = defaultAccount ? defaultAccount.id : null;
      const targetProviderId = defaultAccount ? `antigravity:${defaultAccount.id}` : 'default:antigravity';
      const cachedModels = (modelsByProvider[targetProviderId] ?? []).filter(m => m.id.trim().length > 0);
      const otherAccounts = defaultAccount
        ? accounts.filter(a => a.id !== defaultAccount.id)
        : [];
      const headerLabel = defaultAccount
        ? `Antigravity 模型 · ${defaultAccount.alias}（默认）`
        : 'Antigravity 模型 · 本机授权';
      const headerTitle = defaultAccount
        ? `默认账号：${defaultAccount.email ? `${defaultAccount.alias} (${defaultAccount.email})` : defaultAccount.alias}`
        : '检测到本机已有 agy 登录授权';
      const badges = defaultAccount ? [defaultAccount.planTier, '默认'].filter(Boolean) : [];
      return (
        <>
          <AppContextMenuLabel title={headerTitle}>
            <span className="claude-model-menu-agent-label">
              <AgentIcon provider="antigravity" />
              {headerLabel}
            </span>
          </AppContextMenuLabel>
          {cachedModels.length > 0 ? (
            cachedModels.map(model => (
              <AppContextMenuItem
                key={model.id}
                icon={<AgentIcon provider="antigravity" />}
                dataAgent="antigravity"
                mono
                title={model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id}
                onClick={() => onPickModel(targetAccountId, model.id)}
              >
                {model.label || model.id}
              </AppContextMenuItem>
            ))
          ) : (
            <AppContextMenuItem
              icon={<AgentIcon provider="antigravity" />}
              dataAgent="antigravity"
              badge={badges.length > 0 ? badges.join(' · ') : undefined}
              title="尚未缓存模型列表，启动后会自动获取并缓存"
              onClick={() => onPickAccount(targetAccountId)}
            >
              {defaultAccount ? `${defaultAccount.alias}（默认模型）` : '默认账号启动'}
            </AppContextMenuItem>
          )}
          {defaultAccount ? (
            <AppContextMenuItem
              icon={<AgentIcon provider="antigravity" />}
              dataAgent="antigravity"
              submenu={(
                <>
                  {otherAccounts.map(account => {
                    const otherBadges = [account.planTier].filter(Boolean);
                    return (
                      <AppContextMenuItem
                        key={account.id}
                        icon={<AgentIcon provider="antigravity" />}
                        dataAgent="antigravity"
                        badge={otherBadges.length > 0 ? otherBadges.join(' · ') : undefined}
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
                    系统默认登录
                  </AppContextMenuItem>
                  <AppContextMenuSeparator />
                  {manageItem}
                </>
              )}
            >
              其他账号 / 启动项
            </AppContextMenuItem>
          ) : (
            manageItem
          )}
        </>
      );
    }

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
