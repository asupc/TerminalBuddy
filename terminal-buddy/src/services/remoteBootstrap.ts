import { isBrowserClient, isWebBackend } from './platform';
import { isRemoteWorkspace } from './remoteWorkspace/config';

export interface BatchCallSpec {
  command: string;
  args?: Record<string, unknown>;
}

export interface BatchCallResult<T = unknown> {
  ok: boolean;
  value?: T;
  message?: string;
}

export interface BatchTransport {
  postBatch: (calls: BatchCallSpec[]) => Promise<BatchCallResult[]>;
  invokeSingle: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
  /** 启动期一次性消费缓存：调用 finishStartupBootstrapCache() 时清除。 */
  startupOnly?: boolean;
}

const STARTUP_CACHE_TTL_MS = 15_000;
const SETTINGS_CACHE_TTL_MS = 60_000;
const CATALOG_CACHE_TTL_MS = 30_000;
const SHORT_DEDUP_TTL_MS = 2_000;

/** 可以安全做并发在途去重的纯读命令。 */
const DEDUPABLE_READ_COMMANDS = new Set([
  'read_client_data',
  'get_app_settings',
  'get_all_profiles',
  'get_projects',
  'list_terminals',
  'ai_session_list',
  'ai_session_get',
  'ai_catalog',
  'list_claude_launch_targets',
  'get_codex_provider_state',
  'get_antigravity_account_state',
  'get_pending_claude_hook_decisions',
  'get_web_api_status',
  'scheduled_task_list',
  'get_system_resources',
]);

/** 按命令声明对应的缓存失效前缀/键，确保任意写入后立即可见最新值。 */
function normalizeArgsForKey(command: string, args: Record<string, unknown>): Record<string, unknown> {
  if ((command === 'read_client_data' || command === 'write_client_data') && args.key === 'saved_tabs') {
    return { ...args, key: 'web_saved_tabs' };
  }
  return args;
}

export function makeCommandCacheKey(command: string, args: Record<string, unknown> = {}): string {
  const normalized = normalizeArgsForKey(command, args);
  switch (command) {
    case 'read_client_data':
      return `read_client_data:${String(normalized.key ?? '')}`;
    case 'ai_session_get':
      return `ai_session_get:${String(normalized.id ?? '')}`;
    default:
      return command;
  }
}

export const STARTUP_BATCH_CALLS: ReadonlyArray<BatchCallSpec> = [
  { command: 'read_client_data', args: { key: 'theme' } },
  { command: 'read_client_data', args: { key: 'settings' } },
  { command: 'read_client_data', args: { key: 'file_nav' } },
  { command: 'read_client_data', args: { key: 'exclusion_patterns' } },
  { command: 'read_client_data', args: { key: 'web_saved_tabs' } },
  { command: 'read_client_data', args: { key: 'drafts_index' } },
  { command: 'read_client_data', args: { key: 'unified_workspace_view' } },
  { command: 'get_app_settings', args: {} },
  { command: 'get_all_profiles', args: {} },
  { command: 'get_projects', args: {} },
  { command: 'list_terminals', args: {} },
  { command: 'ai_session_list', args: {} },
];

export function buildSecondaryBatchCalls(includeWebApiStatus: boolean): BatchCallSpec[] {
  const calls: BatchCallSpec[] = [
    { command: 'list_claude_launch_targets', args: {} },
    { command: 'get_codex_provider_state', args: {} },
    { command: 'get_antigravity_account_state', args: {} },
    { command: 'scheduled_task_list', args: {} },
    { command: 'get_pending_claude_hook_decisions', args: {} },
  ];
  if (includeWebApiStatus) {
    calls.push({ command: 'get_web_api_status', args: {} });
  }
  return calls;
}

const STARTUP_VOLATILE_COMMANDS = new Set(['list_terminals', 'ai_session_list']);

function ttlForCommand(command: string): number {
  if (command === 'get_app_settings') return SETTINGS_CACHE_TTL_MS;
  if (command === 'ai_catalog') return CATALOG_CACHE_TTL_MS;
  if (command === 'get_pending_claude_hook_decisions') return SHORT_DEDUP_TTL_MS;
  return 0;
}

export function createRemoteBootstrapController(transport?: BatchTransport) {
  let batchSupported = true;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<unknown>>();
  const batchWaiters = new Map<string, Promise<void>>();
  const keyEpochs = new Map<string, number>();
  let globalEpoch = 0;
  const epochOf = (key: string): number => (keyEpochs.get(key) ?? 0) + globalEpoch;
  const invalidateKey = (key: string): void => {
    cache.delete(key);
    inFlight.delete(key);
    keyEpochs.set(key, (keyEpochs.get(key) ?? 0) + 1);
  };
  let startupPrefetchPromise: Promise<void> | null = null;
  let secondaryPrefetchPromise: Promise<void> | null = null;

  let criticalReady = false;
  let resolveCriticalReady: (() => void) | null = null;
  const criticalReadyPromise = new Promise<void>(resolve => {
    resolveCriticalReady = resolve;
  });

  const getTransport = async (): Promise<BatchTransport> => {
    if (transport) return transport;
    if (isRemoteWorkspace()) {
      const [{ remoteRequest }, { remoteInvoke }] = await Promise.all([
        import('./remoteWorkspace/http'),
        import('./remoteWorkspace/proxy'),
      ]);
      return {
        postBatch: async (calls) => {
          const body = await remoteRequest<{ results: BatchCallResult[] }>('/api/desktop/batch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ calls }),
          });
          return Array.isArray(body?.results) ? body.results : [];
        },
        invokeSingle: remoteInvoke,
      };
    }
    const [{ request }, { invoke: browserInvoke }] = await Promise.all([
      import('./browser/connection'),
      import('./browser/core'),
    ]);
    return {
      postBatch: async (calls) => {
        const body = await request<{ results: BatchCallResult[] }>('/api/desktop/batch', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ calls }),
        });
        return Array.isArray(body?.results) ? body.results : [];
      },
      invokeSingle: browserInvoke,
    };
  };

  const runBatch = async (calls: ReadonlyArray<BatchCallSpec>): Promise<BatchCallResult[]> => {
    const normalized = calls.map(call => ({
      command: call.command,
      args: normalizeArgsForKey(call.command, call.args ?? {}),
    }));
    const activeTransport = await getTransport();
    if (batchSupported) {
      try {
        const results = await activeTransport.postBatch(normalized);
        if (results.length === normalized.length) {
          return results;
        }
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : String(reason);
        // 兼容未升级到批量接口的旧服务端：遇到 404/405 后本页会话内降级为并行单调用。
        if (/\b40[45]\b/.test(message)) {
          batchSupported = false;
        }
      }
    }
    const settled = await Promise.allSettled(
      normalized.map(call => activeTransport.invokeSingle(call.command, call.args)),
    );
    return settled.map(item =>
      item.status === 'fulfilled'
        ? { ok: true, value: item.value }
        : { ok: false, message: item.reason instanceof Error ? item.reason.message : String(item.reason) },
    );
  };

  const runPrefetchGroup = (
    calls: ReadonlyArray<BatchCallSpec>,
    options: { startupOnly?: boolean; ttlMs?: number } = {},
  ): Promise<void> => {
    const keys = calls.map(call => makeCommandCacheKey(call.command, call.args ?? {}));
    const startEpochs = keys.map(epochOf);
    let task!: Promise<void>;
    task = (async () => {
      try {
        const results = await runBatch(calls);
        const now = Date.now();
        for (let i = 0; i < calls.length; i += 1) {
          const item = results[i];
          if (!item || !item.ok) continue;
          const call = calls[i];
          const key = keys[i];
          if (epochOf(key) !== startEpochs[i]) continue;
          const ttl = Math.max(options.ttlMs ?? STARTUP_CACHE_TTL_MS, ttlForCommand(call.command));
          cache.set(key, {
            value: item.value,
            expiresAt: now + ttl,
            startupOnly: options.startupOnly || STARTUP_VOLATILE_COMMANDS.has(call.command),
          });
        }
      } catch {
        // 预取失败不影响业务调用，后续调用会自然回退到常规 invoke。
      } finally {
        for (const key of keys) {
          if (batchWaiters.get(key) === task) {
            batchWaiters.delete(key);
          }
        }
      }
    })();
    for (const key of keys) {
      batchWaiters.set(key, task);
    }
    return task;
  };

  const prefetchStartupBatch = (): Promise<void> => {
    if (!startupPrefetchPromise) {
      startupPrefetchPromise = runPrefetchGroup(STARTUP_BATCH_CALLS, {
        ttlMs: STARTUP_CACHE_TTL_MS,
      });
    }
    return startupPrefetchPromise;
  };

  const prefetchSecondaryBatch = (includeWebApiStatus = !isBrowserClient()): Promise<void> => {
    if (!secondaryPrefetchPromise) {
      secondaryPrefetchPromise = runPrefetchGroup(buildSecondaryBatchCalls(includeWebApiStatus), {
        ttlMs: STARTUP_CACHE_TTL_MS,
      });
    }
    return secondaryPrefetchPromise;
  };

  const invalidateForMutation = (command: string, args: Record<string, unknown>): void => {
    const normalized = normalizeArgsForKey(command, args);
    if (command === 'write_client_data') {
      invalidateKey(`read_client_data:${String(normalized.key ?? '')}`);
      return;
    }
    if (command === 'create_profile' || command === 'update_profile' || command === 'delete_profile' || command === 'update_profile_last_used') {
      invalidateKey('get_all_profiles');
      return;
    }
    if (command === 'save_projects') {
      invalidateKey('get_projects');
      return;
    }
    if (command === 'start_terminal' || command === 'start_blank_terminal' || command === 'close_terminal' || command === 'update_terminal_display_name' || command === 'report_session_directory') {
      invalidateKey('list_terminals');
      return;
    }
    if (command.startsWith('ai_session_') && command !== 'ai_session_list' && command !== 'ai_session_get' && command !== 'ai_session_history') {
      invalidateKey('ai_session_list');
      if (typeof normalized.id === 'string') {
        invalidateKey(`ai_session_get:${normalized.id}`);
      }
      if (command === 'ai_session_probe_config_options') {
        invalidateKey('ai_catalog');
      }
      return;
    }
    if (command.startsWith('save_')) {
      invalidateKey('get_app_settings');
      invalidateKey('get_web_api_status');
      invalidateKey('ai_catalog');
      return;
    }
    if (command.includes('llm_provider') || command.includes('codex_provider') || command.includes('antigravity_account')) {
      invalidateKey('list_claude_launch_targets');
      invalidateKey('get_codex_provider_state');
      invalidateKey('get_antigravity_account_state');
      invalidateKey('ai_catalog');
      return;
    }
    if (command.startsWith('scheduled_task_') && command !== 'scheduled_task_list') {
      invalidateKey('scheduled_task_list');
      return;
    }
    if (command === 'answer_claude_hook_decision' || command === 'continue_claude_hook_in_terminal') {
      invalidateKey('get_pending_claude_hook_decisions');
      return;
    }
    if (command === 'import_all_data') {
      cache.clear();
      inFlight.clear();
      globalEpoch += 1;
    }
  };

  const finishStartupBootstrapCache = (): void => {
    for (const [key, entry] of cache.entries()) {
      if (entry.startupOnly) {
        cache.delete(key);
      }
    }
  };

  const markCriticalStartupReady = (): void => {
    if (criticalReady) return;
    criticalReady = true;
    resolveCriticalReady?.();
  };

  const waitForCriticalStartup = async (maxWaitMs = 4_000): Promise<void> => {
    if (criticalReady) return;
    await Promise.race([
      criticalReadyPromise,
      new Promise<void>(resolve => setTimeout(resolve, maxWaitMs)),
    ]);
  };

  const invokeWithDedup = async <T>(
    command: string,
    args: Record<string, unknown>,
    executeSingle: () => Promise<T>,
  ): Promise<T> => {
    invalidateForMutation(command, args);
    if (!DEDUPABLE_READ_COMMANDS.has(command)) {
      return executeSingle();
    }

    const key = makeCommandCacheKey(command, args);
    const pendingBatch = batchWaiters.get(key);
    if (pendingBatch) {
      await pendingBatch;
    }

    const now = Date.now();
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.value as T;
    }
    if (cached) {
      cache.delete(key);
    }

    const existing = inFlight.get(key);
    if (existing) {
      return existing as Promise<T>;
    }

    const startEpoch = epochOf(key);
    const promise = executeSingle()
      .then((value) => {
        const ttl = ttlForCommand(command);
        if (ttl > 0 && epochOf(key) === startEpoch) {
          cache.set(key, { value, expiresAt: Date.now() + ttl });
        }
        return value;
      })
      .finally(() => {
        if (inFlight.get(key) === promise) {
          inFlight.delete(key);
        }
      });
    inFlight.set(key, promise);
    return promise;
  };

  const isBatchSupported = () => batchSupported;

  return {
    prefetchStartupBatch,
    prefetchSecondaryBatch,
    finishStartupBootstrapCache,
    markCriticalStartupReady,
    waitForCriticalStartup,
    invokeWithDedup,
    invalidateForMutation,
    isBatchSupported,
  };
}

const defaultController = createRemoteBootstrapController();

/** 仅在远程工作区或浏览器后端启用启动批量预取与在途去重；本机桌面直接走 IPC。 */
export function prefetchStartupBatch(): Promise<void> {
  if (!isWebBackend()) return Promise.resolve();
  return defaultController.prefetchStartupBatch();
}

export function prefetchSecondaryBatch(): Promise<void> {
  if (!isWebBackend()) return Promise.resolve();
  return defaultController.prefetchSecondaryBatch(!isBrowserClient());
}

export function finishStartupBootstrapCache(): void {
  if (!isWebBackend()) return;
  defaultController.finishStartupBootstrapCache();
}

export function markCriticalStartupReady(): void {
  defaultController.markCriticalStartupReady();
}

export function waitForCriticalStartup(maxWaitMs = 4_000): Promise<void> {
  if (!isWebBackend()) return Promise.resolve();
  return defaultController.waitForCriticalStartup(maxWaitMs);
}

export function invokeWebWithBootstrap<T>(
  command: string,
  args: Record<string, unknown>,
  executeSingle: () => Promise<T>,
): Promise<T> {
  return defaultController.invokeWithDedup(command, args, executeSingle);
}
