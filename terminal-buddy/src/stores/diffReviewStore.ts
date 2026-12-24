import { create } from 'zustand';

export interface DiffReviewComment {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  codeSnippet?: string;
  comment: string;
  createdAt: number;
}

export interface PendingAgentReviewFeedback {
  /** 目标原生会话 ID（可选；未指定时按 repoRoot 匹配最近打开的原生会话）。 */
  targetSessionId?: string;
  repoRoot: string;
  prompt: string;
  seq: number;
}

interface DiffReviewState {
  /** 按 repoRoot 分组暂存的行内批注列表。 */
  commentsByRepo: Record<string, DiffReviewComment[]>;
  pendingFeedback: PendingAgentReviewFeedback | null;
  addComment: (repoRoot: string, item: Omit<DiffReviewComment, 'id' | 'createdAt'>) => void;
  removeComment: (repoRoot: string, id: string) => void;
  clearComments: (repoRoot: string) => void;
  dispatchFeedbackToAgent: (repoRoot: string, prompt: string, targetSessionId?: string) => void;
  consumeFeedback: (seq: number) => void;
}

function normRepoKey(repoRoot: string): string {
  return repoRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function formatDiffReviewPrompt(comments: DiffReviewComment[]): string {
  const lines: string[] = [
    '请根据以下 Diff 行内评审批注进行定点修改：',
    '',
  ];
  comments.forEach((item, index) => {
    const loc = item.endLine > item.startLine
      ? `${item.filePath}:${item.startLine}-${item.endLine}`
      : `${item.filePath}:${item.startLine}`;
    lines.push(`${index + 1}. \`${loc}\``);
    if (item.codeSnippet?.trim()) {
      const snippet = item.codeSnippet.trim().split(/\r?\n/).slice(0, 6).join('\n');
      lines.push('```');
      lines.push(snippet);
      lines.push('```');
    }
    lines.push(`> ${item.comment.trim().replace(/\r?\n/g, '\n> ')}`);
    lines.push('');
  });
  return lines.join('\n').trim();
}

export const useDiffReviewStore = create<DiffReviewState>((set) => ({
  commentsByRepo: {},
  pendingFeedback: null,
  addComment: (repoRoot, item) => set((state) => {
    const key = normRepoKey(repoRoot);
    const prev = state.commentsByRepo[key] ?? [];
    const next: DiffReviewComment = {
      ...item,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    return {
      commentsByRepo: {
        ...state.commentsByRepo,
        [key]: [...prev, next],
      },
    };
  }),
  removeComment: (repoRoot, id) => set((state) => {
    const key = normRepoKey(repoRoot);
    const prev = state.commentsByRepo[key] ?? [];
    return {
      commentsByRepo: {
        ...state.commentsByRepo,
        [key]: prev.filter((item) => item.id !== id),
      },
    };
  }),
  clearComments: (repoRoot) => set((state) => {
    const key = normRepoKey(repoRoot);
    if (!(key in state.commentsByRepo)) return state;
    const next = { ...state.commentsByRepo };
    delete next[key];
    return { commentsByRepo: next };
  }),
  dispatchFeedbackToAgent: (repoRoot, prompt, targetSessionId) => set({
    pendingFeedback: {
      repoRoot,
      prompt,
      targetSessionId,
      seq: Date.now(),
    },
  }),
  consumeFeedback: (seq) => set((state) => (
    state.pendingFeedback?.seq === seq ? { pendingFeedback: null } : state
  )),
}));

export function getCommentsForRepo(commentsByRepo: Record<string, DiffReviewComment[]>, repoRoot: string): DiffReviewComment[] {
  return commentsByRepo[normRepoKey(repoRoot)] ?? [];
}
