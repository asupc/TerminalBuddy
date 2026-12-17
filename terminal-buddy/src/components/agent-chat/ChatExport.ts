import type { AiSession } from '../../services/tauri';

function formatTimestamp(ms?: number | null): string {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return '';
  }
}

/** 将原生会话导出为干净可读的 Markdown（过滤嘈杂的底层工具载荷与 Todo 原始快照）。 */
export function exportSessionToMarkdown(session: AiSession): string {
  const lines: string[] = [];
  lines.push(`# ${session.title || 'AI 会话记录'}`);
  lines.push('');
  lines.push(`- **Agent**: ${session.provider}`);
  if (session.model) lines.push(`- **模型**: ${session.model}`);
  if (session.providerName) lines.push(`- **供应商**: ${session.providerName}`);
  lines.push(`- **项目目录**: \`${session.projectPath}\``);
  if (session.worktree) lines.push(`- **Worktree 分支**: \`${session.worktree.branch}\``);
  if (session.forkedFrom) {
    lines.push(`- **分叉自**: ${session.forkedFrom.sessionTitle || session.forkedFrom.sessionId}`);
  }
  lines.push(`- **导出时间**: ${formatTimestamp(Date.now())}`);
  lines.push('');

  for (const msg of session.messages) {
    if (msg.todo) continue;
    if (msg.subagent) continue;
    if (msg.role === 'tool') continue;
    if (msg.role === 'system') {
      if (msg.modelSwitch || msg.systemNotice) {
        lines.push(`> *${msg.text.trim()}*`);
        lines.push('');
      }
      continue;
    }
    const time = formatTimestamp(msg.createdAt);
    const heading = msg.role === 'user' ? '## 用户' : '## 助手';
    lines.push(time ? `${heading} (${time})` : heading);
    lines.push('');
    if (msg.images && msg.images.length > 0) {
      lines.push(`*附件图片：${msg.images.map(img => img.name || 'image').join('、')}*`);
      lines.push('');
    }
    lines.push(msg.text.trim());
    lines.push('');
  }

  return lines.join('\n');
}

/** 触发浏览器 / WebView 下载 Markdown 文件。 */
export function downloadSessionMarkdown(session: AiSession): string {
  const markdown = exportSessionToMarkdown(session);
  const safeTitle = (session.title || 'session')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '') || 'session';
  const dateTag = new Date().toISOString().slice(0, 10);
  const filename = `${safeTitle}-${dateTag}.md`;
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
