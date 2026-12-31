import { useEffect, useState } from 'react';
import { LogIn } from 'lucide-react';
import { isTauriRuntime } from '../../services/platform';
import { isRemoteWorkspace } from '../../services/remoteWorkspace/config';
import { openUrl } from '../../services/tauri/fs';
import {
  cancelCodexLogin, getCodexAccountSignedIn, getCodexLoginStatus, startCodexLogin,
  type CodexLoginState,
} from '../../services/tauri/codexProviders';

interface Props {
  customDefault: boolean;
  disabled: boolean;
}

export function CodexAccountSettings({ customDefault, disabled }: Props) {
  const native = isTauriRuntime();
  const local = native && !isRemoteWorkspace();
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [accountError, setAccountError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [flow, setFlow] = useState<CodexLoginState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [cancel, setCancel] = useState<(() => void) | null>(null);
  const [canceling, setCanceling] = useState(false);
  const pending = flow?.status === 'starting' || flow?.status === 'authorize';

  useEffect(() => {
    let current = true;
    void getCodexAccountSignedIn().then(value => {
      if (current) { setSignedIn(value); setAccountError(''); }
    }, error => {
      if (current) { setSignedIn(null); setAccountError(String(error)); }
    });
    return () => { current = false; };
  }, [refresh]);

  useEffect(() => {
    if (!attempt) return;
    let disposed = false;
    let finished = false;
    let id: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = async () => {
      if (id && !finished) await cancelCodexLogin(id);
    };
    const failed = (error: unknown) => {
      if (disposed) return;
      setFlow({ status: 'failed', message: String(error) });
      setCancel(null);
      void stop().catch(() => undefined);
    };
    const poll = async (knownId: string) => {
      try {
        const state = await getCodexLoginStatus(knownId);
        if (disposed) return;
        setFlow(state);
        if (state.status === 'starting' || state.status === 'authorize') {
          timer = setTimeout(() => { void poll(knownId); }, 1200);
        } else {
          finished = true;
          setCancel(null);
          setRefresh(n => n + 1);
        }
      } catch (error) {
        failed(error);
      }
    };
    void startCodexLogin().then(loginId => {
      id = loginId;
      if (disposed) { void stop().catch(() => undefined); return; }
      setCancel(() => () => {
        setCanceling(true);
        void stop().catch(error => {
          if (!disposed) { setCanceling(false); setAccountError(String(error)); }
        });
      });
      void poll(loginId);
    }, failed);
    return () => {
      disposed = true;
      clearTimeout(timer);
      void stop().catch(() => undefined);
    };
  }, [attempt]);

  return (
    <section className="llm-provider-card codex-provider-card" aria-label="Codex 官方登录">
      <div className="llm-provider-head">
        <span className="codex-provider-avatar"><LogIn size={18} /></span>
        <strong className="llm-provider-name">ChatGPT 官方登录</strong>
        <span className="llm-badge">{signedIn === null ? '未确认状态' : signedIn ? '已登录' : '未登录'}</span>
      </div>
      <p className="codex-provider-description">
        {customDefault ? '当前使用 API 供应商。取消默认供应商后，新开的 Codex 会话可使用 ChatGPT 登录。'
          : local ? '在本机浏览器授权，无需填写 API 密钥。' : '通过设备码为当前工作区的 Codex CLI 授权，无需填写 API 密钥。'}
      </p>
      {flow?.status === 'authorize' && (
        <div className="codex-login-challenge">
          {flow.userCode && <p>请先在 ChatGPT 安全设置中启用设备码登录，再打开授权页输入设备码：<code>{flow.userCode}</code></p>}
          {native
            ? <button type="button" className="claude-segment-btn mini" onClick={() => void openUrl(flow.url).catch(error => setAccountError(String(error)))}>打开官方授权页</button>
            : <a href={flow.url} target="_blank" rel="noopener noreferrer">打开官方授权页</a>}
        </div>
      )}
      {flow?.status === 'starting' && <p role="status">正在启动 Codex 授权…</p>}
      {flow?.status === 'succeeded' && <p role="status">已确认 ChatGPT 登录；重新启动已有的 Codex 会话后生效。</p>}
      {flow?.status === 'canceled' && <p role="status">已取消授权。</p>}
      {(flow?.status === 'failed' || accountError) && (
        <div className="codex-provider-error" role="alert">{flow?.status === 'failed' ? flow.message : accountError}</div>
      )}
      <div className="llm-provider-actions">
        {pending ? <button type="button" className="claude-segment-btn mini" disabled={!cancel || canceling} onClick={cancel ?? undefined}>
          {canceling ? '正在取消…' : '取消授权'}
        </button> : (
          <button type="button" className="claude-segment-btn mini" disabled={disabled || customDefault} onClick={() => {
            setFlow({ status: 'starting' });
            setAccountError('');
            setCanceling(false);
            setAttempt(n => n + 1);
          }}>{signedIn ? '重新登录' : '使用 ChatGPT 登录'}</button>
        )}
        <button type="button" className="claude-segment-btn mini" disabled={pending} onClick={() => setRefresh(n => n + 1)}>刷新登录状态</button>
      </div>
    </section>
  );
}
