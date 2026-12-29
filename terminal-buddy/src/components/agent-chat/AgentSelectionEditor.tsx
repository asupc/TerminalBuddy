import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { aiDispatchConfigOptions, type AiConfigOption, type AgentSelection, type AiCatalog } from '../../services/tauri';
import { AGENT_DISPLAY_NAMES, type AgentKind } from './agentDispatchDraft';

export function AgentSelectionEditor({ sessionId, agent, initial, initialMode, canHandoff, catalog, onClose, onApply }: {
  sessionId: string; agent: AgentKind; initial?: AgentSelection; initialMode: 'handoff' | 'delegate'; canHandoff: boolean;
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
  const acpProvider = agent === 'antigravity' && providerValid ? provider?.id : undefined;
  // 仅在选择下拉项时切换临时探测会话，手填 ID 不能每个按键都启动 CLI。
  const [probeModel, setProbeModel] = useState(agent === 'antigravity' ? model : '');
  const [probe, setProbe] = useState<{ provider: string; model: string; options: AiConfigOption[]; error?: string }>();
  useEffect(() => {
    if (!acpProvider) return;
    let cancelled = false;
    aiDispatchConfigOptions(sessionId, acpProvider, probeModel).then(options => {
      if (!cancelled) setProbe({ provider: acpProvider, model: probeModel, options });
    }).catch(() => {
      if (!cancelled) setProbe({ provider: acpProvider, model: probeModel, options: [], error: '无法读取 Antigravity 配置，请检查账号和 CLI，或手动填写模型 ID。' });
    });
    return () => { cancelled = true; };
  }, [sessionId, acpProvider, probeModel]);
  const acp = probe && probe.provider === acpProvider ? probe : undefined;
  const loading = acpProvider && acp?.model !== probeModel;
  const acpModels = acp?.options.find(o => o.category === 'model' || o.id === 'model')?.options ?? [];
  const acpEfforts = (loading ? undefined : acp)?.options.find(o => o.category === 'thought_level' || /effort|reason|^thought_level$/i.test(o.id))?.options ?? [];
  const allModels = [...acpModels.map(m => ({ id: m.value, label: m.name })), ...(provider?.models ?? []), ...(provider?.modelVariants ?? [])];
  const models = allModels.filter((m, index) => m.id && allModels.findIndex(x => x.id === m.id) === index);
  const efforts = agent === 'antigravity' ? acpEfforts.map(o => o.value)
    : [...new Set((provider?.modelVariants ?? []).filter(m => m.id === model).map(m => m.effort).filter(Boolean))];
  const effortValid = mode !== 'delegate' || !effort || efforts.includes(effort);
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
      <p>仅作用于当前提及；相同引擎和模型的提及共用此配置。</p>
      <label>执行方式<select aria-label="执行方式" value={mode} onChange={e => setMode(e.target.value as typeof mode)}>
        <option value="delegate">派发子任务（保留主会话）</option><option value="handoff" disabled={!canHandoff}>交接当前会话（仅行首单个 Agent）</option>
      </select></label>
      <label>供应商<select aria-label="派发供应商" value={providerId} onChange={e => { setProviderId(e.target.value); setProbeModel(''); setModel(''); setEffort(''); }}>
        <option value="">跟随该引擎默认供应商</option>{!providerValid && <option value={providerId}>已失效的供应商，请重新选择</option>}
        {providers.map(p => <option key={p.id} value={p.id}>{p.name}{p.isDefault ? '（默认）' : ''}</option>)}
      </select></label>
      <label>模型<select aria-label="派发模型" value={model} onChange={e => { if (agent === 'antigravity') setProbeModel(e.target.value); setModel(e.target.value); setEffort(''); }}>
        <option value="">供应商默认模型</option>{model && !models.some(m => m.id === model) && <option value={model}>{model}</option>}
        {models.map(m => <option key={m.id} value={m.id}>{m.label || m.id}</option>)}
      </select></label>
      {loading && <p role="status">正在读取 Antigravity 模型和思考强度…</p>}
      {!loading && acp?.error && <p role="alert">{acp.error}</p>}
      {agent === 'antigravity' && (!acpModels.length || (model && !models.some(m => m.id === model))) && <label>ACP 模型 ID（可选）<input aria-label="ACP 模型 ID" value={model} onChange={e => { setProbeModel(''); setModel(e.target.value.trim()); setEffort(''); }} placeholder="留空使用 ACP 默认模型" /></label>}
      {mode === 'delegate' && (efforts.length > 0 || agent === 'antigravity') && <label>思考强度<select aria-label="派发思考强度" value={effort} disabled={!efforts.length && !effort} onChange={e => setEffort(e.target.value)}>
        <option value="">{loading ? '正在读取…' : acp && !efforts.length ? '当前账号未提供可选强度' : '跟随模型默认'}</option>
        {!effortValid && <option value={effort}>原强度不可用，请重新选择</option>}
        {efforts.map(e => <option key={e} value={e}>{acpEfforts.find(o => o.value === e)?.name || e}</option>)}
      </select></label>}
      {!catalog && <p role="status">供应商目录尚未载入，请稍候；网络失败时可取消后重新打开。</p>}
      {catalog && (!providerValid || !modelValid) && <p role="alert">供应商或模型已不可用，请重新选择。</p>}
      <div className="agent-target-actions"><button type="button" onClick={onClose}>取消</button><button type="button" disabled={!catalog || !providerValid || !modelValid || !effortValid} onClick={() => onApply({ agent, providerId: providerId || undefined, model: model || undefined, reasoningEffort: mode === 'delegate' ? effort || undefined : undefined }, mode)}>应用到此消息</button></div>
    </div>
  </div>, document.body);
}
