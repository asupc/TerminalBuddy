import { invoke } from './../remoteWorkspace/core';
import type { FetchedModel } from './claudeEnhance';

export const CODEX_EFFORT_OPTIONS = [
  ['', '跟随模型默认'], ['none', '关闭 none'], ['minimal', '最低 minimal'],
  ['low', '低 low'], ['medium', '中 medium'], ['high', '高 high'],
  ['xhigh', '极高 xhigh'], ['max', '最高 MAX'], ['ultra', '超高 ultra'],
] as const;

export const DEFAULT_CODEX_EFFORT = 'max';

export interface CodexModelVariant {
  id: string;
  effort: string;
}

export interface CodexProviderView {
  id: string;
  name: string;
  baseUrl: string;
  keySet: boolean;
  keyTail: string;
  model: string;
  models: string[];
  availableModels: string[];
  modelReasoningEfforts: Record<string, string>;
  modelVariants?: CodexModelVariant[];
  contextWindow: number;
  autoCompactTokenLimit: number;
  disableResponseStorage?: boolean;
}

export interface CodexProviderInput {
  id?: string;
  name: string;
  baseUrl: string;
  /** 留空沿用已保存的密钥。 */
  apiKey?: string;
  model: string;
  modelVariants: CodexModelVariant[];
  defaultModelEffort: string;
  availableModels: string[];
  contextWindow: number;
  autoCompactTokenLimit: number;
  disableResponseStorage?: boolean;
}

export interface CodexProviderState {
  providers: CodexProviderView[];
  activeProviderId: string | null;
  configDir: string;
  configError: string | null;
}

export function getCodexProviderState(): Promise<CodexProviderState> {
  return invoke('get_codex_provider_state');
}

export function codexModelVariants(provider: CodexProviderView): CodexModelVariant[] {
  if (provider.modelVariants?.length) return provider.modelVariants;
  return (provider.models ?? [provider.model]).map(id => ({
    id, effort: provider.modelReasoningEfforts?.[id] ?? DEFAULT_CODEX_EFFORT,
  }));
}

export function saveCodexProvider(input: CodexProviderInput, activate: boolean): Promise<CodexProviderState> {
  // 旧版远程工作区仍可保存每个模型的首个档位以及选中的默认档位。
  const legacyEfforts = new Map<string, string>();
  for (const { id, effort } of input.modelVariants) {
    if (!legacyEfforts.has(id)) legacyEfforts.set(id, effort);
  }
  legacyEfforts.set(input.model, input.defaultModelEffort);
  return invoke('save_codex_provider', {
    input: { ...input, models: [...legacyEfforts.keys()], modelReasoningEfforts: Object.fromEntries(legacyEfforts) },
    activate,
  });
}

export function activateCodexProvider(id: string): Promise<CodexProviderState> {
  return invoke('activate_codex_provider', { id });
}

export function clearDefaultCodexProvider(): Promise<CodexProviderState> {
  return invoke('clear_default_codex_provider');
}

export function deleteCodexProvider(id: string): Promise<CodexProviderState> {
  return invoke('delete_codex_provider', { id });
}

export function importCodexProvider(): Promise<CodexProviderState> {
  return invoke('import_codex_provider');
}

export function fetchCodexProviderModels(baseUrl: string, apiKey: string, providerId?: string): Promise<FetchedModel[]> {
  return invoke('fetch_codex_provider_models', { baseUrl, apiKey, providerId });
}

export type CodexLoginState =
  | { status: 'starting' | 'succeeded' | 'canceled' }
  | { status: 'authorize'; url: string; userCode: string | null }
  | { status: 'failed'; message: string };

export function getCodexAccountSignedIn(): Promise<boolean> {
  return invoke('get_codex_account_signed_in');
}

export function startCodexLogin(): Promise<string> {
  return invoke('start_codex_login');
}

export function getCodexLoginStatus(id: string): Promise<CodexLoginState> {
  return invoke('get_codex_login_status', { id });
}

export function cancelCodexLogin(id: string): Promise<void> {
  return invoke('cancel_codex_login', { id });
}
