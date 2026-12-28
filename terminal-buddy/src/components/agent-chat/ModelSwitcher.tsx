import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRightLeft, ChevronDown, RefreshCw } from 'lucide-react';
import { aiCatalog, type AiCatalog, type AiConfigOption } from '../../services/tauri';

type AgentKind = 'claude' | 'codex' | 'antigravity';

const AGENT_TABS: { id: AgentKind; label: string }[] = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

interface ModelSwitcherProps {
  /** 当前会话的供应商与模型（用于高亮与显示名称）。 */
  providerId?: string | null;
  providerName?: string | null;
  model?: string | null;
  /** 当前会话引擎；支持 Claude / Codex / Antigravity。 */
  agent: AgentKind;
  /** 运行中或有排队消息时禁用（Antigravity 同账号热切换模型不受此限制）。 */
  disabled: boolean;
  running?: boolean;
  disabledReason?: string;
  /** Antigravity ACP 动态配置项（包含模型列表等）。 */
  configOptions?: AiConfigOption[];
  /** 是否正在探测 Antigravity 模型列表。 */
  probing?: boolean;
  onProbe?: (force?: boolean) => void;
  onPickConfigOption?: (configId: string, value: string) => void;
  onPick: (providerId: string, model: string) => void;
  /** 会话中途跨引擎交接回调（Claude ↔ Codex ↔ Antigravity）。 */
  onHandoff?: (targetAgent: AgentKind, providerId: string, model: string) => void;
  /** 下拉菜单首选弹出方向：置于底部 Composer 时使用 'up' 向上展开。 */
  placement?: 'down' | 'up';
}

const MENU_WIDTH = 316;

/**
 * 原生会话的供应商 / 模型 / 跨引擎交接下拉：
 * - 同引擎内支持切换供应商与模型（Antigravity 支持 ACP 热切换）；
 * - 提供 Claude / Codex / Antigravity 顶部分段标签，支持会话中途一键跨引擎无损交接上下文。
 */
export function ModelSwitcher({
  providerId,
  providerName,
  model,
  agent,
  disabled,
  running = false,
  disabledReason,
  configOptions,
  probing = false,
  onProbe,
  onPickConfigOption,
  onPick,
  onHandoff,
  placement = 'down',
}: ModelSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [viewingAgent, setViewingAgent] = useState<AgentKind>(agent);
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const [catalog, setCatalog] = useState<AiCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setViewingAgent(agent);
  }, [agent]);

  useEffect(() => {
    if (!open || catalog) return;
    let disposed = false;
    setError(null);
    aiCatalog()
      .then(value => { if (!disposed) { setError(null); setCatalog(value); } })
      .catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, [open, catalog]);

  const modelConfigOption = useMemo(
    () => configOptions?.find(opt => opt.category === 'model' || opt.id === 'model') ?? null,
    [configOptions],
  );

  const openMenu = () => {
    setViewingAgent(agent);
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - MENU_WIDTH - 8));
      if (placement === 'up') {
        const spaceAbove = rect.top - 8;
        if (spaceAbove >= 180 || spaceAbove >= window.innerHeight - rect.bottom) {
          setMenuPos({ left, bottom: Math.max(8, window.innerHeight - rect.top + 6) });
        } else {
          setMenuPos({ left, top: rect.bottom + 6 });
        }
      } else {
        let top = rect.bottom + 6;
        if (top + 380 > window.innerHeight - 8) top = Math.max(8, rect.top - 386);
        setMenuPos({ left, top });
      }
    }
    setOpen(true);
    if (agent === 'antigravity' && (!modelConfigOption || modelConfigOption.options.length === 0) && !probing) {
      onProbe?.(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const close = () => setOpen(false);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const isCrossEngine = viewingAgent !== agent;

  const providers = useMemo(() => {
    const matched = (catalog?.providers ?? []).filter(item => item.agent === viewingAgent);
    if (viewingAgent === 'antigravity') return matched;
    const custom = matched.filter(item => item.id !== `default:${viewingAgent}`);
    return custom.length > 0 ? custom : matched;
  }, [catalog, viewingAgent]);

  const activeAgyModelName = useMemo(() => {
    if (agent !== 'antigravity') return null;
    const currentId = modelConfigOption?.currentValue || model || '';
    if (!currentId) return null;
    return modelConfigOption?.options.find(item => item.value === currentId)?.name || currentId;
  }, [agent, modelConfigOption, model]);

  const label = agent === 'antigravity'
    ? (activeAgyModelName
        ? `${activeAgyModelName}${providerName ? ` · ${providerName}` : ''}`
        : (providerName || 'Antigravity 默认模型'))
    : (model
        ? `${model}${providerName ? ` · ${providerName}` : ''}`
        : (providerName ? `服务端默认模型 · ${providerName}` : '服务端默认模型'));

  const triggerDisabled = disabled;

  const selectProviderModel = (targetProviderId: string, targetModel: string) => {
    setOpen(false);
    if (isCrossEngine) {
      onHandoff?.(viewingAgent, targetProviderId, targetModel);
      return;
    }
    onPick(targetProviderId, targetModel);
  };

  return (
    <div className="agent-model-switcher">
      <button
        type="button"
        ref={triggerRef}
        className="agent-model-trigger"
        disabled={triggerDisabled}
        title={triggerDisabled ? disabledReason : (running ? '当前运行中，切换模型将在下一次发送消息时生效' : '切换供应商、模型或跨引擎交接')}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openMenu())}
      >
        <span className="agent-chat-meta">{label}</span>
        <ChevronDown className="agent-model-caret" aria-hidden="true" />
      </button>
      {open && menuPos && createPortal(
        <div
          className="agent-model-menu"
          ref={menuRef}
          role="listbox"
          style={{
            left: menuPos.left,
            ...(menuPos.bottom != null ? { bottom: menuPos.bottom } : { top: menuPos.top }),
            width: MENU_WIDTH,
          }}
        >
          {onHandoff && (
            <div className="agent-handoff-tabs" role="tablist" aria-label="切换或交接引擎">
              {AGENT_TABS.map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={viewingAgent === tab.id}
                  className={`agent-handoff-tab${viewingAgent === tab.id ? ' active' : ''}${tab.id === agent ? ' current' : ''}`}
                  onClick={() => setViewingAgent(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          {isCrossEngine && (
            <div className="agent-handoff-banner">
              <ArrowRightLeft size={13} aria-hidden="true" />
              <span>
                {running
                  ? '请等待当前回合结束后再跨引擎交接'
                  : `跨引擎交接至 ${AGENT_TABS.find(t => t.id === viewingAgent)?.label}：自动打包历史上下文无缝续接`}
              </span>
            </div>
          )}

          {!isCrossEngine && running && (
            <div className="agent-model-group-title" style={{ color: 'var(--accent)', fontWeight: 500 }}>
              运行中修改将在下一次发送消息时生效
            </div>
          )}

          {!isCrossEngine && agent === 'antigravity' && (
            <div className="agent-model-group">
              <div className="agent-model-group-title agent-model-group-row">
                <span>模型（ACP 热切换）</span>
                {onProbe && (
                  <button
                    type="button"
                    className="agent-model-probe-btn"
                    disabled={probing}
                    onClick={() => onProbe(true)}
                    title="重新探测 Antigravity 可用模型"
                  >
                    <RefreshCw className={probing ? 'spin' : undefined} aria-hidden="true" />
                    {probing ? '探测中…' : '刷新'}
                  </button>
                )}
              </div>
              {probing && (!modelConfigOption || modelConfigOption.options.length === 0) && (
                <div className="agent-model-empty">正在探测 Antigravity 可用模型…</div>
              )}
              {!probing && (!modelConfigOption || modelConfigOption.options.length === 0) && (
                <div className="agent-model-empty">暂未获取到模型列表，点击上方「刷新」或发送首条消息后自动同步。</div>
              )}
              {modelConfigOption?.options.map(choice => {
                const currentVal = modelConfigOption.currentValue || model || '';
                const active = choice.value === currentVal;
                return (
                  <button
                    key={choice.value}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`agent-model-option${active ? ' active' : ''}`}
                    onClick={() => {
                      setOpen(false);
                      if (!active && onPickConfigOption) {
                        onPickConfigOption(modelConfigOption.id, choice.value);
                      }
                    }}
                  >
                    <span className="mono">{choice.name || choice.value}</span>
                  </button>
                );
              })}
            </div>
          )}

          {error && <div className="agent-model-empty">{error}</div>}
          {!error && !catalog && <div className="agent-model-empty">正在读取供应商…</div>}
          {catalog && providers.length === 0 && (
            <div className="agent-model-empty">暂无可用供应商，请先在服务端配置。</div>
          )}

          {viewingAgent === 'antigravity' ? (
            providers.length > 0 && (
              <div className="agent-model-group">
                <div className="agent-model-group-title">
                  {isCrossEngine ? '选择目标 Google 账号交接' : `Google 账号${disabled ? '（空闲时可切换）' : ''}`}
                </div>
                {providers.map(provider => {
                  const currentProvider = providerId || 'default:antigravity';
                  const active = !isCrossEngine && provider.id === currentProvider;
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      disabled={(isCrossEngine && running) || (disabled && !active)}
                      className={`agent-model-option${active ? ' active' : ''}`}
                      onClick={() => {
                        if (!active) selectProviderModel(provider.id, '');
                      }}
                    >
                      <span>{provider.name}{provider.isDefault ? '（默认）' : ''}</span>
                    </button>
                  );
                })}
              </div>
            )
          ) : (
            providers.map(provider => {
              const currentProvider = providerId || `default:${viewingAgent}`;
              return (
              <div key={provider.id} className="agent-model-group">
                <div className="agent-model-group-title">{provider.name}{provider.isDefault ? '（默认）' : ''}</div>
                {provider.models.map(item => {
                  const active = !isCrossEngine && provider.id === currentProvider && (item.id || '') === (model || '');
                  return (
                    <button
                      key={`${provider.id}:${item.id || 'default'}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      disabled={isCrossEngine && running}
                      className={`agent-model-option${active ? ' active' : ''}`}
                      onClick={() => {
                        if (!active) selectProviderModel(provider.id, item.id);
                      }}
                    >
                      <span className="mono">{item.label || item.id || '默认模型'}</span>
                      {item.effort && <span className="agent-model-effort">{item.effort}</span>}
                    </button>
                  );
                })}
              </div>
              );
            })
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
