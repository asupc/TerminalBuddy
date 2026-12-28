import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentSelection, AiCatalog } from '../../services/tauri';
import { AGENT_DISPLAY_NAMES, type AgentKind } from './agentDispatchDraft';

export function AgentSelectionEditor({ agent, initial, initialMode, canHandoff, catalog, onClose, onApply }: {
  agent: AgentKind; initial?: AgentSelection; initialMode: 'handoff' | 'delegate'; canHandoff: boolean;
  catalog?: AiCatalog | null; onClose: () => void; onApply: (value: AgentSelection, mode: 'handoff' | 'delegate') => void;
}) {
  const [mode, setMode] = useState(initialMode);
  const [providerId, setProviderId] = useState(initial?.providerId ?? '');
  const [model, setModel] = useState(initial?.model ?? '');
  const [effort, setEffort] = useState(initial?.reasoningEffort ?? '');
  const ref = useRef<HTMLDivElement>(null);
  const providers = (catalog?.providers ?? []).filter(p => p.agent === agent);
  const providerValid = !catalog || !providerId || providers.some(p => p.id === providerId);
  const provider = providerId
    ? providers.find(p => p.id === providerId)
    : (providers.find(p => p.isDefault) ?? providers[0]);
  const allModels = [...(provider?.models ?? []), ...(provider?.modelVariants ?? [])];
  const models = allModels.filter((m, index) => m.id && allModels.findIndex(x => x.id === m.id) === index);
  const efforts = [...new Set((provider?.modelVariants ?? []).filter(m => m.id === model).map(m => m.effort).filter(Boolean))];
  const modelValid = !catalog || !model || agent === 'antigravity' || models.some(m => m.id === model);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLSelectElement>('select')?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      if (e.key === 'Tab') {
        const nodes = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled),select:not(:disabled),input') ?? [])];
        const index = nodes.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && index <= 0) { e.preventDefault(); nodes[nodes.length - 1]?.focus(); }
        else if (!e.shiftKey && index === nodes.length - 1) { e.preventDefault(); nodes[0]?.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus({ preventScroll: true }); };
  }, [onClose]);
  return createPortal(<div className="agent-target-backdrop" onPointerDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={ref} className="agent-target-editor" role="dialog" aria-modal="true" aria-labelledby="agent-target-title">
      <h3 id="agent-target-title">配置 {AGENT_DISPLAY_NAMES[agent]}</h3>
      <p>同一引擎的提及共用此配置，仅作用于本条消息。</p>
      <label>执行方式<select aria-label="执行方式" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
        <option value="delegate">派发子任务（保留主会话）</option><option value="handoff" disabled={!canHandoff}>交接当前会话（仅行首单个 Agent）</option>
      </select></label>
      <label>供应商<select aria-label="派发供应商" value={providerId} onChange={e => { setProviderId(e.target.value); setModel(''); setEffort(''); }}>
        <option value="">跟随该引擎默认供应商</option>{!providerValid && <option value={providerId}>已失效的供应商，请重新选择</option>}
        {providers.map(p => <option key={p.id} value={p.id}>{p.name}{p.isDefault ? '（默认）' : ''}</option>)}
      </select></label>
      <label>模型<select aria-label="派发模型" value={model} onChange={e => { setModel(e.target.value); setEffort(''); }}>
        <option value="">供应商默认模型</option>{model && !models.some(m => m.id === model) && <option value={model}>{model}</option>}
        {models.map(m => <option key={m.id} value={m.id}>{m.label || m.id}</option>)}
      </select></label>
      {agent === 'antigravity' && <label>ACP 模型 ID（可选）<input aria-label="ACP 模型 ID" value={model} onChange={e => { setModel(e.target.value.trim()); setEffort(''); }} placeholder="留空使用 ACP 默认模型" /></label>}
      {mode === 'delegate' && efforts.length > 0 && <label>思考强度<select aria-label="派发思考强度" value={effort} onChange={e => setEffort(e.target.value)}>
        <option value="">跟随模型默认</option>{efforts.map(e => <option key={e} value={e}>{e}</option>)}
      </select></label>}
      {!catalog && <p role="status">供应商目录尚未载入，请稍候；网络失败时可取消后重新打开。</p>}
      {catalog && (!providerValid || !modelValid) && <p role="alert">供应商或模型已不可用，请重新选择。</p>}
      <div className="agent-target-actions"><button type="button" onClick={onClose}>取消</button><button type="button" disabled={!catalog || !providerValid || !modelValid} onClick={() => onApply({ agent, providerId: providerId || undefined, model: model || undefined, reasoningEffort: mode === 'delegate' ? effort || undefined : undefined }, mode)}>应用到此消息</button></div>
    </div>
  </div>, document.body);
}
