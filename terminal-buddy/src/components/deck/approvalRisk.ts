/**
 * 并行指挥舱 · 审批风险分级（纯函数、无外部依赖）。
 *
 * 安全红线：
 * - 「放行常规」只循环调用现有单次审批接口放行 safe === true 的条目；
 * - 高危命令（git push、kubectl、reset --hard、rm、docker restart 等）、
 *   项目目录外文件写入、密钥/环境/CI 发布配置写入一律 safe === false；
 * - Bash 链式命令（&& / || / ; / |）要求每一段都命中只读/测试白名单，且不允许文件重定向写入。
 */

export interface ApprovalRiskInput {
  kind?: string;
  command?: string;
  filePath?: string;
  cwd?: string;
  projectRoot?: string;
}

export interface ApprovalRiskResult {
  safe: boolean;
  reason: string;
  riskLabel: string;
}

const SHELL_KINDS = new Set(['bash', 'shell', 'terminal', 'runcommand', 'exec', '执行命令']);
const EDIT_KINDS = new Set(['edit', 'write', 'multiedit', 'fileedit', 'filewrite', 'notebookedit', '文件变更']);

const HIGH_RISK_COMMAND_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\bgit\s+push\b/i, label: 'Git 远程推送' },
  { re: /\breset\s+--hard\b/i, label: '硬重置工作区' },
  { re: /\bgit\s+clean\s+-[a-z]*f/i, label: '强制清理未跟踪文件' },
  { re: /(?:^|[;&|(\s])rm\s+(?:-[a-zA-Z]+\s+)*[^|\n;&]+/i, label: '删除文件操作' },
  { re: /\b(rmdir|Remove-Item|del\s+\/[fsq]|rd\s+\/s)\b/i, label: '目录/文件删除' },
  { re: /\bkubectl\b/i, label: '集群变更（kubectl）' },
  { re: /\bhelm\s+(upgrade|delete|rollback|install|uninstall)\b/i, label: 'Helm 集群发布变更' },
  { re: /\bdocker\s+(restart|stop|kill|rm|rmi)\b|\bdocker\s+compose\s+(down|restart|up)\b/i, label: '容器重启或删除' },
  { re: /\bsystemctl\b/i, label: '系统服务控制' },
  { re: /\b(sudo|doas)\s+/i, label: '提权执行' },
  { re: /\b(shutdown|reboot|mkfs\w*|dd\s+if=)\b/i, label: '系统级破坏操作' },
  { re: /\b(pkill|kill\s+-9|taskkill)\b/i, label: '强制终止进程' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b/i, label: '包发布到远端仓库' },
  { re: /\b(curl|wget)\b[^|\n]*\|\s*(sh|bash|zsh)\b/i, label: '远程脚本管道执行' },
  { re: /\b(drop\s+table|truncate\s+table|drop\s+database)\b/i, label: '数据库结构破坏' },
];

const SAFE_COMMAND_PREFIX: ReadonlyArray<RegExp> = [
  /^npm\s+(test|run\s+(test|lint|build|typecheck|tsc|check))(?:\s|$)/i,
  /^pnpm\s+(test|lint|build|typecheck|check|dev)(?:\s|$)/i,
  /^pnpm\s+run\s+(test|lint|build|typecheck|check)(?:\s|$)/i,
  /^yarn\s+(test|lint|build)(?:\s|$)/i,
  /^npx\s+(tsc|vitest|eslint)(?:\s|$)/i,
  /^cargo\s+(test|check|clippy|build)(?:\s|$)/i,
  /^go\s+(test|vet|build)(?:\s|$)/i,
  /^git\s+(status|diff|log|show|rev-parse)(?:\s|$)/i,
  /^(?:\.\/|\.\.\\)?gradlew(?:\.bat)?\s+[\w:.-]*(?:test|lint|check)[\w:.-]*(?:\s|$)/i,
  /^(?:\.\/)?gradlew(?:\.bat)?\s+[\w:.-]*(?:test|lint|check)[\w:.-]*(?:\s|$)/i,
  /^python(?:3)?\s+-m\s+(?:pytest|unittest)(?:\s|$)/i,
  /^pytest(?:\s|$)/i,
  /^ls(?:\s|$)|^pwd(?:\s|$)/i,
];

const isSafeBashCommand = (rawCommand: string): { safe: boolean; reason: string } => {
  const cmd = rawCommand.trim();
  if (!cmd) return { safe: false, reason: '空命令' };

  for (const p of HIGH_RISK_COMMAND_PATTERNS) {
    if (p.re.test(cmd)) return { safe: false, reason: p.label };
  }
  // 文件重定向写入（> / >> / 2> 写文件）不进入批量白名单
  if (/>>?|&>/.test(cmd.replace(/2>&1/g, ''))) {
    return { safe: false, reason: '包含重定向写入文件' };
  }

  // 按管道/逻辑/分号切段，要求每一段都独立命中白名单
  const segments = cmd
    .split(/\s*(?:&&|\|\||[;|]|\n)\s*/)
    .map(s => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return { safe: false, reason: '无法解析命令段' };

  for (const seg of segments) {
    const cleanSeg = seg.replace(/^\(|\)$/g, '').trim();
    const matched = SAFE_COMMAND_PREFIX.some(re => re.test(cleanSeg));
    if (!matched) return { safe: false, reason: `非白名单命令段：${cleanSeg.slice(0, 40)}` };
    // gradlew / maven 等参数中若夹带 publish/deploy 也不放行
    if (/\b(publish|deploy|uploadArchives)\b/i.test(cleanSeg)) {
      return { safe: false, reason: '构建命令包含发布任务' };
    }
  }
  return { safe: true, reason: segments.length > 1 ? '白名单链式测试/构建命令' : '白名单测试/构建/只读命令' };
};

const normalizeSlashes = (p: string): string => p.replace(/\\/g, '/');

const isPathInsideRoot = (target: string, root: string): boolean => {
  const t = normalizeSlashes(target).replace(/\/+$/, '').toLowerCase();
  const r = normalizeSlashes(root).replace(/\/+$/, '').toLowerCase();
  if (!r) return false;
  return t === r || t.startsWith(`${r}/`);
};

const SENSITIVE_FILE_RE = /(?:^|\/)(\.env[^/]*|id_rsa[^/]*|id_ed25519[^/]*|credentials\.json|secrets?\.(?:json|ya?ml|toml)|[^/]+\.(?:pem|key|p12|pfx|keystore|jks))$/i;
const SENSITIVE_DIR_RE = /\/(?:\.ssh|\.aws|\.gnupg|\.kube)\//i;
const CI_RELEASE_RE = /(?:\/\.github\/workflows\/[^/]+\.ya?ml|\/\.gitlab-ci\.ya?ml|\/Jenkinsfile)$/i;

export const classifyApprovalRisk = (input: ApprovalRiskInput): ApprovalRiskResult => {
  const kind = (input.kind || '').trim();
  const lowerKind = kind.toLowerCase();

  if (SHELL_KINDS.has(lowerKind)) {
    const r = isSafeBashCommand(input.command || '');
    return r.safe
      ? { safe: true, reason: r.reason, riskLabel: '' }
      : { safe: false, reason: r.reason, riskLabel: `${r.reason} · 需单独确认` };
  }

  if (EDIT_KINDS.has(lowerKind)) {
    const root = (input.projectRoot || input.cwd || '').trim();
    const filePath = (input.filePath || '').trim();
    if (!filePath) {
      return { safe: false, reason: '未获取到目标文件路径', riskLabel: '目标路径未知 · 需单独确认' };
    }
    if (!root) {
      return { safe: false, reason: '缺少项目根目录用于边界校验', riskLabel: '无法校验目录边界 · 需单独确认' };
    }
    // 将相对路径拼到 cwd 或 projectRoot 下（简单处理 ./ 与 ../）
    const baseDir = normalizeSlashes(input.cwd || root).replace(/\/+$/, '');
    const rawNorm = normalizeSlashes(filePath);
    const isAbs = /^[a-zA-Z]:\//.test(rawNorm) || rawNorm.startsWith('/');
    const combined = isAbs ? rawNorm : `${baseDir}/${rawNorm}`;
    const parts: string[] = [];
    for (const part of combined.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    const drive = combined.match(/^([a-zA-Z]:)/i)?.[1] || '';
    const resolved = (drive ? `${drive}/` : '/') + parts.filter((p, i) => !(i === 0 && drive && p === drive)).join('/');

    if (!isPathInsideRoot(resolved, root)) {
      return { safe: false, reason: `写入路径超出项目目录（${resolved}）`, riskLabel: '目录外文件写入 · 需单独确认' };
    }
    const checkPath = `/${resolved.replace(/^\/+/, '')}`;
    if (SENSITIVE_FILE_RE.test(checkPath) || SENSITIVE_DIR_RE.test(`${checkPath}/`)) {
      return { safe: false, reason: '环境变量、密钥或凭证文件', riskLabel: '敏感配置/密钥文件 · 需单独确认' };
    }
    if (CI_RELEASE_RE.test(checkPath)) {
      return { safe: false, reason: 'CI/CD 发布流水线配置', riskLabel: 'CI 发布配置 · 需单独确认' };
    }
    return { safe: true, reason: '项目内普通源码编辑', riskLabel: '' };
  }

  return { safe: false, reason: `其他工具授权（${kind || '未知'}）`, riskLabel: '需逐条核对参数 · 需单独确认' };
};

export interface ExtractedApprovalInfo {
  kind: string;
  command: string;
  filePath: string;
  reason: string;
  hasQuestions: boolean;
}

const asRecord = (v: unknown): Record<string, unknown> => (
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
);

const pickString = (obj: Record<string, unknown>, keys: string[]): string => {
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
};

/** 从 AiApproval.details 中稳健提取工具名、命令/路径、原因与是否为问答卡。 */
export const extractApprovalDetails = (details: unknown): ExtractedApprovalInfo => {
  const d = asRecord(details);
  const input = asRecord(d.input ?? d.toolInput ?? d.arguments);
  const kind = pickString(d, ['toolName', 'tool_name', 'title', 'kind', 'method']) || '工具调用';
  let command = pickString(d, ['command', 'parsedCmd', 'cmd']);
  if (!command) command = pickString(input, ['command', 'cmd', 'script']);
  const filePath = pickString(d, ['filePath', 'file_path', 'path', 'targetFile'])
    || pickString(input, ['file_path', 'filePath', 'path', 'notebook_path']);
  if (!command && !filePath && kind) {
    const summary = pickString(d, ['description', 'summary', 'diffSummary']);
    if (summary) command = summary;
  }
  const reason = pickString(d, ['reason', 'description', 'prompt']);
  const questions = d.questions;
  const hasQuestions = Array.isArray(questions) && questions.length > 0;
  if (hasQuestions && !command && !filePath) {
    const firstQ = asRecord(questions[0]);
    const qText = pickString(firstQ, ['question', 'label', 'text', 'header']);
    if (qText) command = qText;
  }
  return { kind, command, filePath, reason, hasQuestions };
};
