import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, RefreshCw } from 'lucide-react';
import { aiCatalog, type AiCatalog, type AiConfigOption } from '../../services/tauri';

interface ModelSwitcherProps {
  /** 当前会话的供应商与模型（用于高亮与显示名称）。 */
  providerId?: string | null;
  providerName?: string | null;
  model?: string | null;
  /** 只列出该 Agent 的供应商；支持 Claude / Codex / Antigravity。 */
  agent: 'claude' | 'codex' | 'antigravity';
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
  /** 下拉菜单首选弹出方向：置于底部 Composer 时使用 'up' 向上展开。 */
  placement?: 'down' | 'up';
}

const MENU_WIDTH = 300;

/**
 * 原生会话头部的供应商 / 模型下拉。
 * - Claude / Codex：数据源为服务端 `ai_catalog`（不含密钥），空闲时切换供应商与模型。
 * - Antigravity：优先展示 ACP 动态模型选项（支持运行中热切换），下方同时提供 Google 账号切换
 *   及按需探测可用模型能力（借鉴 Orca ACP 模型切换体验）。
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
  placement = 'down',
}: ModelSwitcherProps) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const [catalog, setCatalog] = useState<AiCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || catalog) return;
    let disposed = false;
    aiCatalog()
      .then(value => { if (!disposed) setCatalog(value); })
      .catch(reason => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, [open, catalog]);

  const modelConfigOption = useMemo(
    () => configOptions?.find(opt => opt.category === 'model' || opt.id === 'model') ?? null,
    [configOptions],
  );

  const openMenu = () => {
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

  const providers = useMemo(() => {
    const matched = (catalog?.providers ?? []).filter(item => item.agent === agent);
    if (agent === 'antigravity') return matched;
    const custom = matched.filter(item => item.id !== `default:${agent}`);
    return custom.length > 0 ? custom : matched;
  }, [catalog, agent]);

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

  return (
    <div className="agent-model-switcher">
      <button
        type="button"
        ref={triggerRef}
        className="agent-model-trigger"
        disabled={triggerDisabled}
        title={triggerDisabled ? disabledReason : (running ? '当前运行中，切换模型将在下一次发送消息时生效' : (agent === 'antigravity' ? '切换 Antigravity 模型或账号' : '切换供应商与模型'))}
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
          {running && (
            <div className="agent-model-group-title" style={{ color: 'var(--accent)', fontWeight: 500 }}>
              运行中修改将在下一次发送消息时生效
            </div>
          )}
          {agent === 'antigravity' && (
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
          {catalog && providers.length === 0 && <div className="agent-model-empty">暂无可用供应商，请先在服务端配置。</div>}

          {agent === 'antigravity' ? (
            providers.length > 0 && (
              <div className="agent-model-group">
                <div className="agent-model-group-title">Google 账号{disabled ? '（空闲时可切换）' : ''}</div>
                {providers.map(provider => {
                  const currentProvider = providerId || 'default:antigravity';
                  const active = provider.id === currentProvider;
                  return (
                    <button
                      key={provider.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      disabled={disabled && !active}
                      className={`agent-model-option${active ? ' active' : ''}`}
                      onClick={() => {
                        setOpen(false);
                        if (!active) onPick(provider.id, '');
                      }}
                    >
                      <span>{provider.name}{provider.isDefault ? '（默认）' : ''}</span>
                    </button>
                  );
                })}
              </div>
            )
          ) : (
            providers.map(provider => (
              <div key={provider.id} className="agent-model-group">
                <div className="agent-model-group-title">{provider.name}{provider.isDefault ? '（默认）' : ''}</div>
                {provider.models.map(item => {
                  const active = provider.id === providerId && (item.id || '') === (model || '');
                  return (
                    <button
                      key={`${provider.id}:${item.id || 'default'}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`agent-model-option${active ? ' active' : ''}`}
                      onClick={() => {
                        setOpen(false);
                        if (!active) onPick(provider.id, item.id);
                      }}
                    >
                      <span className="mono">{item.label || item.id || '服务端默认模型'}</span>
                      {item.effort && <span className="agent-model-effort">{item.effort}</span>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}
