// 方案 A · 精密仪器 演示数据（贴合 TerminalBuddy 真实业务实体）
window.PR = {
  projects: [
    {
      id: 'tb', name: 'terminal-buddy', color: '#4CC9E0', branch: 'feat/pty-reconnect', shortBranch: 'feat', path: 'D:\\terminal-buddy',
      sessions: [
        { id: 's-claude', kind: 'chat', provider: 'Claude', icon: 'sparkles', title: '修复 PTY 断线重连', sub: 'Sonnet 4.6 · 刚刚更新', status: 'att', tab: 's-claude' },
        { id: 's-codex', kind: 'chat', provider: 'Codex', icon: 'bot', title: '重构设置页布局', sub: 'Codex · 等待审批', status: 'att', tab: 's-codex' },
        { id: 's-test', kind: 'chat', provider: 'Claude', icon: 'sparkles', title: '补充会话恢复单测', sub: 'Claude Code · 已完成', status: 'done', tab: 's-claude' },
        { id: 's-ps', kind: 'term', icon: 'terminal', title: 'PowerShell 7 · 构建', sub: '本地 · pnpm build', status: 'term', tab: 's-ps', badge: 'PS7' },
        { id: 's-git', kind: 'git', icon: 'git-branch', title: '未提交变更', sub: '+128 −34 · 5 个文件', status: 'none', tab: 's-git', badge: '5' },
      ],
      commands: [
        { name: 'Claude Code', icon: 'sparkles', type: 'agent' },
        { name: 'Codex CLI', icon: 'bot', type: 'agent' },
        { name: 'pnpm dev:web', icon: 'play', type: 'cmd' },
        { name: 'cargo test --lib', icon: 'play', type: 'cmd' },
      ],
    },
    {
      id: 'api', name: 'api-gateway', color: '#A78BFA', branch: 'main', shortBranch: 'main', path: 'D:\\work\\api-gateway',
      sessions: [
        { id: 's-ssh', kind: 'term', icon: 'terminal', title: '生产网关 · SSH', sub: 'root@10.20.0.15:22', status: 'term', tab: 's-ps', badge: 'SSH' },
        { id: 's-api-chat', kind: 'chat', provider: 'Claude', icon: 'sparkles', title: '排查 502 网关超时', sub: 'Claude Code · 昨天', status: 'done', tab: 's-claude' },
      ],
      commands: [
        { name: 'Docker · gateway-dev', icon: 'box', type: 'cmd' },
        { name: 'K8s · ingress-pod', icon: 'cloud', type: 'cmd' },
      ],
    },
    {
      id: 'ops', name: 'infra-ops', color: '#FFB224', branch: '', shortBranch: '', path: 'D:\\ops\\scripts',
      sessions: [
        { id: 's-cron', kind: 'term', icon: 'clock', title: '每日构建巡检', sub: '定时任务 · 09:00', status: 'done', tab: 's-ps', badge: 'CRON' },
      ],
      commands: [{ name: '远程桌面 · 跳板机', icon: 'globe', type: 'rdp' }],
    },
  ],

  tabs: [
    { id: 's-claude', kind: 'chat', icon: 'sparkles', title: '修复 PTY 断线重连', status: 'run', view: 'chat', closable: true },
    { id: 's-codex', kind: 'chat', icon: 'bot', title: '重构设置页布局', status: 'att', view: 'chat', closable: true },
    { id: 's-ps', kind: 'term', icon: 'terminal', title: 'PowerShell 7', status: 'run', view: 'term', closable: true },
    { id: 's-git', kind: 'diff', icon: 'git-branch', title: '未提交变更', count: 5, view: 'diff', closable: true },
  ],

  // 全局审批队列：聊天内联审批卡、左侧待审批计数、状态栏、收件箱共用同一份状态
  approvals: {
    'ap-1': {
      id: 'ap-1', sessionId: 's-claude', provider: 'Claude', sessTitle: '修复 PTY 断线重连', kind: 'Bash',
      command: 'cargo test --lib terminal_service -- --nocapture', reason: '运行终端服务 Rust 单元测试，验证断线重连回放逻辑', state: 'pending',
      result: 'test result: ok. 24 passed; 0 failed; 0 ignored; measured; 1.84s',
    },
    'ap-2': {
      id: 'ap-2', sessionId: 's-codex', provider: 'Codex', sessTitle: '重构设置页布局', kind: 'Edit',
      command: 'Edit src/components/settings/SettingsPage.tsx (+86 −42)', reason: 'Codex 准备写入设置中心左侧分组导航布局，保留搜索过滤', state: 'pending',
      result: '已应用补丁：SettingsPage.tsx 更新成功（+86 −42）',
    },
  },

  // 主会话（s-claude）聊天条目
  chatClaude: [
    { type: 'user', text: 'Windows 下 SSH 断开再重连后，原来的 claude 会话会丢输出。帮我看下 sessionRestore 和 terminal_service 这块，不要改 portable-pty-patched 补丁层，先给出最小修复并跑测试验证。', time: '14:28:06' },
    { type: 'thinking', duration: '12.4s', text: '先梳理 attach_terminal 返回值与前端 restoreTabs 的执行顺序：断线期间后端环形缓冲区仍在累积字节，若前端只用旧 id reconcile，会跳过 offset 对齐，导致新挂载的 xterm 只收到后续实时帧。修复点放在 attach 增加 since_seq 参数 + 前端先取 replay 再挂载 xterm，无需触碰 portable-pty-patched。', open: false },
    { type: 'tools', title: '工具调用记录', open: true, items: [
      { name: 'Read', target: 'src/services/sessionRestore.ts', detail: '218 行', ok: true },
      { name: 'Grep', target: 'attach_terminal · src-tauri/src', detail: '4 处匹配', ok: true },
      { name: 'Edit', target: 'src/services/sessionRestore.ts', detail: '+42 −6', ok: true },
      { name: 'Edit', target: 'src-tauri/src/services/terminal_service.rs', detail: '+54 −12', ok: true },
    ]},
    { type: 'text', html: '<p>根因定位在 <code>reconcileBackendSessions</code>：重连时它覆盖了会话句柄，但没有回放后端环形缓冲区的增量字节。按你的约束，<strong>不动补丁层</strong>，最小改动分三步：</p><ol><li><code>terminal_service.rs</code> 的 <code>attach_terminal</code> 支持按 <code>last_seq</code> 返回断线期间的增量输出；</li><li><button class="file-link" data-open-diff="src/services/sessionRestore.ts">sessionRestore.ts</button> 先拉取增量再挂载 xterm，消除恢复竞态；</li><li>补充 <code>reconnect_replay.rs</code> 集成测试覆盖断线窗口。</li></ol>' },
    { type: 'approval', id: 'ap-1' },
    { type: 'todo', done: 3, total: 4, items: [
      { text: '分析 attach_terminal 缓冲对齐逻辑', state: 'done' },
      { text: '修改 sessionRestore 回放顺序', state: 'done' },
      { text: '补充 reconnect_replay.rs 测试夹具', state: 'done' },
      { text: '执行 cargo test 验证全部用例', state: 'active' },
    ]},
    { type: 'changes' },
  ],

  chatCodex: [
    { type: 'user', text: '把设置中心改成左侧分组导航，保留原有的所有配置项和搜索过滤。', time: '14:21:40' },
    { type: 'text', who: 'Codex CLI', model: 'GPT-5.3 Codex', html: '<p>已梳理 <strong>10 个设置分组</strong>（常规与偏好 / 终端与连接 / Agent & LLM / 扩展与服务），保留顶部搜索框按关键字实时过滤全部设置项。准备写入主布局文件，请确认补丁：</p>' },
    { type: 'approval', id: 'ap-2' },
  ],

  gitFiles: [
    { path: 'src/services/sessionRestore.ts', short: 'sessionRestore.ts', status: 'M', add: 42, del: 6, staged: false },
    { path: 'src-tauri/src/services/terminal_service.rs', short: 'terminal_service.rs', status: 'M', add: 54, del: 12, staged: true },
    { path: 'src-tauri/src/commands/terminal.rs', short: 'commands/terminal.rs', status: 'M', add: 12, del: 4, staged: false },
    { path: 'src-tauri/tests/reconnect_replay.rs', short: 'reconnect_replay.rs', status: 'A', add: 20, del: 0, staged: true },
    { path: 'docs/specs/session-reconnect.md', short: 'session-reconnect.md', status: 'A', add: 8, del: 0, staged: false },
  ],

  diffs: {
    'src/services/sessionRestore.ts': [
      { t: 'meta', s: '@@ -84,12 +84,21 @@ export async function restoreTabs(): Promise<void> {' },
      { t: 'ctx', s: '  const backendSessions = await getBackendTerminalSessions();' },
      { t: 'ctx', s: '  const restored = new Map<string, TerminalSession>();' },
      { t: 'del', s: '  for (const tab of savedTabs) {' },
      { t: 'del', s: '    const match = reconcileBackendSessions(tab, backendSessions);' },
      { t: 'del', s: '    if (match) restored.set(tab.id, { ...tab, id: match.id });' },
      { t: 'del', s: '  }' },
      { t: 'add', s: '  // 先按 lastSeq 拉取断线期间的增量缓冲，再挂载 xterm，避免竞态丢字节' },
      { t: 'add', s: '  const replayMap = await fetchTerminalReplayBatch(' },
      { t: 'add', s: '    savedTabs.map((t) => ({ id: t.id, lastSeq: t.lastSeq ?? 0 })),' },
      { t: 'add', s: '  );' },
      { t: 'add', s: '  for (const tab of savedTabs) {' },
      { t: 'add', s: '    const match = reconcileBackendSessions(tab, backendSessions);' },
      { t: 'add', s: '    if (!match) continue;' },
      { t: 'add', s: '    const replay = replayMap.get(match.id);' },
      { t: 'add', s: '    restored.set(tab.id, { ...tab, id: match.id, pendingReplay: replay });' },
      { t: 'add', s: '  }' },
      { t: 'ctx', s: '  markStartupRestoreComplete();' },
      { t: 'ctx', s: '  return restored;' },
    ],
    default: [
      { t: 'meta', s: '@@ -110,8 +110,14 @@ pub async fn attach_terminal(' },
      { t: 'ctx', s: '    &self,' },
      { t: 'ctx', s: '    terminal_id: &str,' },
      { t: 'del', s: '    _since_seq: u64,' },
      { t: 'ctx', s: ') -> Result<AttachResponse, String> {' },
      { t: 'add', s: '    since_seq: u64,' },
      { t: 'add', s: ') -> Result<AttachResponse, String> {' },
      { t: 'ctx', s: '    let session = self.get_terminal(terminal_id)?;' },
      { t: 'add', s: '    let replay = session.scrollback_since(since_seq);' },
      { t: 'add', s: '    let next_seq = session.current_seq();' },
      { t: 'ctx', s: '    session.subscribe_forwarder();' },
      { t: 'add', s: '    Ok(AttachResponse { replay, next_seq, ..Default::default() })' },
    ],
  },

  termSets: [
    {
      title: 'PowerShell 7 · 构建', tag: 'PID 24816', cwd: 'D:\\terminal-buddy\\terminal-buddy',
      prompt: 'PS D:\\terminal-buddy\\terminal-buddy>',
      lines: [
        ['cmd', 'PS D:\\terminal-buddy\\terminal-buddy> pnpm build'],
        ['info', '> terminal-buddy@1.4.2 build D:\\terminal-buddy\\terminal-buddy'],
        ['dim', '> tsc --noEmit && vite build'],
        ['ok', '✓ 1,842 modules transformed.'],
        ['', 'dist/index.html                           0.86 kB │ gzip:   0.45 kB'],
        ['', 'dist/assets/index-8f3a2c1.css           248.12 kB │ gzip:  41.08 kB'],
        ['', 'dist/assets/xterm-vendor-a91c.js        412.60 kB │ gzip: 108.22 kB'],
        ['', 'dist/assets/index-c4e9b0d.js            864.31 kB │ gzip: 256.74 kB'],
        ['ok', '✓ built in 8.42s'],
        ['cmd', 'PS D:\\terminal-buddy\\terminal-buddy> git status --short'],
        ['warn', ' M src/services/sessionRestore.ts'],
        ['warn', ' M src-tauri/src/services/terminal_service.rs'],
        ['warn', ' M src-tauri/src/commands/terminal.rs'],
        ['ok', '?? src-tauri/tests/reconnect_replay.rs'],
      ],
    },
    {
      title: 'SSH · 生产网关', tag: 'SSH 22', cwd: '/root',
      prompt: 'root@prod-gw-01:~#',
      lines: [
        ['dim', 'OpenSSH_9.6p1, OpenSSL 3.0.13 · 已连接到 10.20.0.15:22'],
        ['ok', 'Last login: Thu Dec 24 14:02:11 2026 from 10.20.0.2'],
        ['cmd', 'root@prod-gw-01:~# tail -n 4 /var/log/nginx/error.log'],
        ['err', '14:31:02 [error] upstream timed out (110: Connection timed out)'],
        ['warn', '14:31:05 [warn] upstream server temporarily disabled'],
        ['dim', 'root@prod-gw-01:~# 负载 0.42 · 内存 3.2G / 16G'],
      ],
    },
    {
      title: 'Cargo 测试台', tag: 'PTY #3', cwd: 'src-tauri',
      prompt: 'PS D:\\terminal-buddy\\src-tauri>',
      lines: [
        ['cmd', 'PS D:\\terminal-buddy\\src-tauri> cargo test --lib terminal_service'],
        ['dim', '   Compiling terminal-buddy v1.4.2 (D:\\terminal-buddy\\src-tauri)'],
        ['info', '    Finished `test` profile [unoptimized + debuginfo] target(s) in 4.12s'],
        ['ok', 'running 24 tests'],
        ['ok', 'test services::terminal_service::tests::replay_gap ... ok'],
        ['ok', 'test result: ok. 24 passed; 0 failed (1.84s)'],
      ],
    },
    {
      title: 'Docker 日志流', tag: 'CONTAINER', cwd: '/app',
      prompt: '$',
      lines: [
        ['cmd', '$ docker logs -f gateway-dev --tail 6'],
        ['ok', '2026-12-24T14:30:01Z INFO  [router] GET /api/sessions 200 4ms'],
        ['info', '2026-12-24T14:30:03Z INFO  [ws] client connected (web-08)'],
        ['warn', '2026-12-24T14:30:12Z WARN  [auth] token expiring in 600s'],
        ['ok', '2026-12-24T14:30:12Z INFO  [auth] token rotated ok'],
      ],
    },
  ],

  history: [
    { group: '今天', items: [
      { provider: 'Claude', title: '修复 PTY 断线重连输出丢失', time: '14:32', tokens: '47.6k', active: true },
      { provider: 'Codex', title: '重构设置页为左侧分组导航', time: '14:10', tokens: '31.2k' },
      { provider: 'Claude', title: '补充会话恢复 Rust 单元测试', time: '11:45', tokens: '28.4k' },
    ]},
    { group: '昨天', items: [
      { provider: 'Claude', title: 'Android 端终端输入法遮挡问题', time: '20:18', tokens: '62.1k' },
      { provider: 'Antigravity', title: '用量统计中心接口对齐', time: '16:02', tokens: '19.8k' },
    ]},
  ],

  settingsGroups: [
    { id: 'general', label: '常规与偏好', items: [
      { id: 'behavior', label: '行为设置', icon: 'sliders' },
      { id: 'appearance', label: '外观与仪器校准', icon: 'palette' },
      { id: 'hotkeys', label: '快捷键设置', icon: 'keyboard' },
      { id: 'data', label: '数据管理', icon: 'database' },
    ]},
    { id: 'terminal', label: '终端与连接', items: [
      { id: 'profiles', label: '项目与连接', icon: 'plug' },
      { id: 'web-auth', label: '网页认证', icon: 'shield' },
    ]},
    { id: 'ai', label: 'Agent & LLM', items: [
      { id: 'agent-cli', label: 'Agent 管理', icon: 'box' },
      { id: 'llm-providers', label: '模型供应商', icon: 'boxes' },
      { id: 'ai-usage', label: 'AI 用量', icon: 'zap' },
    ]},
    { id: 'extensions', label: '扩展与服务', items: [
      { id: 'web-management', label: 'Web 管理', icon: 'globe' },
    ]},
  ],

  tasks: [
    { id: 't1', name: '每日构建巡检', cron: '0 9 * * *', human: '每天 09:00', target: 'PowerShell 7 · pnpm build + cargo test', enabled: true, status: 'run', next: '13 小时后', last: '今天 09:00 成功 · 42s' },
    { id: 't2', name: '依赖安全审计', cron: '0 2 * * *', human: '每天 02:00', target: 'terminal-buddy · pnpm audit', enabled: true, status: 'ok', next: '11 小时 24 分后', last: '今天 02:00 成功 · 18s' },
    { id: 't3', name: '开发服务器健康检查', cron: '*/5 * * * *', human: '每 5 分钟', target: 'api-gateway · SSH 探活', enabled: true, status: 'run', next: '3 分钟后', last: '刚刚成功 · 0.8s' },
    { id: 't4', name: '发布包缓存清理', cron: '0 20 * * 5', human: '每周五 20:00', target: '本地工作区 · 清理 dist 缓存', enabled: false, status: 'paused', next: '已暂停', last: '上周五 20:00 成功' },
    { id: 't5', name: '模型用量周报汇总', cron: '0 10 * * 1', human: '每周一 10:00', target: 'Claude Code 会话 · 生成用量摘要', enabled: true, status: 'ok', next: '4 天后', last: '周一 10:00 成功 · 1m 12s' },
    { id: 't6', name: '文档死链巡检', cron: '0 */6 * * *', human: '每 6 小时', target: 'docs/ · 链接与锚点检查', enabled: true, status: 'error', next: '2 小时后', last: '上次失败 · 1 个失效锚点' },
  ],

  usageDays: ['周五', '周六', '周日', '周一', '周二', '周三', '今天'],
  // 各天按模型的 token 堆叠（单位 M tokens）
  usageSeries: {
    labels: ['Claude Sonnet 4.6', 'GPT-5.3 Codex', 'Gemini / 其他'],
    colors: ['var(--accent)', '#A78BFA', 'var(--green)'],
    values: [
      [1.1, 1.9, 2.1, 3.2, 3.6, 2.5, 2.8],
      [0.5, 0.6, 0.4, 0.9, 1.1, 0.8, 0.7],
      [0.2, 0.1, 0.1, 0.3, 0.4, 0.2, 0.3],
    ],
  },
  modelsShare: [
    { name: 'Claude Sonnet 4.6', pct: 56, color: 'var(--accent)' },
    { name: 'GPT-5.3 Codex', pct: 27, color: '#A78BFA' },
    { name: 'Gemini 3 Pro', pct: 11, color: 'var(--green)' },
    { name: '其他模型', pct: 6, color: 'var(--muted)' },
  ],
};
