// 共享演示数据：贴合 TerminalBuddy 真实业务（终端 / AI 会话 / Git / 远程 / 定时任务）
window.TB_MOCK = {
  projects: [
    {
      id: 'tb',
      name: 'terminal-buddy',
      path: 'D:\\terminal-buddy',
      branch: 'feat/pty-reconnect',
      color: '#4CC9E0',
      sessions: [
        { id: 's-claude', kind: 'agent', provider: 'claude', title: '修复 PTY 断线重连', status: 'running', meta: 'Sonnet 4.6 · 刚刚', view: 'chat' },
        { id: 's-codex', kind: 'agent', provider: 'codex', title: '重构设置页布局', status: 'attention', meta: '等待审批 · 2 分钟', view: 'chat' },
        { id: 's-test', kind: 'agent', provider: 'claude', title: '补充会话恢复单测', status: 'done', meta: '已完成 · 18 分钟前', view: 'chat' },
        { id: 's-ps', kind: 'terminal', termType: 'pwsh', badge: 'PS7', title: 'PowerShell 7 · 构建', status: 'running', meta: '本地 · pnpm build', view: 'terminal' },
        { id: 's-git', kind: 'git', badge: '5', title: '未提交变更', status: 'none', meta: '+128 −34', view: 'diff' },
      ],
      commands: [
        { name: 'Claude Code', type: 'agent' },
        { name: 'Codex CLI', type: 'agent' },
        { name: 'pnpm dev:web', type: 'cmd' },
        { name: 'cargo test --lib', type: 'cmd' },
      ],
    },
    {
      id: 'api',
      name: 'api-gateway',
      path: 'D:\\work\\api-gateway',
      branch: 'main',
      color: '#8B7CFF',
      sessions: [
        { id: 's-api1', kind: 'terminal', badge: 'SSH', title: '生产网关 · SSH', status: 'running', meta: 'root@10.20.0.15:22', view: 'terminal' },
        { id: 's-api2', kind: 'agent', provider: 'claude', title: '排查 502 网关超时', status: 'idle', meta: '历史会话 · 昨天', view: 'chat' },
      ],
      commands: [
        { name: 'Docker · gateway-dev', type: 'docker' },
        { name: 'K8s · ingress-pod', type: 'k8s' },
      ],
    },
    {
      id: 'ops',
      name: 'infra-ops',
      path: 'D:\\ops\\scripts',
      branch: '',
      color: '#FBBF24',
      sessions: [
        { id: 's-cron', kind: 'task', badge: '⏱', title: '每日构建巡检', status: 'none', meta: '定时任务 · 09:00', view: 'terminal' },
      ],
      commands: [{ name: '远程桌面 · 跳板机', type: 'rdp' }],
    },
  ],

  tabs: [
    { id: 's-claude', icon: 'sparkles', title: '修复 PTY 断线重连', provider: 'claude', status: 'running', view: 'chat', closable: true },
    { id: 's-codex', icon: 'bot', title: '重构设置页布局', provider: 'codex', status: 'attention', view: 'chat', closable: true },
    { id: 's-ps', icon: 'terminal', title: 'PowerShell 7', status: 'running', view: 'terminal', closable: true },
    { id: 's-git', icon: 'git-branch', title: '未提交变更', count: 5, view: 'diff', closable: true },
  ],

  userPrompt: 'Windows 下 SSH 断开再重连后，原来的 claude 会话会丢输出。帮我看下 sessionRestore 和 terminal_service 这块，不要改 portable-pty-patched 补丁层，先给出最小修复并跑测试验证。',

  chatItems: [
    { type: 'thinking', duration: '12s', summary: '分析了 sessionRestore.ts、terminal_service.rs 等 4 个文件', open: false },
    { type: 'tools', items: [
      { tool: 'Read', target: 'src/services/sessionRestore.ts', detail: '读取 214 行', state: 'done' },
      { tool: 'Grep', target: 'reconnect | scrollback | buffer', detail: '12 处匹配', state: 'done' },
      { tool: 'Read', target: 'src-tauri/src/services/terminal_service.rs', detail: '读取 380–520 行', state: 'done' },
    ]},
    { type: 'assistant', html: `
      <p>找到原因了：重连时 <code>reconcileBackendSessions</code> 直接用新 PTY 覆盖了本地会话句柄，但后端环形缓冲区（scrollback buffer）在断线期间仍然保留，前端恢复标签时却没有请求回放这段增量输出。</p>
      <p>最小修复分三步，不动 <code>portable-pty-patched/</code>：</p>
      <ol>
        <li>在 <a class="file-link">terminal_service.rs</a> 的 <code>attach_terminal</code> 中返回断线期间的增量字节序列（从 <code>last_seq</code> 起）。</li>
        <li>在 <a class="file-link">sessionRestore.ts</a> 恢复标签时，先挂载 xterm 再按序回放缓冲，最后才标记 <code>starting = false</code>，避免竞态写入被丢弃。</li>
        <li>补一个重连回放的 Rust 单元测试。</li>
      </ol>
    ` },
    { type: 'todo', title: '任务清单', items: [
      { text: '定位重连后增量输出丢失的根因', done: true },
      { text: '实现 attach 增量回放与前端时序对齐', done: true },
      { text: '运行 cargo test 验证重连与并发写入', done: false, active: true },
    ]},
    { type: 'approval', id: 'ap-1', tool: 'Bash', command: 'cargo test --lib services::terminal', reason: '该命令会编译并运行 Rust 测试，可能需要 30–60 秒', status: 'pending' },
    { type: 'changes', title: '本轮已修改 2 个文件', add: 96, del: 18, files: [
      { path: 'src/services/sessionRestore.ts', add: 42, del: 6 },
      { path: 'src-tauri/src/services/terminal_service.rs', add: 54, del: 12 },
    ]},
  ],

  approvalQueue: [
    { id: 'q-1', session: '修复 PTY 断线重连', provider: 'claude', kind: 'Bash', command: 'cargo test --lib services::terminal', time: '刚刚' },
    { id: 'q-2', session: '重构设置页布局', provider: 'codex', kind: 'Edit', command: '写入 terminal-buddy/src/components/settings/SettingsPage.tsx', time: '1 分钟前' },
  ],

  terminalLines: [
    { t: 'cmd', text: 'PS D:\\terminal-buddy\\terminal-buddy> pnpm build' },
    { t: 'out', text: '' },
    { t: 'info', text: '> terminal-buddy@1.4.2 build D:\\terminal-buddy\\terminal-buddy' },
    { t: 'info', text: '> tsc --noEmit && vite build' },
    { t: 'dim', text: 'vite v6.3.5 building for production...' },
    { t: 'dim', text: 'transforming (1,284) src/components/agent-chat/AgentChatPage.tsx' },
    { t: 'ok', text: '✓ 1,842 modules transformed.' },
    { t: 'dim', text: 'rendering chunks...' },
    { t: 'path', text: 'dist/index.html                           0.86 kB │ gzip:   0.45 kB' },
    { t: 'path', text: 'dist/assets/index-8f3a2c1.css           248.12 kB │ gzip:  41.08 kB' },
    { t: 'path', text: 'dist/assets/xterm-vendor-a91c.js        412.60 kB │ gzip: 108.22 kB' },
    { t: 'path', text: 'dist/assets/index-c4e9b0d.js            864.31 kB │ gzip: 256.74 kB' },
    { t: 'ok', text: '✓ built in 8.42s' },
    { t: 'cmd', text: 'PS D:\\terminal-buddy\\terminal-buddy> git status --short' },
    { t: 'warn', text: ' M src/services/sessionRestore.ts' },
    { t: 'warn', text: ' M src-tauri/src/services/terminal_service.rs' },
    { t: 'warn', text: ' M src-tauri/src/commands/terminal.rs' },
    { t: 'warn', text: '?? src-tauri/tests/reconnect_replay.rs' },
    { t: 'warn', text: '?? docs/specs/session-reconnect.md' },
  ],

  diffFile: 'src/services/sessionRestore.ts',
  diffStats: { add: 128, del: 34, files: 5 },
  diffLines: [
    { type: 'meta', text: '@@ -84,12 +84,21 @@ export async function restoreTabs(): Promise<void> {' },
    { type: 'ctx', text: '   const backendSessions = await getBackendTerminalSessions();' },
    { type: 'ctx', text: '   const restored = new Map<string, TerminalSession>();' },
    { type: 'del', text: '   for (const tab of savedTabs) {' },
    { type: 'del', text: '     const match = reconcileBackendSessions(tab, backendSessions);' },
    { type: 'del', text: '     if (match) restored.set(tab.id, { ...tab, id: match.id });' },
    { type: 'del', text: '   }' },
    { type: 'add', text: '   // 先按 lastSeq 拉取断线期间的增量缓冲，再挂载 xterm，避免竞态丢字节' },
    { type: 'add', text: '   const replayMap = await fetchTerminalReplayBatch(' },
    { type: 'add', text: '     savedTabs.map((t) => ({ id: t.id, lastSeq: t.lastSeq ?? 0 })),' },
    { type: 'add', text: '   );' },
    { type: 'add', text: '   for (const tab of savedTabs) {' },
    { type: 'add', text: '     const match = reconcileBackendSessions(tab, backendSessions);' },
    { type: 'add', text: '     if (!match) continue;' },
    { type: 'add', text: '     const replay = replayMap.get(match.id);' },
    { type: 'add', text: '     restored.set(tab.id, { ...tab, id: match.id, pendingReplay: replay });' },
    { type: 'add', text: '   }' },
    { type: 'ctx', text: '   markStartupRestoreComplete();' },
    { type: 'ctx', text: '   return restored;' },
  ],

  history: [
    { group: '今天', items: [
      { provider: 'claude', title: '修复 PTY 断线重连输出丢失', time: '14:32', active: true },
      { provider: 'codex', title: '重构设置页为左侧分组导航', time: '14:10' },
      { provider: 'claude', title: '补充会话恢复 Rust 单元测试', time: '11:45' },
    ]},
    { group: '昨天', items: [
      { provider: 'claude', title: 'Android 端终端输入法遮挡问题', time: '20:18' },
      { provider: 'antigravity', title: '用量统计中心接口对齐', time: '16:02' },
    ]},
  ],

  modelOptions: ['Claude Sonnet 4.6', 'Claude Opus 4.5', 'GPT-5.3 Codex', 'Gemini 3 Pro'],
  permOptions: [
    { value: 'default', label: '每次询问' },
    { value: 'acceptEdits', label: '自动编辑' },
    { value: 'bypassPermissions', label: '完全放行' },
  ],
};
