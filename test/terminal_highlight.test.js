'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TerminalHighlighter } = require('../src/renderer/terminal_highlight');

function make(theme) {
  var app = { theme: theme || 'dark' };
  var term = { cols: 100 };
  return new TerminalHighlighter(app, term);
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function renderFirstLine(out) {
  var text = stripAnsi(out);
  var lines = [];
  var line = '';
  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    if (ch === '\b') line = line.slice(0, -1);
    else if (ch === '\r') continue;
    else if (ch === '\n') { lines.push(line); line = ''; }
    else line += ch;
  }
  lines.push(line);
  return lines[0];
}

test('终端语法高亮：提示符与命令名着色且回写后文本不变', function () {
  var h = make('dark');
  var src = 'root@NanoPi:~# ll\r\n';
  var out = h.write(src);
  assert.match(out, /\x1b\[1;38;2;152;195;121mroot@NanoPi/);
  assert.match(out, /\x1b\[1;38;2;86;182;194mll/);
  assert.equal(renderFirstLine(out), 'root@NanoPi:~# ll');
  assert.ok(out.indexOf('\b') >= 0);
});

test('终端语法高亮：ll 目录列表目录名与数字、日期着色', function () {
  var h = make('dark');
  var src = 'drwxr-xr-x 2 root root 4096 Dec 25 12:00 docs\r\n';
  var out = h.write(src);
  assert.match(out, /\x1b\[1;38;2;97;175;239mdocs/);
  assert.match(out, /\x1b\[38;2;229;192;123m4096/);
  assert.match(out, /\x1b\[38;2;86;182;194mDec/);
  assert.equal(renderFirstLine(out), 'drwxr-xr-x 2 root root 4096 Dec 25 12:00 docs');
});

test('终端语法高亮：淡色主题使用浅色可读色板', function () {
  var h = make('light');
  var out = h.write('root@NanoPi:~# echo hi\r\n');
  assert.match(out, /\x1b\[1;38;2;21;128;61mroot@NanoPi/);
  assert.match(out, /\x1b\[1;38;2;14;116;144mecho/);
});

test('终端语法高亮：远端 ANSI 颜色原样透传', function () {
  var h = make('dark');
  var src = '\x1b[01;34mbin\x1b[0m \x1b[31merror\x1b[0m\r\n';
  var out = h.write(src);
  assert.equal(out, src);
});

test('终端语法高亮：vim 等备用屏幕原样透传', function () {
  var h = make('dark');
  var src = '\x1b[?1049h\x1b[31mfoo\x1b[0m\x1b[?1049l';
  var out = h.write(src);
  assert.equal(out, src);
  // 退出备用屏幕后恢复普通高亮
  var after = h.write('root@NanoPi:~# ll\r\n');
  assert.match(after, /\x1b\[1;38;2;86;182;194mll/);
});

test('终端语法高亮：分块写入（实时回显）与跨块转义序列正常', function () {
  var h = make('dark');
  var out = h.write('root@NanoPi:~# ');
  out += h.write('l');
  out += h.write('l');
  out += h.write('\r\n');
  assert.match(out, /\x1b\[1;38;2;86;182;194mll/);
  assert.equal(renderFirstLine(out), 'root@NanoPi:~# ll');
  var h2 = make('dark');
  var remote = '\x1b[31mred\x1b[0m\r\n';
  var parts = [remote.slice(0, 3), remote.slice(3, 9), remote.slice(9)];
  var got = parts.map(function (p) { return h2.write(p); }).join('');
  assert.equal(got, remote);
});

test('终端语法高亮：退格编辑后不再回写当前行', function () {
  var h = make('dark');
  var src = 'root@NanoPi:~# l\bll\r\n';
  var out = h.write(src);
  assert.ok(out.indexOf('\x1b[1;38;2;86;182;194m') < 0, 'should not color command after backspace edit');
  assert.ok(stripAnsi(out).endsWith('l\bll\r\n'));
});
