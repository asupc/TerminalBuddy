import { useMemo, useState } from 'react';
import { Gauge } from 'lucide-react';
import type { AiUsage } from '../../services/tauri';

export type QuotaWindowPref = 'auto' | '5h' | 'weekly';

const QUOTA_PREF_KEY = 'tb-agent-quota-window-pref-v1';

function readQuotaPref(): QuotaWindowPref {
  try {
    const raw = localStorage.getItem(QUOTA_PREF_KEY);
    if (raw === '5h' || raw === 'weekly' || raw === 'auto') return raw;
  } catch {
    // 忽略存储异常
  }
  return 'auto';
}

function formatTokensShort(n?: number | null): string {
  if (n == null || !Number.isFinite(n)) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** 上下文与配额窗口徽标：点击循环切换 `auto / 5h / weekly` 展示偏好，明确标示当前窗口避免 5h/周配额混淆。 */
export function QuotaBadge({ usage, compactions }: { usage?: AiUsage | null; compactions?: number }) {
  const [pref, setPref] = useState<QuotaWindowPref>(readQuotaPref);

  const cyclePref = () => {
    const order: QuotaWindowPref[] = ['auto', '5h', 'weekly'];
    const next = order[(order.indexOf(pref) + 1) % order.length];
    setPref(next);
    try {
      localStorage.setItem(QUOTA_PREF_KEY, next);
    } catch {
      // 忽略存储异常
    }
  };

  const summary = useMemo(() => {
    const used = usage?.context?.usedTokens ?? null;
    const win = usage?.context?.windowTokens ?? null;
    const totalIn = usage?.sessionTotal?.inputTokens ?? 0;
    const totalOut = usage?.sessionTotal?.outputTokens ?? 0;
    const ctxPct = used != null && win && win > 0 ? Math.min(100, Math.round((used / win) * 100)) : null;
    return { used, win, ctxPct, totalTokens: totalIn + totalOut };
  }, [usage]);

  const compactionCount = compactions && compactions > 0 ? compactions : 0;
  if (summary.ctxPct == null && summary.totalTokens === 0 && compactionCount === 0) return null;

  const prefLabel = pref === '5h' ? '5h 窗口' : pref === 'weekly' ? '周窗口' : '上下文';
  const badgeClass = summary.ctxPct != null && summary.ctxPct >= 85
    ? 'agent-quota-badge danger'
    : summary.ctxPct != null && summary.ctxPct >= 65
      ? 'agent-quota-badge warn'
      : 'agent-quota-badge';

  const title = [
    `当前视图：${prefLabel}（点击切换 auto / 5h / weekly）`,
    summary.used != null && summary.win ? `上下文：${formatTokensShort(summary.used)} / ${formatTokensShort(summary.win)} (${summary.ctxPct}%)` : '',
    summary.totalTokens > 0 ? `会话累计：${formatTokensShort(summary.totalTokens)} tokens` : '',
    compactionCount > 0 ? `已压缩 ${compactionCount} 次` : '',
  ].filter(Boolean).join('\n');

  return (
    <button type="button" className={badgeClass} onClick={cyclePref} title={title}>
      <Gauge aria-hidden="true" />
      <span>
        {prefLabel}
        {summary.ctxPct != null
          ? ` ${summary.ctxPct}%`
          : summary.totalTokens > 0
            ? ` ${formatTokensShort(summary.totalTokens)}`
            : ''}
        {compactionCount > 0 ? ` · 压缩 ${compactionCount} 次` : ''}
      </span>
    </button>
  );
}
