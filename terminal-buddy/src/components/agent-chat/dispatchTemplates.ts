/** 快捷多 Agent 编排模板（纯逻辑，不依赖运行时桥接，便于 node 单测直接加载）。 */

export interface DispatchTemplate {
  name: string;
  label: string;
  description: string;
  prompt: string;
}

export const DISPATCH_TEMPLATES_STORAGE_KEY = 'agent-dispatch-templates-v1';

export const BUILTIN_DISPATCH_TEMPLATES: DispatchTemplate[] = [
  {
    name: 'plan-impl-review',
    label: 'Claude 规划 → 人工确认 → Antigravity 实施 → Codex 审核',
    description: '标准三阶段流水线：先出方案等你拍板，再跨引擎实施与独立审核',
    prompt: '请先基于当前仓库现状制定分步实施计划（本回合只做分析与方案设计，不修改代码）。等我确认计划后：先使用 agent:antigravity 按确认的方案执行实施开发；实施完成收到自动唤醒后，再使用 agent:codex 对改动进行代码审查与编译/测试验证；最后汇总各阶段结论向我汇报。',
  },
  {
    name: 'plan-impl',
    label: '规划 → Antigravity 实施',
    description: '主控先出方案并确认，Antigravity 负责落地',
    prompt: '先给出简明分步实施计划供我确认；确认后使用 agent:antigravity 按方案实施，完成后自动唤醒你汇总改动结果与验证情况。',
  },
  {
    name: 'research-impl-review',
    label: '调研 → 实施 → 审核',
    description: '并行/串行跨引擎调研、编码与测试复核',
    prompt: '先简要梳理需求与相关代码路径；随后使用 agent:antigravity 调研并给出技术选型与风险说明（role="research" 思路）；确认后实施，最后使用 agent:codex 审核并运行必要测试，完成后汇总。',
  },
];

export function sanitizeTemplateName(raw: string): string {
  const clean = raw.trim().replace(/^\/+/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean.slice(0, 32);
}

/** 合并自定义模板与内置模板（同名自定义覆盖内置，内置顺序保持在前）。 */
export function mergeCustomTemplates(rawJson: string | null): DispatchTemplate[] {
  if (!rawJson) return [...BUILTIN_DISPATCH_TEMPLATES];
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [...BUILTIN_DISPATCH_TEMPLATES];
    const customs: DispatchTemplate[] = [];
    for (const item of parsed.slice(0, 20)) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? sanitizeTemplateName(rec.name) : '';
      const prompt = typeof rec.prompt === 'string' ? rec.prompt.trim() : '';
      if (!name || !prompt) continue;
      customs.push({
        name,
        label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : name,
        description: typeof rec.description === 'string' ? rec.description : '自定义编排模板',
        prompt,
      });
    }
    const merged = [...BUILTIN_DISPATCH_TEMPLATES.filter(b => !customs.some(c => c.name === b.name))];
    return [...merged, ...customs];
  } catch {
    return [...BUILTIN_DISPATCH_TEMPLATES];
  }
}

/** 提取仅包含自定义（非内置同名）的模板列表用于持久化。 */
export function extractCustomTemplates(templates: DispatchTemplate[]): DispatchTemplate[] {
  return templates.filter(t => !BUILTIN_DISPATCH_TEMPLATES.some(b => b.name === t.name && b.prompt === t.prompt));
}

/** 用户直接键入 `/plan-impl-review [补充说明]` 回车时展开为编排提示词。 */
export function matchDispatchTemplateSlash(text: string, templates: DispatchTemplate[]): string | null {
  const m = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return null;
  const tpl = templates.find(t => t.name.toLowerCase() === (m[1] ?? '').toLowerCase());
  if (!tpl) return null;
  const extra = (m[2] ?? '').trim();
  return extra ? `${tpl.prompt}\n\n补充要求：${extra}` : tpl.prompt;
}
