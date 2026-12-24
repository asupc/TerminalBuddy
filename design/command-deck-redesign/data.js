// 方案 E · 并行指挥舱 演示数据（跨项目、多 Agent 并行会话与审批队列）
window.ED = {
  projects: [
    {
      id: 'tb', code: 'TB', name: 'terminal-buddy', label: '桌面主仓', path: 'D:\\terminal-buddy', branch: 'feat/pty-reconnect',
      sessions: [
        { id: 's-claude', kind: 'chat', provider: 'Claude', model: 'Claude Sonnet 4.6', title: '修复 PTY 断线重连', sub: 'Sonnet 4.6 · 刚刚更新', status: 'att' },
        { id: 's-codex', kind: 'chat', provider: 'Codex', model: 'GPT-5.3 Codex', title: '重构设置页布局', sub: 'Codex · 等待审批', status: 'att' },
        { id: 's-test', kind: 'chat', provider: 'Claude', model: 'Claude Sonnet 4.6', title: '补充会话恢复单测', sub: '已完成 · 18 分钟前', status: 'done' },
        { id: 's-ps', kind: 'term', provider: 'PTY', model: 'PowerShell 7', title: 'PowerShell 7 · 构建', sub: 'pnpm build · 8.42s', status: 'run' },
        { id: 's-git', kind: 'diff', provider: 'Git', model: 'Git', title: '未提交变更', sub: '5 个文件 · +128 −34', status: 'run' },
      ],
    },
    {
      id: 'api', code: 'AG', name: 'api-gateway', label: '网关服务', path: 'D:\\work\\api-gateway', branch: 'main',
      sessions: [
        { id: 's-api1', kind: 'chat', provider: 'Claude', model: 'Claude Sonnet 4.6', title: '排查 502 网关超时', sub: 'kubectl · 等待审批', status: 'att' },
        { id: 's-ssh', kind: 'term', provider: 'PTY', model: 'SSH · root@10.20.0.15', title: '生产网关 · SSH', sub: '上游 keepalive 诊断', status: 'run' },
      ],
    },
    {
      id: 'ops', code: 'OP', name: 'infra-ops', label: '运维巡检', path: 'D:\\ops\\scripts', branch: 'main',
      sessions: [
        { id: 's-cron', kind: 'chat', provider: 'Claude', model: 'Claude Sonnet 4.6', title: '每日构建巡检 · 输出汇总', sub: '定时任务 · 14 条流水线', status: 'done' },
        { id: 's-ops-lint', kind: 'chat', provider: 'Codex', model: 'GPT-5.3 Codex', title: '修复 Android Lint 报错', sub: 'UnusedResources · 等待审批', status: 'att' },
      ],
    },
  ],

  // 审批队列：唯一全局数据源。safe=true 可参与「一键放行常规项」；safe=false 为高危/外部副作用，必须单独确认。
  approvals: [
    { id: 'q-1', projId: 'tb', sessId: 's-claude', sessTitle: '修复 PTY 断线重连', provider: 'Claude', kind: 'Bash', command: 'cargo test --lib terminal_service -- --nocapture', reason: '运行 Rust 终端服务单测，验证断线回放逻辑', state: 'pending', safe: true, result: 'test result: ok. 24 passed; 0 failed (1.84s)' },
    { id: 'q-2', projId: 'tb', sessId: 's-codex', sessTitle: '重构设置页布局', provider: 'Codex', kind: 'Edit', command: 'Edit src/components/settings/SettingsPage.tsx (+86 −42)', reason: '写入设置中心左侧分组导航，保留搜索过滤', state: 'pending', safe: true, result: '已应用补丁：SettingsPage.tsx（+86 −42）' },
    { id: 'q-3', projId: 'ops', sessId: 's-ops-lint', sessTitle: '修复 Android Lint 报错', provider: 'Codex', kind: 'Bash', command: './gradlew.bat :app:lintDebug -Pci.skipRelease=true', reason: '运行 Android Lint 验证 UnusedResources 清理结果', state: 'pending', safe: true, result: 'BUILD SUCCESSFUL in 18s · 0 errors' },
    { id: 'q-4', projId: 'api', sessId: 's-api1', sessTitle: '排查 502 网关超时', provider: 'Claude', kind: 'Bash', command: 'kubectl rollout restart deployment/gateway -n prod', reason: '重载 upstream keepalive 参数使配置生效（也可热 reload）', state: 'pending', safe: false, riskLabel: '影响生产 · 需单独确认', result: 'deployment "gateway" successfully rolled out' },
  ],

  // 会话对话上下文（按 sessionId 映射）
  sessionsChat: {
    's-claude': {
      title: '修复 PTY 断线重连',
      user: 'Windows 下 SSH 断开再重连后，原来的 claude 会话会丢输出。帮我看下 sessionRestore 和 terminal_service 这块，不要改 portable-pty-patched 补丁层，先给出最小修复并跑测试验证。',
      ai: '根因是重连时 <code>reconcileBackendSessions</code> 覆盖了会话句柄，但没有回放后端环形缓冲区增量。最小修复不动补丁层：① <code>attach_terminal</code> 按 <code>last_seq</code> 返回增量字节；② 前端先取回放再挂载 xterm；③ 补 Rust 单测覆盖断线窗口。',
      tools: [['Read', 2], ['Grep', 1], ['Edit', 1]],
      files: [{ short: 'sessionRestore.ts', full: 'src/services/sessionRestore.ts', stat: '+42 −6' }, { short: 'terminal_service.rs', full: 'src-tauri/src/services/terminal_service.rs', stat: '+54 −12' }],
      apId: 'q-1',
      todo: { done: 3, total: 4, cur: '执行 cargo test 验证重放边界用例' },
    },
    's-codex': {
      title: '重构设置页布局',
      user: '把设置中心改成左侧分组导航，保留原有的所有配置项和搜索过滤。',
      ai: 'Codex 已梳理 <strong>10 个设置分组</strong>，保持原有配置键不变，顶部搜索框继续按关键字过滤所有分组中的条目。准备应用主布局补丁，请确认：',
      tools: [['Read', 3], ['Grep', 2]],
      files: [{ short: 'SettingsPage.tsx', full: 'src/components/settings/SettingsPage.tsx', stat: '+86 −42' }],
      apId: 'q-2',
      todo: { done: 2, total: 3, cur: '写入左侧分组导航与搜索联动' },
    },
    's-api1': {
      title: '排查 502 网关超时',
      user: '线上网关今天下午 502 突增，帮我看下 gateway 的 upstream 连接池和超时配置，先别重启服务。',
      ai: '502 集中在支付回调路由（占 87%）。上游 keepalive 复用数设为 32，高峰时对端提前关闭连接后未触发重试。建议在配置中开启空闲连接探测并补充 <code>proxy_next_upstream error timeout</code>——<strong>热 reload 即可生效，不需要滚动重启</strong>；若你仍想滚动重启请单独批准下方命令。',
      tools: [['Bash', 4], ['Read', 2]],
      files: [{ short: 'upstream.conf', full: 'gateway/upstream.conf', stat: '+12 −2' }, { short: 'timeout_tuning.md', full: 'docs/timeout_tuning.md', stat: '+34' }],
      apId: 'q-4',
      todo: { done: 2, total: 3, cur: '确认变更生效方式（热 reload 或重启）' },
    },
    's-ops-lint': {
      title: '修复 Android Lint 报错',
      user: '修复 android-nightly 流水线的 UnusedResources 报错，改完跑一遍 lintDebug 验证。',
      ai: '已定位并删除 <code>strings.xml</code> 中 3 个废弃字符串（共 −6 行），准备执行 <code>lintDebug</code> 验证构建是否通过：',
      tools: [['Read', 1], ['Edit', 1]],
      files: [{ short: 'strings.xml', full: 'android/app/src/main/res/values/strings.xml', stat: '−6' }],
      apId: 'q-3',
      todo: { done: 1, total: 2, cur: '运行 :app:lintDebug 验证' },
    },
    's-cron': {
      title: '每日构建巡检 · 输出汇总',
      user: '巡检今天早上的流水线结果，失败的任务列出原因。',
      ai: '今日 14 条流水线中 <strong>13 条成功，1 条失败</strong>：<code>android-nightly</code> 在 Lint 阶段因未使用资源字符串失败（<code>UnusedResources</code>）。已定位到 3 个废弃字符串，详情见变更文件。',
      tools: [['Bash', 6]],
      files: [{ short: 'strings.xml', full: 'android/app/src/main/res/values/strings.xml', stat: '−6' }],
      apId: null,
      todo: { done: 3, total: 3, cur: '汇总巡检报告已生成' },
    },
    's-test': {
      title: '补充会话恢复单测',
      user: '为会话恢复补充边界测试：重连中用户主动新建终端、乱序字节回放去重。',
      ai: '已补充 6 个 Rust 集成测试用例并全部通过，覆盖重连期间新建会话与 <code>seq</code> 重复去重场景。',
      tools: [['Edit', 2], ['Bash', 1]],
      files: [{ short: 'reconnect_replay.rs', full: 'src-tauri/tests/reconnect_replay.rs', stat: '+20' }],
      apId: null,
      todo: { done: 3, total: 3, cur: '全部用例通过' },
    },
  },

  terminalFeeds: [
    {
      title: 'PowerShell 7 · 构建', tag: '8.42s', exit: '✓ 8.42s', foot: 'pnpm build · 成功退出', color: 'mint',
      lines: [
        ['ok', '> terminal-buddy@1.4.2 build'],
        ['dim', 'vite v6.3.5 building for production...'],
        ['info', '✓ 1,842 modules transformed.'],
        ['dim', 'dist/assets/index-c4e9b0d.js  864.31 kB'],
        ['ok', '✓ built in 8.42s'],
      ],
    },
    {
      title: 'SSH · 生产网关 10.20.0.15', tag: 'SSH', exit: '实时', foot: 'tail -f nginx error.log · 0.42 load', color: 'purple',
      lines: [
        ['dim', 'Last login: 14:02:11 from 10.20.0.2'],
        ['err', 'upstream timed out (110) ... 87% POST /pay'],
        ['warn', 'keepalive pool exhausted (32/32)'],
        ['info', 'SSL_do_handshake() succeeded'],
        ['dim', 'watching upstream keepalive ...'],
      ],
    },
    {
      title: 'Cargo 测试台 · src-tauri', tag: 'PTY #3', exit: '1.84s', foot: 'cargo test --lib · 24 passed', color: 'sky',
      lines: [
        ['cmd', 'cargo test --lib terminal_service'],
        ['dim', 'Compiling terminal-buddy v1.4.2'],
        ['info', 'running 24 tests'],
        ['ok', 'test replay_gap ... ok'],
        ['ok', 'test result: ok. 24 passed'],
      ],
    },
    {
      title: 'Docker · gateway-dev', tag: '容器', exit: '运行 42 天', foot: 'docker logs -f · 端口 8080', color: 'amber',
      lines: [
        ['info', 'GET /api/sessions 200 4ms'],
        ['info', 'ws client connected (web-08)'],
        ['warn', 'token expiring in 600s, rotating'],
        ['ok', 'token rotated ok'],
        ['info', 'POST /api/chat/send 200 11ms'],
      ],
    },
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

  tasks: [
    { id: 't1', name: '每日构建巡检', cron: '0 9 * * *', human: '每天 09:00', target: 'PowerShell 7 · pnpm build + cargo test', enabled: true, status: 'run', next: '13 小时后', last: '今天 09:00 成功 · 42s' },
    { id: 't2', name: '依赖安全审计', cron: '0 2 * * *', human: '每天 02:00', target: 'terminal-buddy · pnpm audit', enabled: true, status: 'ok', next: '11 小时后', last: '今天 02:00 成功 · 18s' },
    { id: 't3', name: '开发服务器健康检查', cron: '*/5 * * * *', human: '每 5 分钟', target: 'api-gateway · SSH 探活', enabled: true, status: 'run', next: '3 分钟后', last: '刚刚成功 · 0.8s' },
    { id: 't4', name: '模型用量周报汇总', cron: '0 10 * * 1', human: '每周一 10:00', target: 'Claude Code 会话 · 生成用量摘要', enabled: true, status: 'ok', next: '4 天后', last: '周一 10:00 成功 · 1m 12s' },
    { id: 't5', name: '发布包缓存清理', cron: '0 20 * * 5', human: '每周五 20:00', target: '本地工作区 · 清理 dist 缓存', enabled: false, status: 'paused', next: '已暂停', last: '上周五成功' },
    { id: 't6', name: 'Android 夜间 Lint', cron: '0 3 * * *', human: '每天 03:00', target: 'ops/scripts · gradlew lintDebug', enabled: true, status: 'error', next: '12 小时后', last: '上次失败 · UnusedResources' },
  ],

  agentUsage: [
    { sess: '修复 PTY 断线重连', proj: 'terminal-buddy', model: 'Sonnet 4.6', tok: '4.82M', costUsd: 12.4, pct: 88 },
    { sess: '重构设置页布局', proj: 'terminal-buddy', model: 'GPT-5.3 Codex', tok: '3.16M', costUsd: 8.9, pct: 64 },
    { sess: '排查 502 网关超时', proj: 'api-gateway', model: 'Sonnet 4.6', tok: '2.94M', costUsd: 7.6, pct: 59 },
    { sess: 'Android Lint 修复', proj: 'infra-ops', model: 'GPT-5.3 Codex', tok: '1.88M', costUsd: 4.3, pct: 38 },
    { sess: '每日构建巡检', proj: 'infra-ops', model: 'Sonnet 4.6', tok: '1.42M', costUsd: 3.4, pct: 29 },
  ],
  usageDays: ['周五', '周六', '周日', '周一', '周二', '周三', '今天'],
  usageSeries: {
    labels: ['并行 AI 会话', '定时任务 Agent', '交互终端辅助'],
    colors: ['var(--purple)', '#3EE6A8', '#38BDF8'],
    values: [
      [2.2, 1.4, 1.0, 3.4, 3.8, 2.7, 3.1],
      [0.6, 0.4, 0.3, 0.7, 0.9, 0.6, 0.5],
      [0.3, 0.2, 0.1, 0.4, 0.5, 0.3, 0.3],
    ],
  },
};
