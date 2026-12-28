import { memo, type ReactNode } from 'react';
import { GitBranch } from 'lucide-react';
import { ChatMarkdown } from './ChatMarkdown';
import { delegationStatusLabel, type DelegationMessagePart } from './delegationMessage';

export const DelegationResultContent = memo(function DelegationResultContent({
  parts, projectPath, workDir, onOpenFileLink, renderText,
}: {
  parts: DelegationMessagePart[];
  renderText?: (text: string) => ReactNode;
  projectPath?: string;
  workDir?: string;
  onOpenFileLink?: (filePath: string, line?: number) => void;
}) {
  return (
    <div className="agent-delegation-content">
      {parts.map((part, index) => part.kind === 'markdown' ? (
        <div key={index}>{renderText ? renderText(part.text) : <ChatMarkdown text={part.text} projectPath={projectPath} workDir={workDir} onOpenFileLink={onOpenFileLink} />}</div>
      ) : (
        <details className="agent-delegation-result" key={index}>
          <summary className="agent-delegation-result-head">
            <GitBranch size={15} aria-hidden="true" />
            <span>子任务委派结果</span>
            <span className={`agent-status-badge ${part.status === 'completed' ? 'completed' : part.status === 'failed' ? 'failed' : ''}`}>
              {delegationStatusLabel(part.status)}
            </span>
          </summary>
          <dl className="agent-delegation-result-meta">
            <div><dt>任务</dt><dd>{part.taskId}</dd></div>
            <div><dt>子会话</dt><dd>{part.childSessionId}</dd></div>
          </dl>
          <div className="agent-delegation-result-body">
            {part.text ? <ChatMarkdown text={part.text} projectPath={projectPath} workDir={workDir} onOpenFileLink={onOpenFileLink} /> : <span>子任务未返回文本报告。</span>}
          </div>
        </details>
      ))}
    </div>
  );
});
