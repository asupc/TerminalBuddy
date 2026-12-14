import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const { Terminal } = require('@xterm/xterm');
const source = readFileSync(new URL('../src/components/terminal/tuiMessageJump.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
});
const helpers = {};
new Function('exports', outputText)(helpers);
const { findTurnRow, jumpInNormalBuffer, inferAltScrollDirection } = helpers;
const turns = (...texts) => texts.map((userText, i) => ({ index: i + 1, userText }));

assert.equal(findTurnRow(['• 好的', '好的', '❯ 好的，继续', '❯ 好的'], turns('好的'), 1), 3);
assert.equal(findTurnRow(['助手引用：请帮我排查终端定位问题'], turns('请帮我排查终端定位问题'), 1), -1);
assert.equal(findTurnRow(['❯ 请帮我排查终端定位问题，先看日志'], turns('请帮我排查终端定位问题'), 1), -1);
assert.equal(findTurnRow(['❯ 请帮我排查', '  终端定位问题'], turns('请帮我排查终端定位问题'), 1), 0);
assert.equal(findTurnRow(['› Check the scroll', '  back behavior'], turns('Check the scrollback behavior'), 1), 0);
assert.equal(findTurnRow(['› Show both lines', '  of this message'], turns('Show both lines\nof this message'), 1), 0);
assert.equal(findTurnRow(['❯ 继续', '  检查日志'], turns('继续', '继续检查日志'), 1), -1);

const repeated = turns('先检查日志', '继续', '再检查配置', '继续');
assert.equal(findTurnRow(['❯ 继续'], repeated, 2), -1);
assert.equal(findTurnRow(['❯ 再检查配置', '❯ 继续'], repeated, 2), -1);
assert.equal(findTurnRow(['❯ 再检查配置', '❯ 继续'], repeated, 4), 1);
assert.equal(findTurnRow(['❯ 先检查日志', '❯ 继续', '❯ 再检查配置', '❯ 继续'], repeated, 2), 1);
assert.equal(inferAltScrollDirection(['助手说：先检查日志', '❯ 再检查配置'], repeated, 2), 'up');
assert.equal(inferAltScrollDirection(['❯ 先检查日志'], repeated, 2), 'down');
assert.equal(inferAltScrollDirection(['❯ 先检查日志', '❯ 再检查配置'], repeated, 2), null);

const terminal = new Terminal({ cols: 16, rows: 6, allowProposedApi: true });
try {
  const write = (text) => new Promise((resolve) => terminal.write(text, resolve));
  const message = 'Check terminal history position';
  await write('header 1\r\nheader 2\r\nheader 3\r\n❯ ' + message + '\r\n' + 'reply\r\n'.repeat(12));
  assert.equal(jumpInNormalBuffer(terminal, turns(message), 1), true);
  assert.equal(terminal.buffer.normal.viewportY, 1, 'scroll to two rows before the wrapped prompt');
} finally {
  terminal.dispose();
}

console.log('PASS: TUI prompt matching, wrapped messages, duplicate turns, direction and xterm scrollback.');
