import { useEffect, useState } from 'react';
import { getSystemResources, type SystemResources } from '../services/tauri';
import { recordResourceSample } from '../services/resourceHistory';
import { isWebBackend } from '../services/platform';
import { waitForCriticalStartup } from '../services/remoteBootstrap';

/** 状态栏资源读数刷新间隔：远大于 sysinfo 的 CPU 采样窗口，又足够及时。 */
const LOCAL_POLL_INTERVAL_MS = 3_000;
/** 远程 / 网页端放缓轮询频率，减少慢速链路上的背景请求和连接占用。 */
const REMOTE_POLL_INTERVAL_MS = 8_000;

/**
 * 轮询本机 CPU / 内存占用。
 * 页面隐藏时暂停轮询，回到前台立即补一次读数；失败时保留上一次值，状态栏不会闪空。
 * 浏览器模式下读到的是服务端宿主机数据。
 */
export function useSystemResources(enabled = true): SystemResources | null {
  const [resources, setResources] = useState<SystemResources | null>(null);

  useEffect(() => {
    if (!enabled) {
      setResources(null);
      return;
    }

    let cancelled = false;
    let inFlight = false;
    let warmedUp = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pollIntervalMs = isWebBackend() ? REMOTE_POLL_INTERVAL_MS : LOCAL_POLL_INTERVAL_MS;

    const schedule = (delayMs: number) => {
      clearTimeout(timer);
      if (cancelled || document.hidden) return;
      timer = setTimeout(() => { void refresh(); }, delayMs);
    };

    const refresh = async () => {
      if (cancelled || inFlight || document.hidden) return;
      inFlight = true;
      clearTimeout(timer);
      let nextDelay = pollIntervalMs;
      try {
        const next = await getSystemResources();
        if (cancelled) return;
        setResources(next);
        // 趋势图共用这份采样：保留近 2 小时，页面刷新后仍可查看。
        recordResourceSample(next);
        // 首次调用若离基准采样不足 sysinfo 最小窗口（读数为 0%），600ms 后补采一次，
        // 避免慢网下并发抢发两次请求。
        if (!warmedUp) {
          warmedUp = true;
          if (next.cpuUsage === 0) nextDelay = 600;
        }
      } catch {
        // 服务端暂时不可达时静默重试。
      } finally {
        inFlight = false;
        if (!cancelled && !document.hidden) schedule(nextDelay);
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearTimeout(timer);
        timer = undefined;
        return;
      }
      void refresh();
    };

    void waitForCriticalStartup().then(() => {
      if (!cancelled && !document.hidden) void refresh();
    });
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [enabled]);

  return resources;
}
