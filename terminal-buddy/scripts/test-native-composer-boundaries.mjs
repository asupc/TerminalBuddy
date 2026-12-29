import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
function load(file, mocks = {}, jsx = false) {
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: jsx ? ts.JsxEmit.ReactJSX : undefined },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(name => {
    assert(Object.hasOwn(mocks, name), `Unexpected dependency: ${name}`);
    return mocks[name];
  }, module, module.exports);
  return module.exports;
}
const rich = load('src/components/agent-chat/userMessageRich.ts');
const draft = load('src/components/agent-chat/composerDraft.ts', { './userMessageRich': rich });
const catalog = { skills: ['code-skeleton', 'token-audit'], slashCommands: ['goal', 'plan'], descriptions: { 'code-skeleton': '代码骨架' } };
const rawOf = tokens => tokens.map(token => token.kind === 'text' ? token.text : token.raw).join('');
let cases = 0;
const samples = [
  '', '普通中文 😀', '1. /goal 使用 /code-skeleton 和 $token-audit',
  '1. 第一条\n2. @src/中文.ts:23\n3. agent:codex/gpt-5.4',
  '@claude:sonnet 处理', '  @codex 审核', '请交给 agent:agy/pro 处理',
  '/login', '$LASTEXITCODE @tauri-apps/api foo@example.com',
  '<script>alert("x")</script> <>&|^%! "引号"', '\t空白  \r\n保留\n',
  '```ts\n1. const x = "skill:foo";\n```', '~~~/goal\n1. code\n~~~',
];
for (const text of samples) {
  assert.equal(rawOf(draft.tokenizeComposerDraft(text, catalog)), text);
  cases++;
}
let seed = 0x12345678;
const alphabet = [..."abc123 ./@$:;\\\n\r\t`~[](){}<>\"'中文😀"];
for (let n = 0; n < 1200; n++) {
  let text = '';
  for (let i = 0; i < n % 97; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; text += alphabet[seed % alphabet.length]; }
  assert.equal(rawOf(draft.tokenizeComposerDraft(text, catalog)), text, `草稿必须无损：${JSON.stringify(text)}`);
  cases++;
}
for (const [text, expected] of [
  ['1. 第一条', '1. 第一条\n2. '], ['9) 九', '9) 九\n10) '], ['2、 第二条', '2、 第二条\n3、 '],
  ['  3. 嵌套', '  3. 嵌套\n  4. '], ['- 无序', '- 无序\n- '], ['* [x] 已完成', '* [x] 已完成\n* [ ] '],
  ['1. ', ''], ['前文\n  2. ', '前文\n'], ['- [ ] ', ''],
]) {
  const next = draft.continueComposerList(text, text.length);
  assert.equal(next?.text, expected);
  assert.equal(next.cursor, expected.length);
  cases++;
}
for (const text of ['普通文字', '1.2 版本号', '```js\n1. 代码', '~~~~\n1. 代码', '```\n~~~\n1. 仍在代码', '1.']) {
  assert.equal(draft.continueComposerList(text, text.length), null, text);
  cases++;
}
assert.equal(draft.continueComposerList('1. 选中删除尾部', 5, 7)?.text, '1. 选中\n2. 尾部');
const afterFence = '```\n1. 代码\n```\n3. 正文';
assert.equal(draft.continueComposerList(afterFence, afterFence.length)?.text, `${afterFence}\n4. `);
const middle = '1. 第一条尾部';
const middleNext = draft.continueComposerList(middle, 6);
assert.equal(middleNext.text, '1. 第一条\n2. 尾部');
assert.equal(middleNext.cursor, 10);

for (const punctuation of ['。', '.', '！', '?', '！？']) {
  const text = `请阅读，@src/main.ts${punctuation}`;
  const tokens = rich.tokenizeUserBodyText(text, catalog);
  assert.equal(rawOf(tokens), text);
  assert.equal(tokens.find(token => token.kind === 'file')?.path, 'src/main.ts');
  cases++;
}
// 已发送消息不能把 Agent、npm 包或邮箱当成独立文件段抽走。
for (const text of ['@codex', '@claude:sonnet', '@tauri-apps/api', '@src/main.ts @codex']) {
  const parsed = rich.parseUserMessageContent(text, catalog);
  assert.equal(parsed.bodyText, text);
  assert.equal(parsed.files.length, 0);
  cases++;
}
assert(rich.tokenizeUserBodyText('  @codex 审核', catalog).some(token => token.kind === 'agent'));
assert(rich.tokenizeUserBodyText('请交给 agent:agy/pro 处理', catalog).some(token => token.kind === 'agent' && token.agent === 'antigravity'));
for (const text of ['/login', 'agent:codexify', '@codex/file.ts', '@codex.ts']) {
  const tokens = rich.tokenizeUserBodyText(text, catalog);
  assert(!tokens.some(token => token.kind === 'agent' || token.kind === 'command'), text);
}

// 路径引用在发送、展示、回填中一致；空文本附件不得再次退化为 @path。
const paths = ["src/main.ts", "src/中文 文件.ts", "C:\\项目\\with space\\main.ts", "docs/a (b)[c].md", "a\"b'c.txt", "scripts/no-extension", "src/a..b.ts", "目录/文件.ts:23", "very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/very-long/main.ts"];
for (const path of paths) {
  const reference = rich.formatUserFileReference(path);
  assert.equal(rawOf(draft.tokenizeComposerDraft(reference, catalog)), reference);
  const parsed = rich.parseUserMessageContent(reference, catalog);
  assert.equal(parsed.files.length, 1, reference);
  const file = parsed.files[0];
  if (path.endsWith(':23')) { assert.equal(file.path, path.slice(0, -3)); assert.equal(file.line, 23); }
  else assert.equal(file.path, path);
  assert.equal(parsed.bodyText, '');
  cases++;
}
for (const name of ['notes.md', '说明 [新版].md', 'a"b.txt', "'quoted'.md", ' leading.md ', 'line\nbreak.txt']) {
  for (const content of ['', '普通中文 😀', '```ts\nconst n = 1;\n```\n', '````\n```\n`````\n', '\n\t\r\n', '末尾CR\r', '<>&|^%! /goal @codex']) {
    const serialized = rich.formatUserInlineAttachment(name, content);
    const parsed = rich.parseUserMessageContent(`${serialized}\n\n/goal 继续`, catalog, { preserveBodyMarkers: true });
    assert.equal(parsed.files.length, 1, serialized);
    assert.equal(parsed.files[0].name, name);
    assert.equal(parsed.files[0].inlineText, content);
    assert.equal(parsed.bodyText, '/goal 继续', '编辑回填必须保留 /goal');
    cases++;
  }
}
const manyFences = '```\n'.repeat(140_000);
assert.equal(rich.parseUserMessageContent(rich.formatUserInlineAttachment('fences.md', manyFences)).files[0].inlineText, manyFences);
const dispatch = load('src/components/agent-chat/agentDispatchDraft.ts');
for (const text of ['agent:codexify', 'notagent:codex', 'agent:codex.ts', 'agent:agy-other']) {
  assert.deepEqual(dispatch.extractInlineAgentTargets(text), [], text);
}
assert.deepEqual(dispatch.extractInlineAgentTargets('请交给 agent:agy/pro 处理'), ['antigravity']);

// 直接执行 Composer 的真实事件处理器（依赖注入仅替换 React/图标等展示层）。
const jsx = (type, props) => ({ type, props: props ?? {} });
const react = {
  useCallback: fn => fn, useMemo: fn => fn(), useEffect: () => {}, useLayoutEffect: () => {},
  useRef: value => ({ current: value }), useState: value => [typeof value === 'function' ? value() : value, () => {}],
};
const dummyModule = new Proxy({}, { get: (_target, key) => key });
const composerMocks = {
  react, 'react/jsx-runtime': { jsx, jsxs: jsx }, 'react-dom': { createPortal: value => value },
  'lucide-react': dummyModule,
  './TodoCard': dummyModule, './PendingItem': dummyModule, './ModelSwitcher': dummyModule,
  './AcpConfigDropdown': dummyModule, './SlashCompletions': dummyModule, './MentionCompletions': dummyModule,
  './AgentIcon': dummyModule, './AgentMentionLabel': dummyModule, './agentDispatchDraft': dispatch, './composerDraft': draft,
  './agentSelection': load('src/components/agent-chat/agentSelection.ts'), './AgentSelectionEditor': dummyModule,
  './UsagePanel': { compact: String, contextPercent: () => null, contextSummary: () => '' },
  '../../utils/settings': { getAppSettings: () => ({ agentComposerWidth: null, agentComposerHeight: null }), saveAppSettings: () => {} },
};
const { ChatComposer } = load('src/components/agent-chat/ChatComposer.tsx', composerMocks, true);
function find(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node)) return node;
  for (const child of [node.props?.children].flat(Infinity)) { const found = find(child, predicate); if (found) return found; }
  return null;
}
let forwarded = 0;
let changed = null;
let selection = null;
const input = { value: '1. 第一条', selectionStart: 6, selectionEnd: 6, setSelectionRange: (...args) => { selection = args; } };
const props = {
  sessionId: 'test', provider: 'codex', sessionReady: true, draft: input.value, slashCatalog: catalog,
  todos: [], pending: [], slashItems: [], mentionItems: [], draftImages: [], attachedFiles: [],
  inputRef: { current: input }, fileInputRef: { current: null },
  onDraftChange: (text, cursor) => { changed = { text, cursor }; },
  onKeyDown: event => { forwarded++; if (event.parentHandled) event.preventDefault(); },
  onCompositionStart: () => {}, onCompositionEnd: () => {},
};
for (const [text, label, agent] of [
  ['agent:claude 任务', 'Claude', 'claude'],
  ['@codex 审核', 'Codex', 'codex'],
  ['agent:agy/pro 实施', 'Antigravity · pro', 'antigravity'],
]) {
  const rendered = ChatComposer({ ...props, draft: text });
  const slot = find(rendered, node => node.props?.className?.includes('agent-draft-agent-slot'));
  assert(slot, 'Agent draft must render a reserved raw-text slot');
  assert.equal(find(slot, node => node.props?.className === 'agent-draft-agent-raw').props.children, text.split(' ')[0]);
  const badge = find(slot, node => node.props?.className?.includes('agent-draft-agent-badge'));
  assert(badge.props.className.includes(`agent-user-agent-tag agent-${agent}`));
  assert.deepEqual(badge.props.children.props, { agent, label });
  assert.equal(find(rendered, node => node.type === 'textarea').props.value, text, 'The sent/editor value must remain raw syntax');
}
const tree = ChatComposer(props);
const textarea = find(tree, node => node.type === 'textarea');
assert(textarea && textarea.props['aria-label'] === '消息输入');
assert(find(tree, node => node.props['aria-hidden'] === 'true' && node.props.className === 'agent-composer-highlight'));
const previousWindow = globalThis.window;
globalThis.window = { requestAnimationFrame: fn => { fn(); return 0; } };
function key(overrides = {}) {
  const event = { key: 'Enter', shiftKey: true, nativeEvent: {}, currentTarget: input, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...overrides };
  changed = null; selection = null;
  textarea.props.onKeyDown(event);
  return event;
}
try {
  let event = key();
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(changed, { text: '1. 第一条\n2. ', cursor: 10 });
  assert.deepEqual(selection, [10, 10]);
  for (const overrides of [{ shiftKey: false }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { nativeEvent: { isComposing: true } }, { nativeEvent: { keyCode: 229 } }, { parentHandled: true }, { key: 'Tab' }]) {
    key(overrides); assert.equal(changed, null); cases++;
  }
  textarea.props.onCompositionStart(); key(); assert.equal(changed, null);
  textarea.props.onCompositionEnd(); key(); assert(changed);
  assert.equal(forwarded, 11, '所有键盘事件仍须进入原有的发送/补全/插话处理器');

  // 退格删除关键词最后一个字符时整段删除（skill / goal / command / @agent / agent:xxx），排除文件与普通文本
  for (const [text, cursor, expected] of [
    ['/code-skeleton', 14, { text: '', cursor: 0 }],
    ['请用 /code-skeleton 看看', 17, { text: '请用  看看', cursor: 3 }],
    ['运行 skill:token-audit', 20, { text: '运行 ', cursor: 3 }],
    ['使用 $token-audit', 15, { text: '使用 ', cursor: 3 }],
    ['使用 code-skeleton skill', 22, { text: '使用 ', cursor: 3 }],
    ['/goal 完成重构', 5, { text: ' 完成重构', cursor: 0 }],
    ['/plan', 5, { text: '', cursor: 0 }],
    ['@claude 帮我看下', 7, { text: ' 帮我看下', cursor: 0 }],
    ['@codex:o3', 9, { text: '', cursor: 0 }],
    ['交给 agent:agy/pro 处理', 16, { text: '交给  处理', cursor: 3 }],
  ]) {
    assert.deepEqual(draft.deleteComposerKeywordAtCursor(text, cursor, cursor, catalog), expected, text);
    cases++;
  }
  for (const [text, cursor] of [
    ['@src/main.ts', 12],
    ['@src/main.ts:15', 15],
    ['@"src/中文 文件.ts"', 15],
    ['1. 第一条', 2],
    ['普通文字', 4],
    ['@claude', 5], // 非最后一个字母
    ['@claude ', 8], // 尾部空格
    ['/unknown-cmd', 12],
  ]) {
    assert.equal(draft.deleteComposerKeywordAtCursor(text, cursor, cursor, catalog), null, text);
    cases++;
  }
  // 真实 textarea Backspace 事件
  input.value = '请用 @claude';
  input.selectionStart = 10;
  input.selectionEnd = 10;
  event = key({ key: 'Backspace', shiftKey: false });
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(changed, { text: '请用 ', cursor: 3 });
  assert.deepEqual(selection, [3, 3]);
  // 文件引用不触发整段删除
  input.value = '看看 @src/main.ts';
  input.selectionStart = 15;
  input.selectionEnd = 15;
  event = key({ key: 'Backspace', shiftKey: false });
  assert.equal(event.defaultPrevented, false);
  assert.equal(changed, null);
  cases += 2;
} finally { globalThis.window = previousWindow; }
assert(read('src/components/agent-chat/NativeChatPage.tsx').includes('files.filter(f => f.inlineText == null)'), '空附件不能重复进入路径附件');
console.log(`PASS: ${cases} native composer content/numbering/marker/attachment/keyboard boundary cases (+ lossless randomized strings)`);

// 可选：为无后端、无模型调用的真实 Chromium 回归构建隔离夹具。
if (process.argv.includes('--browser-fixture')) {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const path = await import('node:path');
  const { rolldown } = await import('rolldown');
  const dir = process.argv[process.argv.indexOf('--browser-fixture') + 1];
  assert(dir, '--browser-fixture 必须指定临时目录');
  mkdirSync(dir, { recursive: true });
  const transpile = file => ts.transpileModule(read(file), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  writeFileSync(path.join(dir, 'rich.js'), transpile('src/components/agent-chat/userMessageRich.ts'));
  writeFileSync(path.join(dir, 'draft.js'), transpile('src/components/agent-chat/composerDraft.ts').replace("'./userMessageRich'", "'./rich.js'"));
  writeFileSync(path.join(dir, 'selection.js'), transpile('src/components/agent-chat/agentSelection.ts'));
  let stubId = 0;
  const overrides = {
    getAppSettings: '() => ({agentComposerWidth:null,agentComposerHeight:null})',
    contextPercent: '() => null', contextSummary: '() => ""', compact: 'String',
    AgentIcon: '({provider,className}) => createElement("span",{className:"agent-logo "+(className||""),"data-provider":provider})',
    AGENT_DISPLAY_NAMES: '{claude:"Claude",codex:"Codex",antigravity:"Antigravity"}',
  };
  const rewrite = source => source.replace(/import \{([\s\S]*?)\} from (["'])([^"']+)\2;/g, (statement, bindings, _quote, specifier) => {
    if (specifier === './agentSelection') return statement.replace(specifier, './selection.js');
    if (specifier === './AgentMentionLabel') return statement.replace(specifier, './agent-mention-label.js');
    if (specifier === './AgentSelectionEditor') return statement.replace(specifier, './agent-editor.js');
    if (specifier === './composerDraft') return statement.replace(specifier, './draft.js');
    if (['react', 'react/jsx-runtime', 'react-dom'].includes(specifier)) {
      return `import {${bindings}} from ${JSON.stringify(fileURLToPath(import.meta.resolve(specifier)))};`;
    }
    const file = `stub-${stubId++}.js`;
    const exported = bindings.split(',').map(binding => binding.trim().split(/\s+as\s+/)[0]).filter(Boolean);
    writeFileSync(path.join(dir, file), `import {createElement} from ${JSON.stringify(fileURLToPath(import.meta.resolve('react')))};\n` + exported.map(name => `export const ${name} = ${overrides[name] ?? '() => null'};`).join('\n'));
    return `import {${bindings}} from './${file}';`;
  });
  writeFileSync(path.join(dir, 'composer.js'), rewrite(transpile('src/components/agent-chat/ChatComposer.tsx')));
  writeFileSync(path.join(dir, 'agent-mention-label.js'), rewrite(transpile('src/components/agent-chat/AgentMentionLabel.tsx')));
  writeFileSync(path.join(dir, 'agent-editor.js'), rewrite(transpile('src/components/agent-chat/AgentSelectionEditor.tsx')));
  const reactPath = fileURLToPath(import.meta.resolve('react'));
  const clientPath = fileURLToPath(import.meta.resolve('react-dom/client'));
  writeFileSync(path.join(dir, 'entry.js'), `
    import React, {useState} from ${JSON.stringify(reactPath)};
    import {createRoot} from ${JSON.stringify(clientPath)};
    import {ChatComposer} from './composer.js';
    import {replaceAgentSelection,reconcileAgentSelections,selectionsForSend} from './selection.js';
    window.sent=[]; window.sentRequests=[]; window.composing=false;
    function App() {
      const [draft,setDraft]=useState('1. /goal 使用 /code-skeleton 和 @src/main.ts');
      const [agentSelections,setAgentSelections]=useState([]);
      const inputRef=React.useRef(null);
      const noop=()=>{};
      return React.createElement(ChatComposer, {
        sessionId:'fixture',provider:'codex',sessionReady:true,draft,slashCatalog:${JSON.stringify(catalog)},
        todos:[],pending:[],slashItems:[],mentionItems:[],draftImages:[],attachedFiles:[],atBottom:true,
        inputRef,fileInputRef:React.useRef(null),onDraftChange:next=>{setDraft(next);setAgentSelections(prev=>reconcileAgentSelections(next,prev))},
        agentSelections,agentCatalog:{providers:[{id:'codex:a',agent:'codex',name:'供应商 A',isDefault:true,models:[{id:'shared',label:'共享模型'}]},{id:'codex:b',agent:'codex',name:'供应商 B',models:[{id:'shared',label:'共享模型'},{id:'second',label:'第二模型'}],modelVariants:[{id:'shared',label:'共享模型',effort:'high'}]}]},
        onLoadAgentCatalog:noop,onAgentSelectionChange:(selection,mode,mention)=>{setDraft(replaceAgentSelection(draft,selection,mode,mention?.start));setAgentSelections(prev=>[...prev.filter(s=>!((mention?s.agent===mention.agent&&(s.model??'')===(mention.model??''):s.agent===selection.agent)||(s.agent===selection.agent&&(s.model??'')===(selection.model??'')))),selection]);window.lastSelection=selection},
        onCompositionStart:()=>{window.composing=true},onCompositionEnd:()=>{window.composing=false},
        onInputCursorChange:noop,onPaste:noop,onAddAttachments:noop,
        onKeyDown:e=>{if(e.key==='Enter'&&!e.shiftKey&&!window.composing&&!e.nativeEvent.isComposing&&e.nativeEvent.keyCode!==229){e.preventDefault();window.sent.push(e.currentTarget.value);window.sentRequests.push({text:e.currentTarget.value,agentSelections:selectionsForSend(e.currentTarget.value,agentSelections)})}},
      });
    }
    createRoot(document.getElementById('root')).render(React.createElement(App));
  `);
  const bundle = await rolldown({ input: path.join(dir, 'entry.js') });
  await bundle.write({ file: path.join(dir, 'bundle.js'), format: 'iife' });
  await bundle.close();
  const css = ['AgentChat-messages.css', 'AgentChat-composer.css', 'AgentChat-orca.css'].map(file => read(`src/components/agent-chat/${file}`)).join('\n');
  writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
    :root{--text-primary:#e6edf3;--text-muted:#999;--accent:#7daaff;--border:#444;--bg-primary:#171717;--bg-secondary:#202020;--native-chat-font-size:14px}
    *{box-sizing:border-box}body{margin:0;background:#111;color:#eee;font-family:Arial,sans-serif}#root{width:600px;max-width:100%;margin:10px auto}
    ${css}
    </style></head><body><div id="root" class="agent-chat-page native"></div><script src="bundle.js"></script></body></html>`);
}
