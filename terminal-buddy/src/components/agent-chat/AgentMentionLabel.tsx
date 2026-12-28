import { AgentIcon } from './AgentIcon';

/** 输入草稿与已发送消息共用的 Agent 标签内容。 */
export function AgentMentionLabel({ agent, label }: {
  agent: 'claude' | 'codex' | 'antigravity';
  label: string;
}) {
  return <><AgentIcon provider={agent} className="agent-user-tag-logo" /><span>{label}</span></>;
}
