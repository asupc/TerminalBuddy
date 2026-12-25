import { type FC, useMemo } from 'react';
import { Cpu, ServerCog, Sparkles } from 'lucide-react';
import { useAppStore } from '../../stores/appStore';
import { codexModelVariants, type LlmLaunchModel, type LlmLaunchTarget } from '../../services/tauri';
import {
  AppContextMenuItem,
  AppContextMenuLabel,
  AppContextMenuSeparator,
} from './context-menu';

type ModelMenuTarget = Omit<LlmLaunchTarget, 'models'> & {
  models: (LlmLaunchModel & { reasoningEffort?: string })[];
};
type PickModel = (providerId: string, modelId: string, reasoningEffort?: string) => void;

interface ClaudeModelMenuSectionProps {
  source?: 'claude' | 'codex';
  /**
   * flat-default：默认供应商模型在一级平铺（项目启动场景一键直达），非默认供应商收进「其他供应商 ›」。
   * submenu：整块模型列表收进一个子菜单项（切换模型恢复 / 指定模型恢复场景）。
   */
  mode?: 'flat-default' | 'submenu';
  /** 菜单区标题 / 子菜单项名称。 */
  title?: string;
  onPickModel: PickModel;
  onGotoProviders: () => void;
  currentModel?: { providerId?: string | null; modelId?: string | null };
  /** @deprecated 兼容旧调用参数，统一菜单样式下不再使用。 */
  itemClassName?: string;
  /** @deprecated 兼容旧调用参数。 */
  separatorClassName?: string;
  /** 子菜单浮层附加类名（浮层内继续弹菜单时用于提升 z-index）。 */
  submenuClassName?: string;
}

/**
 * Claude / Codex 模型菜单区（项目启动、会话切换模型、历史指定模型恢复共用）。
 * 统一使用 AppContextMenuItem：14px 图标槽、右侧推理强度 hint、当前模型勾选态。
 */
export const ClaudeModelMenuSection: FC<ClaudeModelMenuSectionProps> = ({
  source = 'claude',
  mode = 'submenu',
  title = '模型',
  onPickModel,
  onGotoProviders,
  currentModel,
}) => {
  const claudeTargets = useAppStore(s => s.claudeLaunchTargets);
  const claudeLoaded = useAppStore(s => s.claudeLaunchTargetsLoaded);
  const codexState = useAppStore(s => s.codexProviderState);
  const targets = useMemo<ModelMenuTarget[]>(() => {
    // 后端异常 / 演示运行时可能给出非数组，右键菜单不能因此整块崩溃。
    if (source === 'claude') return Array.isArray(claudeTargets) ? claudeTargets : [];
    return (codexState?.providers ?? []).map(provider => ({
      providerId: provider.id, providerName: provider.name, isDefault: codexState?.activeProviderId === provider.id,
      models: codexModelVariants(provider).map(({ id, effort }) => ({
        id,
        effort: effort || '默认',
        contextWindow: provider.contextWindow,
        reasoningEffort: provider.modelVariants?.length ? effort : undefined,
      })),
    }));
  }, [source, claudeTargets, codexState]);
  const loaded = source === 'claude' ? claudeLoaded : codexState !== null;

  const defaultTarget = targets.find(target => target.isDefault);
  const otherTargets = targets.filter(target => !target.isDefault);
  const currentModelId = currentModel?.modelId?.trim() || null;
  const currentProviderId = currentModel?.providerId?.trim() || null;

  const isCurrentModel = (target: ModelMenuTarget, modelId: string) => {
    if (currentModelId === null) return false;
    const modelMatches = modelId.trim().toLowerCase() === currentModelId.toLowerCase();
    const providerMatches = currentProviderId !== null
      ? target.providerId === currentProviderId
      : target.isDefault;
    return modelMatches && providerMatches;
  };

  const renderModelRows = (target: ModelMenuTarget) => {
    if (target.models.length === 0) {
      return (
        <AppContextMenuItem disabled icon={<Sparkles size={14} strokeWidth={1.6} />}>
          暂无可用模型
        </AppContextMenuItem>
      );
    }
    return target.models.map(model => {
      const isCurrent = isCurrentModel(target, model.id);
      return (
        <AppContextMenuItem
          key={JSON.stringify([model.id, model.reasoningEffort])}
          icon={<Sparkles size={14} strokeWidth={1.6} />}
          mono
          checked={isCurrent}
          disabled={isCurrent}
          hint={model.effort}
          badge={isCurrent ? '当前' : undefined}
          title={isCurrent ? `当前正在使用：${model.id}（${model.effort}）` : `${model.id}（${model.effort}）`}
          onClick={() => onPickModel(target.providerId, model.id, model.reasoningEffort)}
        >
          {model.id}
        </AppContextMenuItem>
      );
    });
  };

  const gotoProvidersItem = (
    <AppContextMenuItem
      icon={<ServerCog size={14} strokeWidth={1.6} />}
      onClick={() => onGotoProviders()}
    >
      配置模型供应商…
    </AppContextMenuItem>
  );

  if (mode === 'flat-default') {
    if (!loaded || targets.length === 0) {
      return (
        <>
          <AppContextMenuLabel>{title}</AppContextMenuLabel>
          {gotoProvidersItem}
        </>
      );
    }
    return (
      <>
        <AppContextMenuLabel title={defaultTarget ? `默认供应商：${defaultTarget.providerName}` : undefined}>
          {defaultTarget ? `${title} · ${defaultTarget.providerName}（默认）` : title}
        </AppContextMenuLabel>
        {defaultTarget ? renderModelRows(defaultTarget) : (
          <AppContextMenuItem disabled icon={<Sparkles size={14} strokeWidth={1.6} />}>
            暂无默认供应商
          </AppContextMenuItem>
        )}
        {otherTargets.length > 0 ? (
          <AppContextMenuItem
            icon={<Cpu size={14} strokeWidth={1.6} />}
            submenu={(
              <>
                {otherTargets.map(target => (
                  <div key={target.providerId}>
                    <AppContextMenuLabel>{target.providerName}</AppContextMenuLabel>
                    {renderModelRows(target)}
                  </div>
                ))}
                <AppContextMenuSeparator />
                {gotoProvidersItem}
              </>
            )}
          >
            {source === 'codex' ? '其他供应商 / 启动项' : '其他供应商 / 模型'}
          </AppContextMenuItem>
        ) : (
          gotoProvidersItem
        )}
      </>
    );
  }

  // submenu 模式：整块模型列表收进一个子菜单，严格两层以内（默认供应商 + 非默认供应商分组平铺）
  return (
    <AppContextMenuItem
      icon={<Cpu size={14} strokeWidth={1.6} />}
      submenu={(
        <>
          {currentModelId && (
            <AppContextMenuLabel title={`当前模型：${currentModelId}`}>
              当前：{currentModelId}
            </AppContextMenuLabel>
          )}
          {!loaded || targets.length === 0 ? gotoProvidersItem : (
            <>
              {defaultTarget && (
                <>
                  <AppContextMenuLabel>{defaultTarget.providerName}（默认）</AppContextMenuLabel>
                  {renderModelRows(defaultTarget)}
                </>
              )}
              {otherTargets.map(target => (
                <div key={target.providerId}>
                  <AppContextMenuSeparator />
                  <AppContextMenuLabel>{target.providerName}</AppContextMenuLabel>
                  {renderModelRows(target)}
                </div>
              ))}
              <AppContextMenuSeparator />
              {gotoProvidersItem}
            </>
          )}
        </>
      )}
    >
      {title}
    </AppContextMenuItem>
  );
};
