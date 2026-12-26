import { useState } from 'react';
import { ChevronDown, Sparkles } from 'lucide-react';
import { ChatMarkdown } from './ChatMarkdown';
import { RichHoverTrigger } from './UserMessageRichContent';

/** Skill 展开条目：标题为 skill:名称，鼠标悬停在名称上显示 Skill 的 description 详情。 */
export function SkillEntry({
  name,
  text,
  description,
}: {
  name: string;
  text: string;
  description?: string;
}) {
  const [open, setOpen] = useState(false);
  const sizeKb = (new TextEncoder().encode(text).length / 1024).toFixed(1);
  return (
    <div className={`agent-skill-entry${open ? ' open' : ''}`}>
      <button className="agent-skill-header" onClick={() => setOpen(value => !value)} aria-expanded={open}>
        <ChevronDown className="agent-skill-chevron" aria-hidden="true" />
        <span className="agent-skill-badge">SKILL</span>
        <RichHoverTrigger
          kind="skill"
          badgeLabel="SKILL"
          title={name}
          description={description || `已展开 Skill「${name}」`}
          className="agent-skill-name"
        >
          skill:{name}
        </RichHoverTrigger>
        {description && (
          <span className="agent-skill-desc-preview">{description}</span>
        )}
        <span className="agent-skill-size">{sizeKb} KB</span>
      </button>
      {open && (
        <div className="agent-skill-body">
          <ChatMarkdown text={text} />
        </div>
      )}
    </div>
  );
}

/** 无具体内容的 skill 占位（例如 Skill 内容为空时仍保留条目）。 */
export function SkillPlaceholder({
  name,
  description,
}: {
  name: string;
  description?: string;
}) {
  return (
    <div className="agent-skill-entry">
      <div className="agent-skill-header">
        <Sparkles className="agent-skill-chevron" aria-hidden="true" />
        <span className="agent-skill-badge">SKILL</span>
        <RichHoverTrigger
          kind="skill"
          badgeLabel="SKILL"
          title={name}
          description={description || `已调用 Skill「${name}」`}
          className="agent-skill-name"
        >
          skill:{name}
        </RichHoverTrigger>
        {description && (
          <span className="agent-skill-desc-preview">{description}</span>
        )}
      </div>
    </div>
  );
}
