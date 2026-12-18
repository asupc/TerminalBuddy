import { FC, useCallback, useEffect, useState } from 'react';
import { Dialog } from '../shared/Dialog';
import {
  gitCreateBranch,
  gitListStashes,
  gitReset,
  gitStashAction,
  gitStashSave,
  type GitResetMode,
  type GitStashAction,
  type GitStashItem,
} from '../../services/tauri';
import { showConfirm } from '../../services/dialog';
import { useAppStore } from '../../stores/appStore';
import './GitTortoiseDialogs.css';

// ── 1. TortoiseGit 风格 Pull 选项弹窗 ────────────────────────────────
export interface PullOptionsValue {
  rebase: boolean;
  autostash: boolean;
  prune: boolean;
}

export const GitPullOptionsDialog: FC<{
  branch: string;
  upstream: string | null;
  onConfirm: (options: PullOptionsValue) => void;
  onClose: () => void;
}> = ({ branch, upstream, onConfirm, onClose }) => {
  const [rebase, setRebase] = useState(true);
  const [autostash, setAutostash] = useState(true);
  const [prune, setPrune] = useState(false);

  const flags = [
    rebase ? '--rebase' : '',
    autostash ? '--autostash' : '',
    prune ? '--prune' : '',
  ].filter(Boolean);
  const commandPreview = `git pull -v --progress${flags.length ? ` ${flags.join(' ')}` : ''}`;

  return (
    <Dialog
      title={`拉取最新代码（${branch}）`}
      onClose={onClose}
      className="git-dialog git-tortoise-dialog"
      footer={(
        <>
          <button type="button" className="btn-secondary" onClick={onClose}>取消</button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => onConfirm({ rebase, autostash, prune })}
          >
            执行拉取
          </button>
        </>
      )}
    >
      <div className="git-tortoise-form">
        <div className="git-tortoise-meta">
          <span>当前分支：<strong>{branch}</strong></span>
          {upstream && <span>上游：<strong>{upstream}</strong></span>}
        </div>
        <label className="git-tortoise-check">
          <input type="checkbox" checked={rebase} onChange={(e) => setRebase(e.target.checked)} />
          <span>使用 Rebase 变基拉取（保持线性提交历史，避免多余合并提交）</span>
        </label>
        <label className="git-tortoise-check">
          <input type="checkbox" checked={autostash} onChange={(e) => setAutostash(e.target.checked)} />
          <span>Autostash 自动贮藏并在拉取完成后恢复未提交修改</span>
        </label>
        <label className="git-tortoise-check">
          <input type="checkbox" checked={prune} onChange={(e) => setPrune(e.target.checked)} />
          <span>Prune 清理远端已删除的跟踪分支</span>
        </label>
        <div className="git-tortoise-cmd">{commandPreview}</div>
      </div>
    </Dialog>
  );
};

// ── 2. TortoiseGit 风格 新建分支弹窗 ─────────────────────────────────
export const GitCreateBranchDialog: FC<{
  repoRoot: string;
  startPoint?: string | null;
  startLabel?: string | null;
  onCreated: () => void;
  onClose: () => void;
}> = ({ repoRoot, startPoint, startLabel, onCreated, onClose }) => {
  const showToast = useAppStore((s) => s.showToast);
  const [branchName, setBranchName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    const trimmed = branchName.trim();
    if (!trimmed) {
      setError('请输入新分支名称');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await gitCreateBranch(repoRoot, trimmed, startPoint ?? null);
      showToast(`已创建并切换至分支 ${trimmed}`, 'success');
      onCreated();
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      title={startLabel ? `基于 ${startLabel} 创建分支` : '新建并切换分支'}
      onClose={onClose}
      className="git-dialog git-tortoise-dialog"
      footer={(
        <>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={submitting}>取消</button>
          <button type="button" className="btn-primary" onClick={() => void submit()} disabled={submitting}>
            {submitting ? '创建中…' : '创建并切换'}
          </button>
        </>
      )}
    >
      <div className="git-tortoise-form">
        <label className="git-tortoise-label">
          <span>新分支名</span>
          <input
            type="text"
            className="git-tortoise-input"
            placeholder="例如：feat/git-ux"
            value={branchName}
            onChange={(e) => setBranchName(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void submit();
              }
            }}
            autoFocus
            disabled={submitting}
          />
        </label>
        <div className="git-tortoise-cmd">
          git switch -c {branchName.trim() || '<branch>'}{startPoint ? ` ${startPoint}` : ''}
        </div>
        {error && <div className="git-tortoise-error">{error}</div>}
      </div>
    </Dialog>
  );
};

// ── 3. TortoiseGit 风格 Reset (Soft / Mixed / Hard) 弹窗 ─────────────
export const GitResetDialog: FC<{
  repoRoot: string;
  branch: string;
  revision: string;
  shortHash: string;
  subject: string;
  onResetDone: () => void;
  onClose: () => void;
}> = ({ repoRoot, branch, revision, shortHash, subject, onResetDone, onClose }) => {
  const showToast = useAppStore((s) => s.showToast);
  const [mode, setMode] = useState<GitResetMode>('mixed');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const submit = async () => {
    if (mode === 'hard') {
      const ok = await showConfirm(
        `确定对分支「${branch}」执行 Hard Reset 到 ${shortHash} 吗？\n\n这会永久丢弃目标提交之后的更改及当前工作区所有未提交修改！`,
        { title: '危险操作确认：Hard Reset', confirmText: '确认 Hard Reset', cancelText: '取消', danger: true },
      );
      if (!ok) return;
    }
    setSubmitting(true);
    setError('');
    try {
      await gitReset(repoRoot, revision, mode);
      showToast(`已执行 git reset --${mode} ${shortHash}`, 'success');
      onResetDone();
      onClose();
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const modes: Array<{ key: GitResetMode; title: string; desc: string; danger?: boolean }> = [
    { key: 'soft', title: 'Soft（软重置）', desc: '仅移动 HEAD 指针，保留所有工作区修改与暂存区（最安全）。' },
    { key: 'mixed', title: 'Mixed（默认 · 混合重置）', desc: '重置 HEAD 与暂存区，保留工作区文件修改，便于重新整理提交。' },
    { key: 'hard', title: 'Hard（硬重置 · 危险）', desc: '丢弃之后的所有提交及当前工作区未提交修改，不可直接恢复。', danger: true },
  ];

  return (
    <Dialog
      title={`Reset 分支「${branch}」到 ${shortHash}`}
      onClose={onClose}
      className="git-dialog git-tortoise-dialog"
      footer={(
        <>
          <button type="button" className="btn-secondary" onClick={onClose} disabled={submitting}>取消</button>
          <button
            type="button"
            className={mode === 'hard' ? 'btn-danger' : 'btn-primary'}
            onClick={() => void submit()}
            disabled={submitting}
          >
            {submitting ? '执行中…' : `执行 Reset (--${mode})`}
          </button>
        </>
      )}
    >
      <div className="git-tortoise-form">
        <div className="git-tortoise-meta">
          目标提交：<strong>{subject}</strong>（<code>{shortHash}</code>）
        </div>
        <div className="git-tortoise-radios">
          {modes.map((item) => (
            <label
              key={item.key}
              className={`git-tortoise-radio${mode === item.key ? ' active' : ''}${item.danger ? ' danger' : ''}`}
            >
              <input
                type="radio"
                name="git-reset-mode"
                checked={mode === item.key}
                onChange={() => setMode(item.key)}
                disabled={submitting}
              />
              <div>
                <div className="git-tortoise-radio-title">{item.title}</div>
                <div className="git-tortoise-radio-desc">{item.desc}</div>
              </div>
            </label>
          ))}
        </div>
        <div className="git-tortoise-cmd">git reset --{mode} {shortHash}</div>
        {error && <div className="git-tortoise-error">{error}</div>}
      </div>
    </Dialog>
  );
};

// ── 4. TortoiseGit 风格 贮藏管理 (Stash) 弹窗 ────────────────────────
export const GitStashDialog: FC<{
  repoRoot: string;
  hasChanges: boolean;
  onChanged: () => void;
  onClose: () => void;
}> = ({ repoRoot, hasChanges, onChanged, onClose }) => {
  const showToast = useAppStore((s) => s.showToast);
  const [stashes, setStashes] = useState<GitStashItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [error, setError] = useState('');

  const loadStashes = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list = await gitListStashes(repoRoot);
      setStashes(list);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [repoRoot]);

  useEffect(() => {
    void loadStashes();
  }, [loadStashes]);

  const handleSave = async () => {
    setBusy(true);
    setError('');
    try {
      await gitStashSave(repoRoot, message.trim() || null, includeUntracked);
      setMessage('');
      showToast('已保存当前修改到贮藏列表', 'success');
      onChanged();
      await loadStashes();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleAction = async (stash: GitStashItem, action: GitStashAction) => {
    if (action === 'drop') {
      const ok = await showConfirm(`确定删除贮藏「${stash.id}：${stash.message}」吗？`, {
        title: '删除贮藏 (Stash Drop)',
        confirmText: '确认删除',
        cancelText: '取消',
        danger: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    setError('');
    try {
      await gitStashAction(repoRoot, stash.id, action);
      const label = action === 'apply' ? '应用' : action === 'pop' ? '弹出' : '删除';
      showToast(`已${label} ${stash.id}`, 'success');
      onChanged();
      await loadStashes();
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="贮藏管理 (Git Stash)"
      onClose={onClose}
      className="git-dialog git-tortoise-dialog"
      footer={<button type="button" className="btn-secondary" onClick={onClose}>关闭</button>}
    >
      <div className="git-tortoise-form">
        <div className="git-tortoise-stash-create">
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              className="git-tortoise-input"
              placeholder="贮藏备注（可选）…"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              disabled={busy || !hasChanges}
            />
            <button
              type="button"
              className="btn-primary"
              disabled={busy || !hasChanges}
              onClick={() => void handleSave()}
            >
              保存贮藏
            </button>
          </div>
          <label className="git-tortoise-check">
            <input
              type="checkbox"
              checked={includeUntracked}
              onChange={(e) => setIncludeUntracked(e.target.checked)}
              disabled={busy || !hasChanges}
            />
            <span>包含未跟踪文件 (-u){!hasChanges ? '（当前工作区干净）' : ''}</span>
          </label>
        </div>

        {error && <div className="git-tortoise-error">{error}</div>}

        <div className="git-tortoise-stash-list">
          {loading && <div className="git-empty">加载中…</div>}
          {!loading && stashes.length === 0 && <div className="git-empty">暂无贮藏记录</div>}
          {!loading && stashes.map((item) => (
            <div key={item.id} className="git-tortoise-stash-row">
              <div className="git-tortoise-stash-info">
                <div className="git-tortoise-stash-head">
                  <code>{item.id}</code>
                  <span>{item.date}</span>
                </div>
                <div className="git-tortoise-stash-msg" title={item.message}>{item.message}</div>
              </div>
              <div className="git-tortoise-stash-btns">
                <button type="button" className="btn-secondary" disabled={busy} onClick={() => void handleAction(item, 'apply')}>应用</button>
                <button type="button" className="btn-primary" disabled={busy} onClick={() => void handleAction(item, 'pop')}>弹出</button>
                <button type="button" className="btn-danger" disabled={busy} onClick={() => void handleAction(item, 'drop')}>删除</button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
};
