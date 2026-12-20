import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  Cpu,
  Flame,
  FolderGit2,
  Gauge,
  Layers,
  LayoutDashboard,
  ListFilter,
  PieChart,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import {
  getUsageAnalyticsReport,
  type DailyUsagePoint,
  type ModelUsageRow,
  type UsageAnalyticsReport,
  type UsagePlatformFilter,
  type UsageRange,
  type UsageRequestRow,
} from '../../services/tauri/usageAnalytics';
import { AiUsagePanel } from '../settings/AiUsagePanel';
import './UsageAnalyticsModal.css';

interface UsageAnalyticsModalProps {
  onClose: () => void;
}

type TabKey = 'overview' | 'models' | 'breakdown' | 'quotas' | 'requests';
type TrendMode = 'tokens' | 'cost' | 'speed';
type ModelChartMode = 'tps' | 'ttft' | 'cache';
type SortKey = 'requests' | 'totalTokens' | 'cacheRate' | 'avgTps' | 'p95Tps' | 'avgTtftMs' | 'costUsd' | 'savedUsd';

const FX_CNY = 7.25;

const PLATFORM_META: Record<string, { label: string; color: string }> = {
  claude: { label: 'Claude', color: '#d97757' },
  codex: { label: 'Codex', color: '#10b981' },
  antigravity: { label: 'Antigravity', color: '#6366f1' },
  deepseek: { label: 'DeepSeek / 中转', color: '#38bdf8' },
};

function cacheRateColor(pct: number): string {
  if (pct >= 80) return '#10b981';
  if (pct >= 60) return '#f59e0b';
  return '#ef4444';
}

export function UsageAnalyticsModal({ onClose }: UsageAnalyticsModalProps) {
  const [range, setRange] = useState<UsageRange>('7d');
  const [platform, setPlatform] = useState<UsagePlatformFilter>('all');
  const [currency, setCurrency] = useState<'USD' | 'CNY'>('USD');
  const [unit, setUnit] = useState<'intl' | 'zh'>('intl');
  const [tab, setTab] = useState<TabKey>('overview');
  const [trendMode, setTrendMode] = useState<TrendMode>('tokens');
  const [modelChartMode, setModelChartMode] = useState<ModelChartMode>('tps');
  const [sortKey, setSortKey] = useState<SortKey>('totalTokens');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [reqSearch, setReqSearch] = useState('');
  const [reqSource, setReqSource] = useState('all');
  const [reqFlag, setReqFlag] = useState('all');
  const [hoveredDay, setHoveredDay] = useState<DailyUsagePoint | null>(null);
  const [selectedReq, setSelectedReq] = useState<UsageRequestRow | null>(null);

  const [report, setReport] = useState<UsageAnalyticsReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadReport = useCallback(
    async (forceRefresh = false) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getUsageAnalyticsReport(range, platform, forceRefresh);
        setReport(res);
      } catch (err) {
        setError(String(err));
      } finally {
        setLoading(false);
      }
    },
    [range, platform],
  );

  useEffect(() => {
    void loadReport(false);
  }, [loadReport]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selectedReq) setSelectedReq(null);
        else onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, selectedReq]);

  const fmtTokens = useCallback(
    (n: number) => {
      if (!Number.isFinite(n) || n <= 0) return '0';
      if (unit === 'zh') {
        if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
        if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
        return String(Math.round(n));
      }
      if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
      if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
      if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
      return String(Math.round(n));
    },
    [unit],
  );

  const fmtMoney = useCallback(
    (usd: number) => {
      const val = currency === 'CNY' ? usd * FX_CNY : usd;
      const sym = currency === 'CNY' ? '¥' : '$';
      return `${sym}${val.toFixed(2)}`;
    },
    [currency],
  );

  const sortedModels = useMemo(() => {
    if (!report) return [];
    const dir = sortDir === 'asc' ? 1 : -1;
    const valOf = (m: ModelUsageRow, key: SortKey): number => {
      const raw = m[key];
      return typeof raw === 'number' ? raw : -1;
    };
    return [...report.models].sort((a, b) => (valOf(a, sortKey) - valOf(b, sortKey)) * dir);
  }, [report, sortKey, sortDir]);

  const filteredRequests = useMemo(() => {
    if (!report) return [];
    const q = reqSearch.trim().toLowerCase();
    return report.recentRequests.filter(r => {
      if (reqSource !== 'all' && r.source !== reqSource) return false;
      if (reqFlag !== 'all' && !r.flags.includes(reqFlag)) return false;
      if (q && !`${r.model} ${r.project} ${r.session}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [report, reqSearch, reqSource, reqFlag]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir(prev => (prev === 'desc' ? 'asc' : 'desc'));
    else {
      setSortKey(key);
      setSortDir('desc');
    }
  };

  const renderTrendSvg = (daily: DailyUsagePoint[]) => {
    if (daily.length === 0) return <div className="uc-empty">当前时间范围内暂无趋势数据</div>;
    const width = 680;
    const height = 210;
    const padL = 48;
    const padR = 16;
    const padT = 14;
    const padB = 26;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;
    const step = plotW / Math.max(daily.length, 1);
    const barW = Math.max(8, Math.min(34, step * 0.62));

    if (trendMode === 'tokens') {
      const maxVal = Math.max(...daily.map(d => d.total), 1);
      return (
        <>
          <svg className="uc-chart-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
            {[0, 0.25, 0.5, 0.75, 1].map(ratio => {
              const y = padT + plotH * (1 - ratio);
              return (
                <g key={ratio}>
                  <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="rgba(148,163,184,0.14)" strokeWidth="1" />
                  <text x={padL - 6} y={y + 4} textAnchor="end" fontSize="10" fill="var(--text-muted, #8b949e)">
                    {fmtTokens(maxVal * ratio)}
                  </text>
                </g>
              );
            })}
            {daily.map((d, idx) => {
              const x = padL + idx * step + (step - barW) / 2;
              const segs = [
                { v: d.cacheRead, c: '#10b981' },
                { v: d.input, c: '#3b82f6' },
                { v: d.cacheWrite, c: '#f59e0b' },
                { v: d.output + d.reasoning, c: '#a855f7' },
              ];
              let yCursor = padT + plotH;
              const showLabel = daily.length <= 10 || idx % Math.ceil(daily.length / 8) === 0 || idx === daily.length - 1;
              return (
                <g key={d.date}>
                  {segs.map((seg, sIdx) => {
                    const h = (seg.v / maxVal) * plotH;
                    if (h <= 0.3) return null;
                    yCursor -= h;
                    return (
                      <rect key={sIdx} x={x} y={yCursor} width={barW} height={h} fill={seg.c} rx={sIdx === 3 ? 2 : 0}>
                        <title>{`${d.date} · 总计 ${fmtTokens(d.total)} · 缓存 ${d.cacheRate}%`}</title>
                      </rect>
                    );
                  })}
                  {showLabel && (
                    <text x={x + barW / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="var(--text-muted, #8b949e)">
                      {d.label}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          <div className="uc-legend">
            <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#10b981' }} />缓存读取</span>
            <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#3b82f6' }} />未命中新输入</span>
            <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#f59e0b' }} />缓存写入</span>
            <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#a855f7' }} />输出 + 思考</span>
          </div>
        </>
      );
    }

    if (trendMode === 'cost') {
      const maxVal = Math.max(...daily.map(d => Math.max(d.costUsd, d.savedUsd)), 0.01);
      const halfBar = Math.max(4, barW / 2 - 1);
      return (
        <>
          <svg className="uc-chart-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
            {[0, 0.5, 1].map(ratio => {
              const y = padT + plotH * (1 - ratio);
              return (
                <g key={ratio}>
                  <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="rgba(148,163,184,0.14)" strokeWidth="1" />
                  <text x={padL - 6} y={y + 4} textAnchor="end" fontSize="10" fill="var(--text-muted, #8b949e)">
                    {fmtMoney(maxVal * ratio)}
                  </text>
                </g>
              );
            })}
            {daily.map((d, idx) => {
              const x = padL + idx * step + (step - barW) / 2;
              const hCost = (d.costUsd / maxVal) * plotH;
              const hSave = (d.savedUsd / maxVal) * plotH;
              const showLabel = daily.length <= 10 || idx % Math.ceil(daily.length / 8) === 0 || idx === daily.length - 1;
              return (
                <g key={d.date}>
                  <rect x={x} y={padT + plotH - hCost} width={halfBar} height={hCost} fill="#3b82f6" rx="2">
                    <title>{`${d.date} 参考费用 ${fmtMoney(d.costUsd)}`}</title>
                  </rect>
                  <rect x={x + halfBar + 2} y={padT + plotH - hSave} width={halfBar} height={hSave} fill="#10b981" rx="2">
                    <title>{`${d.date} 缓存节省 ${fmtMoney(d.savedUsd)}`}</title>
                  </rect>
                  {showLabel && (
                    <text x={x + barW / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="var(--text-muted, #8b949e)">
                      {d.label}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          <div className="uc-legend">
            <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#3b82f6' }} />参考费用</span>
            <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#10b981' }} />缓存命中节省</span>
          </div>
        </>
      );
    }

    const maxTps = Math.max(...daily.map(d => d.avgTps ?? 0), 10);
    const pts = daily
      .map((d, idx) => {
        if (d.avgTps == null) return null;
        const x = padL + idx * step + step / 2;
        const y = padT + plotH * (1 - d.avgTps / maxTps);
        return { x, y, d };
      })
      .filter((item): item is { x: number; y: number; d: DailyUsagePoint } => item !== null);
    const poly = pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    return (
      <>
        <svg className="uc-chart-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
          {[0, 0.5, 1].map(ratio => {
            const y = padT + plotH * (1 - ratio);
            return (
              <g key={ratio}>
                <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="rgba(148,163,184,0.14)" strokeWidth="1" />
                <text x={padL - 6} y={y + 4} textAnchor="end" fontSize="10" fill="#06b6d4">
                  {`${Math.round(maxTps * ratio)} t/s`}
                </text>
              </g>
            );
          })}
          {pts.length >= 2 && (
            <polyline fill="none" stroke="#06b6d4" strokeWidth="2.4" points={poly} />
          )}
          {pts.map(p => (
            <circle key={p.d.date} cx={p.x} cy={p.y} r="3.5" fill="#06b6d4">
              <title>{`${p.d.date} 均速 ${p.d.avgTps} tok/s${p.d.avgTtftMs ? ` · TTFT ${p.d.avgTtftMs}ms` : ''}`}</title>
            </circle>
          ))}
          {daily.map((d, idx) => {
            const showLabel = daily.length <= 10 || idx % Math.ceil(daily.length / 8) === 0 || idx === daily.length - 1;
            if (!showLabel) return null;
            return (
              <text key={d.date} x={padL + idx * step + step / 2} y={height - 6} textAnchor="middle" fontSize="10" fill="var(--text-muted, #8b949e)">
                {d.label}
              </text>
            );
          })}
        </svg>
        <div className="uc-legend">
          <span className="uc-legend-item"><span className="uc-dot" style={{ background: '#06b6d4' }} />加权平均解码速度 (tok/s)</span>
        </div>
      </>
    );
  };

  const renderDonut = () => {
    if (!report) return null;
    const total = report.platforms.reduce((s, p) => s + p.totalTokens, 0);
    const radius = 52;
    const circ = 2 * Math.PI * radius;
    let offset = 0;
    return (
      <svg viewBox="0 0 140 140" style={{ width: 132, height: 132, display: 'block', margin: '4px auto 8px' }}>
        <circle cx="70" cy="70" r={radius} fill="none" stroke="var(--bg-primary, #0d1117)" strokeWidth="18" />
        {total > 0 &&
          report.platforms.map(p => {
            const ratio = p.totalTokens / total;
            if (ratio <= 0) return null;
            const dash = ratio * circ;
            const seg = (
              <circle
                key={p.platform}
                cx="70"
                cy="70"
                r={radius}
                fill="none"
                stroke={PLATFORM_META[p.platform]?.color || '#3b82f6'}
                strokeWidth="18"
                strokeDasharray={`${dash} ${circ - dash}`}
                strokeDashoffset={-offset}
                transform="rotate(-90 70 70)"
              />
            );
            offset += dash;
            return seg;
          })}
        <text x="70" y="67" textAnchor="middle" fontSize="13" fontWeight="700" fill="var(--text-primary, #e6edf3)">
          {fmtTokens(total)}
        </text>
        <text x="70" y="82" textAnchor="middle" fontSize="9.5" fill="var(--text-muted, #8b949e)">
          总 Token
        </text>
      </svg>
    );
  };

  const s = report?.summary;
  const totalTok = s?.totalTokens || 1;
  const saveRatio = s && s.costUsd + s.savedUsd > 0 ? Math.round((s.savedUsd / (s.costUsd + s.savedUsd)) * 100) : 0;

  return (
    <div className="usage-center-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="usage-center-modal" role="dialog" aria-modal="true" aria-label="AI 用量统计中心">
        <div className="uc-header">
          <div className="uc-title-group">
            <h2>
              <BarChart3 size={18} />
              AI 用量统计中心
            </h2>
            <div className="uc-subtitle">
              按单次请求 / 单回合实际发生时间归日（跨天恢复会话绝不重复累计历史用量）
            </div>
          </div>

          <div className="uc-toolbar">
            <div className="uc-segmented" role="group" aria-label="时间范围">
              {([
                ['today', '今日'],
                ['7d', '近 7 天'],
                ['30d', '近 30 天'],
                ['all', '全部'],
              ] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`uc-seg-btn${range === key ? ' active' : ''}`}
                  onClick={() => setRange(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="uc-segmented" role="group" aria-label="显示币种">
              <button type="button" className={`uc-seg-btn${currency === 'USD' ? ' active' : ''}`} onClick={() => setCurrency('USD')}>
                USD $
              </button>
              <button type="button" className={`uc-seg-btn${currency === 'CNY' ? ' active' : ''}`} onClick={() => setCurrency('CNY')}>
                CNY ¥
              </button>
            </div>

            <div className="uc-segmented" role="group" aria-label="Token 单位">
              <button type="button" className={`uc-seg-btn${unit === 'intl' ? ' active' : ''}`} onClick={() => setUnit('intl')}>
                K/M
              </button>
              <button type="button" className={`uc-seg-btn${unit === 'zh' ? ' active' : ''}`} onClick={() => setUnit('zh')}>
                万/亿
              </button>
            </div>

            <button type="button" className="uc-icon-btn" disabled={loading} onClick={() => void loadReport(true)}>
              <RefreshCw size={13} className={loading ? 'uc-spin' : ''} /> 刷新
            </button>
            <button type="button" className="uc-icon-btn" onClick={onClose} aria-label="关闭">
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="uc-nav">
          <div className="uc-tabs" role="tablist">
            <button type="button" className={`uc-tab-btn${tab === 'overview' ? ' active' : ''}`} onClick={() => setTab('overview')}>
              <LayoutDashboard size={14} /> 总览
            </button>
            <button type="button" className={`uc-tab-btn${tab === 'models' ? ' active' : ''}`} onClick={() => setTab('models')}>
              <Gauge size={14} /> 模型与速度
            </button>
            <button type="button" className={`uc-tab-btn${tab === 'breakdown' ? ' active' : ''}`} onClick={() => setTab('breakdown')}>
              <PieChart size={14} /> 成本与上下文拆解
            </button>
            <button type="button" className={`uc-tab-btn${tab === 'quotas' ? ' active' : ''}`} onClick={() => setTab('quotas')}>
              <ShieldCheck size={14} /> 账号额度与限流
            </button>
            <button type="button" className={`uc-tab-btn${tab === 'requests' ? ' active' : ''}`} onClick={() => setTab('requests')}>
              <ListFilter size={14} /> 请求明细
              <span className="uc-tab-badge uc-mono">{filteredRequests.length}</span>
            </button>
          </div>

          <div className="uc-platforms">
            {([
              ['all', '全部平台', null],
              ['claude', 'Claude', '#d97757'],
              ['codex', 'Codex', '#10b981'],
              ['antigravity', 'Antigravity', '#6366f1'],
              ['deepseek', 'DeepSeek / 中转', '#38bdf8'],
            ] as const).map(([key, label, dot]) => (
              <button
                key={key}
                type="button"
                className={`uc-plat-pill${platform === key ? ' active' : ''}`}
                onClick={() => setPlatform(key)}
              >
                {dot && <span className="uc-dot" style={{ background: dot }} />}
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="uc-body">
          {error && <div className="uc-empty" style={{ color: '#ef4444' }}>加载用量统计失败：{error}</div>}
          {!error && loading && !report && <div className="uc-empty">正在扫描本地会话与日志增量统计…</div>}

          {!error && report && s && tab === 'overview' && (
            <>
              <div className="uc-kpi-grid">
                <div className="uc-card uc-kpi-card">
                  <div className="uc-kpi-head"><span>总消耗 Token</span><Cpu size={14} /></div>
                  <div className="uc-kpi-value uc-mono">{fmtTokens(s.totalTokens)}</div>
                  <div className="uc-kpi-sub">输入 {fmtTokens(s.inputTokens + s.cacheReadTokens)} · 输出 {fmtTokens(s.outputTokens)}</div>
                  <div className="uc-mini-stack">
                    <div style={{ width: `${(s.cacheReadTokens / totalTok) * 100}%`, background: '#10b981' }} />
                    <div style={{ width: `${(s.cacheWriteTokens / totalTok) * 100}%`, background: '#f59e0b' }} />
                    <div style={{ width: `${(s.inputTokens / totalTok) * 100}%`, background: '#3b82f6' }} />
                    <div style={{ width: `${((s.outputTokens + s.reasoningTokens) / totalTok) * 100}%`, background: '#a855f7' }} />
                  </div>
                </div>

                <div className="uc-card uc-kpi-card">
                  <div className="uc-kpi-head"><span>参考费用 & 缓存节省</span><Wallet size={14} /></div>
                  <div className="uc-kpi-value uc-mono">{fmtMoney(s.costUsd)}</div>
                  <div className="uc-kpi-sub">
                    <span className="uc-tag uc-tag-green">已省 {fmtMoney(s.savedUsd)} (-{saveRatio}%)</span>
                  </div>
                </div>

                <div className="uc-card uc-kpi-card">
                  <div className="uc-kpi-head"><span>综合缓存命中率</span><Zap size={14} /></div>
                  <div className="uc-kpi-value uc-mono" style={{ color: cacheRateColor(s.cacheRate) }}>{s.cacheRate.toFixed(1)}%</div>
                  <div className="uc-kpi-sub">
                    <span className={`uc-tag ${s.cacheDrops > 0 ? 'uc-tag-amber' : 'uc-tag-muted'}`}>
                      掉缓存 {s.cacheDrops} 次
                    </span>
                  </div>
                </div>

                <div className="uc-card uc-kpi-card">
                  <div className="uc-kpi-head"><span>加权平均解码速度</span><Gauge size={14} /></div>
                  <div className="uc-kpi-value uc-mono" style={{ color: '#06b6d4' }}>
                    {s.avgTps != null ? `${s.avgTps.toFixed(1)}` : '—'} <span style={{ fontSize: 11, fontWeight: 500 }}>tok/s</span>
                  </div>
                  <div className="uc-kpi-sub">
                    P95 {s.p95Tps != null ? `${s.p95Tps.toFixed(0)}` : '—'} · TTFT {s.avgTtftMs != null ? `${s.avgTtftMs}ms` : '—'}
                  </div>
                </div>

                <div className="uc-card uc-kpi-card">
                  <div className="uc-kpi-head"><span>请求总数 & 上下文压缩</span><Activity size={14} /></div>
                  <div className="uc-kpi-value uc-mono">{s.requests.toLocaleString()}</div>
                  <div className="uc-kpi-sub">
                    <span className="uc-tag uc-tag-purple">压缩 {s.compactions} 次</span>
                    <span>思考 {fmtTokens(s.reasoningTokens)}</span>
                  </div>
                </div>

                <div className="uc-card uc-kpi-card">
                  <div className="uc-kpi-head"><span>连续活跃 & 覆盖范围</span><Flame size={14} /></div>
                  <div className="uc-kpi-value uc-mono">{s.streakDays} <span style={{ fontSize: 11, fontWeight: 500 }}>天</span></div>
                  <div className="uc-kpi-sub">项目 {s.activeProjects} 个 · 模型 {s.activeModels} 个</div>
                </div>
              </div>

              <div className="uc-grid-2-1">
                <div className="uc-card">
                  <div className="uc-card-head">
                    <div>
                      <div className="uc-card-title"><TrendingUp size={15} /> 每日消耗与性能趋势</div>
                      <div className="uc-card-desc">严格按每条请求的本地自然日统计，跨天恢复会话不串日</div>
                    </div>
                    <div className="uc-segmented">
                      <button type="button" className={`uc-seg-btn${trendMode === 'tokens' ? ' active' : ''}`} onClick={() => setTrendMode('tokens')}>Token 构成</button>
                      <button type="button" className={`uc-seg-btn${trendMode === 'cost' ? ' active' : ''}`} onClick={() => setTrendMode('cost')}>费用 & 节省</button>
                      <button type="button" className={`uc-seg-btn${trendMode === 'speed' ? ' active' : ''}`} onClick={() => setTrendMode('speed')}>速度</button>
                    </div>
                  </div>
                  {renderTrendSvg(report.daily)}
                </div>

                <div className="uc-card">
                  <div className="uc-card-head">
                    <div>
                      <div className="uc-card-title"><Layers size={15} /> 平台消耗分布</div>
                      <div className="uc-card-desc">点击条目快速筛选</div>
                    </div>
                  </div>
                  {renderDonut()}
                  <div className="uc-dist-list">
                    {report.platforms.map(p => (
                      <div
                        key={p.platform}
                        className="uc-dist-row"
                        onClick={() => setPlatform(platform === p.platform ? 'all' : (p.platform as UsagePlatformFilter))}
                      >
                        <span className="uc-dot" style={{ background: PLATFORM_META[p.platform]?.color || '#3b82f6' }} />
                        <span style={{ fontWeight: 500 }}>{p.label}</span>
                        <span className="uc-mono" style={{ color: 'var(--text-muted, #8b949e)' }}>{fmtTokens(p.totalTokens)}</span>
                        <span className="uc-mono" style={{ fontWeight: 600 }}>{fmtMoney(p.costUsd)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="uc-card">
                <div className="uc-card-head">
                  <div>
                    <div className="uc-card-title"><Flame size={15} /> 30 天使用天际线（Orca 风格）</div>
                    <div className="uc-card-desc">柱高代表当日 Token 总量，颜色反映当日缓存命中率</div>
                  </div>
                  <div className="uc-mono" style={{ fontSize: 12, color: 'var(--text-secondary, #9aa7b8)' }}>
                    {hoveredDay
                      ? `${hoveredDay.date} · ${fmtTokens(hoveredDay.total)} · 缓存 ${hoveredDay.cacheRate}% · ${hoveredDay.avgTps != null ? `${hoveredDay.avgTps} t/s` : '—'} · ${fmtMoney(hoveredDay.costUsd)}`
                      : '悬停任意柱条查看当日详情'}
                  </div>
                </div>
                <div className="uc-heatmap">
                  {(() => {
                    const maxHeat = Math.max(...report.heatmap.map(d => d.total), 1);
                    return report.heatmap.map(d => {
                      const h = d.total > 0 ? Math.max(8, Math.round((d.total / maxHeat) * 66)) : 4;
                      const col = d.total === 0 ? 'rgba(148,163,184,0.2)' : cacheRateColor(d.cacheRate);
                      return (
                        <div key={d.date} className="uc-heat-col" onMouseEnter={() => setHoveredDay(d)}>
                          {d.activeStreak && <span className="uc-heat-star">★</span>}
                          <div className="uc-heat-bar" style={{ height: h, background: col }} />
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            </>
          )}

          {!error && report && tab === 'models' && (
            <>
              <div className="uc-card" style={{ marginBottom: 12 }}>
                <div className="uc-card-head">
                  <div>
                    <div className="uc-card-title"><Gauge size={15} /> 各平台模型横向对比</div>
                    <div className="uc-card-desc">对比解码速度（tok/s）、首字延迟（TTFT）与缓存命中率</div>
                  </div>
                  <div className="uc-segmented">
                    <button type="button" className={`uc-seg-btn${modelChartMode === 'tps' ? ' active' : ''}`} onClick={() => setModelChartMode('tps')}>解码速度</button>
                    <button type="button" className={`uc-seg-btn${modelChartMode === 'ttft' ? ' active' : ''}`} onClick={() => setModelChartMode('ttft')}>首字 TTFT</button>
                    <button type="button" className={`uc-seg-btn${modelChartMode === 'cache' ? ' active' : ''}`} onClick={() => setModelChartMode('cache')}>缓存命中率</button>
                  </div>
                </div>
                {report.models.length === 0 ? (
                  <div className="uc-empty">暂无模型数据</div>
                ) : (
                  <div className="uc-hbar-list">
                    {(() => {
                      const items = [...report.models].sort((a, b) => {
                        if (modelChartMode === 'tps') return (b.avgTps ?? 0) - (a.avgTps ?? 0);
                        if (modelChartMode === 'ttft') return (a.avgTtftMs ?? 999999) - (b.avgTtftMs ?? 999999);
                        return b.cacheRate - a.cacheRate;
                      });
                      const maxVal = Math.max(
                        ...items.map(m =>
                          modelChartMode === 'tps' ? (m.avgTps ?? 0) : modelChartMode === 'ttft' ? (m.avgTtftMs ?? 0) : m.cacheRate,
                        ),
                        1,
                      );
                      return items.slice(0, 10).map(m => {
                        const val =
                          modelChartMode === 'tps' ? m.avgTps : modelChartMode === 'ttft' ? m.avgTtftMs : m.cacheRate;
                        const pct = val != null ? Math.min(100, Math.round((val / maxVal) * 100)) : 0;
                        const label =
                          val == null
                            ? '—'
                            : modelChartMode === 'tps'
                              ? `${val.toFixed(1)} t/s`
                              : modelChartMode === 'ttft'
                                ? `${val} ms`
                                : `${val.toFixed(1)}%`;
                        return (
                          <div key={m.model} className="uc-hbar-row">
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.model}</span>
                            <div className="uc-hbar-track">
                              <div
                                className="uc-hbar-fill"
                                style={{ width: `${pct}%`, background: PLATFORM_META[m.platform]?.color || '#3b82f6' }}
                              />
                            </div>
                            <span className="uc-mono" style={{ textAlign: 'right', fontWeight: 600 }}>{label}</span>
                          </div>
                        );
                      });
                    })()}
                  </div>
                )}
              </div>

              <div className="uc-card">
                <div className="uc-card-head">
                  <div className="uc-card-title">模型明细排行（点击表头排序）</div>
                </div>
                <div className="uc-table-wrap">
                  <table className="uc-table">
                    <thead>
                      <tr>
                        <th>模型 / 平台</th>
                        <th className="num sortable" onClick={() => toggleSort('requests')}>请求数 ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('totalTokens')}>总 Token ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('cacheRate')}>缓存命中率 ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('avgTps')}>平均速度 ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('p95Tps')}>峰值 P95 ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('avgTtftMs')}>平均 TTFT ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('costUsd')}>参考费用 ↕</th>
                        <th className="num sortable" onClick={() => toggleSort('savedUsd')}>缓存节省 ↕</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedModels.length === 0 ? (
                        <tr><td colSpan={9} className="uc-empty">暂无模型统计数据</td></tr>
                      ) : (
                        sortedModels.map(m => (
                          <tr key={m.model}>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                                <span className="uc-dot" style={{ background: PLATFORM_META[m.platform]?.color || '#3b82f6' }} />
                                <div>
                                  <div style={{ fontWeight: 600 }}>{m.model}</div>
                                  <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>{PLATFORM_META[m.platform]?.label || m.platform}</div>
                                </div>
                              </div>
                            </td>
                            <td className="num uc-mono">{m.requests.toLocaleString()}</td>
                            <td className="num uc-mono">{fmtTokens(m.totalTokens)}</td>
                            <td className="num">
                              <div className="uc-meter">
                                <div className="uc-meter-track">
                                  <div className="uc-meter-fill" style={{ width: `${m.cacheRate}%`, background: cacheRateColor(m.cacheRate) }} />
                                </div>
                                <span className="uc-mono" style={{ color: cacheRateColor(m.cacheRate), fontWeight: 600 }}>{m.cacheRate}%</span>
                              </div>
                            </td>
                            <td className="num uc-mono" style={{ color: '#06b6d4', fontWeight: 600 }}>{m.avgTps != null ? `${m.avgTps.toFixed(1)} t/s` : '—'}</td>
                            <td className="num uc-mono">{m.p95Tps != null ? `${m.p95Tps.toFixed(1)} t/s` : '—'}</td>
                            <td className="num uc-mono">{m.avgTtftMs != null ? `${m.avgTtftMs} ms` : '—'}</td>
                            <td className="num uc-mono" style={{ fontWeight: 600 }}>{fmtMoney(m.costUsd)}</td>
                            <td className="num uc-mono" style={{ color: '#10b981' }}>-{fmtMoney(m.savedUsd)}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          {!error && report && s && tab === 'breakdown' && (
            <>
              <div className="uc-card" style={{ marginBottom: 12 }}>
                <div className="uc-card-head">
                  <div>
                    <div className="uc-card-title"><PieChart size={15} /> Token 与成本构成拆解</div>
                    <div className="uc-card-desc">基于真实 Token 构成拆分，定位缓存读写与思考开销</div>
                  </div>
                  <span className="uc-mono" style={{ fontSize: 12 }}>
                    总计 {fmtTokens(s.totalTokens)} · {fmtMoney(s.costUsd)}
                  </span>
                </div>
                <div className="uc-breakdown-bar">
                  {report.breakdown.map(b => (
                    <div key={b.key} style={{ width: `${b.share * 100}%`, background: b.color }} title={`${b.name}: ${(b.share * 100).toFixed(1)}%`} />
                  ))}
                </div>
                <div className="uc-bucket-grid">
                  {report.breakdown.map(b => (
                    <div key={b.key} className="uc-bucket-item" style={{ borderLeftColor: b.color }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                        <span style={{ fontWeight: 600, fontSize: 12 }}>{b.name}</span>
                        <span className="uc-mono" style={{ fontSize: 11.5, color: 'var(--text-secondary, #9aa7b8)' }}>{(b.share * 100).toFixed(1)}%</span>
                      </div>
                      <div className="uc-mono" style={{ fontSize: 14, fontWeight: 700, marginBottom: 3 }}>
                        {fmtTokens(b.tokens)} <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-muted, #8b949e)' }}>· {fmtMoney(b.costUsd)}</span>
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>{b.note}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="uc-grid-2">
                <div className="uc-card">
                  <div className="uc-card-head">
                    <div className="uc-card-title"><FolderGit2 size={15} /> 按项目（Workspace）消耗排行</div>
                  </div>
                  <div className="uc-table-wrap">
                    <table className="uc-table">
                      <thead>
                        <tr>
                          <th>项目目录</th>
                          <th className="num">请求</th>
                          <th className="num">Token</th>
                          <th className="num">缓存率</th>
                          <th className="num">费用</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.projects.length === 0 ? (
                          <tr><td colSpan={5} className="uc-empty">暂无项目消耗记录</td></tr>
                        ) : (
                          report.projects.slice(0, 15).map(p => (
                            <tr key={p.path || p.name}>
                              <td>
                                <div style={{ fontWeight: 600 }}>{p.name}</div>
                                <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>{p.topModel}</div>
                              </td>
                              <td className="num uc-mono">{p.requests}</td>
                              <td className="num uc-mono">{fmtTokens(p.totalTokens)}</td>
                              <td className="num uc-mono" style={{ color: cacheRateColor(p.cacheRate), fontWeight: 600 }}>{p.cacheRate}%</td>
                              <td className="num uc-mono" style={{ fontWeight: 600 }}>{fmtMoney(p.costUsd)}</td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="uc-card">
                  <div className="uc-card-head">
                    <div className="uc-card-title"><Sparkles size={15} /> 缓存与跨天统计说明</div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 12, color: 'var(--text-secondary, #9aa7b8)' }}>
                    <div className="uc-kv-box">
                      <span className="uc-tag uc-tag-green" style={{ marginBottom: 4 }}>跨天恢复会话精确归日</span>
                      <div>所有 Claude / Codex / Antigravity / 原生会话均按「单次请求或单回合增量」自身的时间戳归入当天，恢复昨日会话时历史累计 Token 不会重复算入今日。</div>
                    </div>
                    <div className="uc-kv-box">
                      <span className="uc-tag uc-tag-amber" style={{ marginBottom: 4 }}>短间隔掉缓存检测</span>
                      <div>当前范围内共检测到 <strong className="uc-mono">{s.cacheDrops}</strong> 次 5 分钟内缓存命中率由 ≥60% 骤降至 &lt;35% 的事件，可在「请求明细」中筛选查看具体会话。</div>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}

          {tab === 'quotas' && (
            <div className="uc-card uc-quota-embed">
              <div className="uc-card-head">
                <div>
                  <div className="uc-card-title"><ShieldCheck size={15} /> 供应商实时额度与钱包余额</div>
                  <div className="uc-card-desc">直接拉取已配置的智谱 / 百度千帆 / DeepSeek / MiniMax / 火山方舟实时配额与余额</div>
                </div>
              </div>
              <AiUsagePanel />
            </div>
          )}

          {!error && report && tab === 'requests' && (
            <div className="uc-card">
              <div className="uc-filter-row">
                <input
                  type="text"
                  className="uc-input"
                  value={reqSearch}
                  onChange={e => setReqSearch(e.target.value)}
                  placeholder="搜索会话标题、项目名或模型..."
                />
                <select className="uc-select" value={reqSource} onChange={e => setReqSource(e.target.value)}>
                  <option value="all">全部来源</option>
                  <option value="原生会话">原生会话</option>
                  <option value="终端 CLI">终端 CLI</option>
                  <option value="ACP">ACP</option>
                  <option value="子代理">子代理</option>
                </select>
                <select className="uc-select" value={reqFlag} onChange={e => setReqFlag(e.target.value)}>
                  <option value="all">全部状态</option>
                  <option value="cache_drop">仅看短间隔掉缓存</option>
                  <option value="compacted">仅看触发压缩</option>
                  <option value="slow">仅看慢响应 (&lt;35 t/s)</option>
                </select>
              </div>
              <div className="uc-table-wrap">
                <table className="uc-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>来源</th>
                      <th>模型</th>
                      <th>项目 / 会话</th>
                      <th className="num">新输入 / 缓存读 / 输出</th>
                      <th className="num">缓存率</th>
                      <th className="num">TTFT</th>
                      <th className="num">速度</th>
                      <th className="num">费用</th>
                      <th>标记</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRequests.length === 0 ? (
                      <tr><td colSpan={10} className="uc-empty">当前筛选条件下暂无请求记录</td></tr>
                    ) : (
                      filteredRequests.map(r => (
                        <tr key={r.id} className="clickable" onClick={() => setSelectedReq(r)}>
                          <td className="uc-mono" style={{ color: 'var(--text-secondary, #9aa7b8)' }}>
                            {r.date.slice(5)} {r.timeLabel}
                          </td>
                          <td>
                            <span
                              className="uc-tag uc-tag-muted"
                              style={{ borderLeft: `3px solid ${PLATFORM_META[r.platform]?.color || '#3b82f6'}` }}
                            >
                              {r.source}
                            </span>
                          </td>
                          <td style={{ fontWeight: 500 }}>{r.model}</td>
                          <td style={{ maxWidth: 230, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            <div style={{ fontWeight: 500 }}>{r.project}</div>
                            <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.session}</div>
                          </td>
                          <td className="num uc-mono">
                            {fmtTokens(r.input)} / <span style={{ color: '#10b981' }}>{fmtTokens(r.cacheRead)}</span> / {fmtTokens(r.output)}
                          </td>
                          <td className="num uc-mono" style={{ color: cacheRateColor(r.cacheRate), fontWeight: 600 }}>{r.cacheRate}%</td>
                          <td className="num uc-mono">{r.ttftMs != null ? `${r.ttftMs}ms` : '—'}</td>
                          <td className="num uc-mono" style={{ color: '#06b6d4', fontWeight: 600 }}>{r.tps != null ? `${r.tps.toFixed(1)} t/s` : '—'}</td>
                          <td className="num uc-mono">{fmtMoney(r.costUsd)}</td>
                          <td>
                            {r.flags.length === 0 ? (
                              <span style={{ color: 'var(--text-muted, #8b949e)', fontSize: 11 }}>正常</span>
                            ) : (
                              r.flags.map(flag => (
                                <span
                                  key={flag}
                                  className={`uc-tag ${flag === 'cache_drop' ? 'uc-tag-amber' : flag === 'compacted' ? 'uc-tag-purple' : 'uc-tag-red'}`}
                                  style={{ marginRight: 4 }}
                                >
                                  {flag === 'cache_drop' ? '掉缓存' : flag === 'compacted' ? '已压缩' : '慢响应'}
                                </span>
                              ))
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {selectedReq && (
          <aside className="uc-drawer" aria-label="请求详情">
            <div className="uc-drawer-head">
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700, fontSize: 13.5 }}>{selectedReq.model} · {selectedReq.source}</div>
                <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {selectedReq.date} {selectedReq.timeLabel} · {selectedReq.project}
                </div>
              </div>
              <button type="button" className="uc-icon-btn" onClick={() => setSelectedReq(null)}><X size={13} /></button>
            </div>
            <div className="uc-drawer-body">
              <div className="uc-kv-grid">
                <div className="uc-kv-box">
                  <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>解码速度</div>
                  <div className="uc-mono" style={{ fontSize: 15, fontWeight: 700, color: '#06b6d4' }}>
                    {selectedReq.tps != null ? `${selectedReq.tps.toFixed(1)} tok/s` : '—'}
                  </div>
                </div>
                <div className="uc-kv-box">
                  <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>首字延迟 TTFT</div>
                  <div className="uc-mono" style={{ fontSize: 15, fontWeight: 700 }}>
                    {selectedReq.ttftMs != null ? `${selectedReq.ttftMs} ms` : '—'}
                  </div>
                </div>
                <div className="uc-kv-box">
                  <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>缓存命中率</div>
                  <div className="uc-mono" style={{ fontSize: 15, fontWeight: 700, color: cacheRateColor(selectedReq.cacheRate) }}>
                    {selectedReq.cacheRate}%
                  </div>
                </div>
                <div className="uc-kv-box">
                  <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)' }}>费用 / 缓存节省</div>
                  <div className="uc-mono" style={{ fontSize: 14, fontWeight: 700 }}>
                    {fmtMoney(selectedReq.costUsd)} <span style={{ fontSize: 11, color: '#10b981' }}>省 {fmtMoney(selectedReq.savedUsd)}</span>
                  </div>
                </div>
              </div>

              <div className="uc-card" style={{ padding: 11 }}>
                <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 8 }}>Token 明细</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>未命中新输入</span><span className="uc-mono">{fmtTokens(selectedReq.input)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>缓存读取 (Cache Read)</span><span className="uc-mono" style={{ color: '#10b981' }}>{fmtTokens(selectedReq.cacheRead)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>缓存写入 (Cache Create)</span><span className="uc-mono" style={{ color: '#f59e0b' }}>{fmtTokens(selectedReq.cacheWrite)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>正文输出 (Output)</span><span className="uc-mono">{fmtTokens(selectedReq.output)}</span></div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}><span>思维链 (Reasoning)</span><span className="uc-mono" style={{ color: '#a855f7' }}>{fmtTokens(selectedReq.reasoning)}</span></div>
                </div>
              </div>

              <div className="uc-kv-box" style={{ fontSize: 12 }}>
                <div style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)', marginBottom: 3 }}>会话与项目</div>
                <div style={{ fontWeight: 600 }}>{selectedReq.session}</div>
                {selectedReq.projectPath && <div className="uc-mono" style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)', marginTop: 3 }}>{selectedReq.projectPath}</div>}
              </div>

              {selectedReq.note && (
                <div className="uc-kv-box" style={{ fontSize: 12, borderLeft: '3px solid #f59e0b' }}>
                  <div style={{ fontWeight: 600, color: '#f59e0b', marginBottom: 2 }}>诊断说明</div>
                  <div>{selectedReq.note}</div>
                </div>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
