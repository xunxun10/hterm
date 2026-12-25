'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSshUrl, extractSshLinks } = require('../module/ssh_url');

test('ssh 链接：解析用户、主机、端口', function () {
  const r = parseSshUrl('ssh://root@192.168.3.78:2222');
  assert.equal(r.ok, true);
  assert.deepEqual(r.target, { username: 'root', host: '192.168.3.78', port: 2222 });
});

test('ssh 链接：省略用户名与端口时使用默认值', function () {
  const r = parseSshUrl('ssh://example.com');
  assert.equal(r.ok, true);
  assert.deepEqual(r.target, { username: '', host: 'example.com', port: 22 });
  const r2 = parseSshUrl('SSH://deploy@Example.COM/');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.target, { username: 'deploy', host: 'example.com', port: 22 });
});

test('ssh 链接：支持 IPv6 与 URL 编码用户名', function () {
  const r = parseSshUrl('ssh://root@[::1]:2200');
  assert.equal(r.ok, true);
  assert.deepEqual(r.target, { username: 'root', host: '::1', port: 2200 });
  const r2 = parseSshUrl('ssh://us%65r@host.local:22');
  assert.equal(r2.ok, true);
  assert.equal(r2.target.username, 'user');
});

test('ssh 链接：拒绝路径、查询参数与片段（避免携带命令）', function () {
  [
    'ssh://root@host/;id',
    'ssh://root@host/uptime',
    'ssh://root@host:22/echo%20hi',
    'ssh://root@host?command=id',
    'ssh://root@host:22/?command=id',
    'ssh://root@host#x',
    'ssh://root@host/..'
  ].forEach(function (url) {
    const r = parseSshUrl(url);
    assert.equal(r.ok, false, url + ' 应被拒绝');
    assert.match(r.error, /路径|查询|命令/);
  });
});

test('ssh 链接：忽略密码并继续预填用户名、主机与端口', function () {
  const r = parseSshUrl('ssh://root:secret@host:2222');
  assert.equal(r.ok, true);
  assert.deepEqual(r.target, { username: 'root', host: 'host', port: 2222 });
  assert.equal(r.ignoredPassword, true);
  assert.equal(JSON.stringify(r).indexOf('secret'), -1);
  const r2 = parseSshUrl('ssh://:secret@host');
  assert.equal(r2.ok, true);
  assert.deepEqual(r2.target, { username: '', host: 'host', port: 22 });
  assert.equal(r2.ignoredPassword, true);
  const r3 = parseSshUrl('ssh://root@host');
  assert.equal(r3.ignoredPassword, false);
  // 带密码的链接仍然拒绝路径/查询/命令
  const r4 = parseSshUrl('ssh://root:secret@host/;id');
  assert.equal(r4.ok, false);
});

test('ssh 链接：拒绝危险字符、非法主机/用户名/端口与其它协议', function () {
  [
    '',
    'http://host',
    'ssh:/host',
    'ssh://',
    'ssh://root@host:0',
    'ssh://root@host:70000',
    'ssh://root@host:abc',
    'ssh://-oProxyCommand=id@host',
    'ssh://root@-oProxyCommand=id',
    'ssh://root@host;id',
    'ssh://root@host/ ;id',
    'ssh://root@ho st',
    'ssh://root@host\nssh://root@host2',
    'ssh://root@host:22 extra',
    'ssh://root@host:22%20'
  ].forEach(function (url) {
    const r = parseSshUrl(url);
    assert.equal(r.ok, false, JSON.stringify(url) + ' 应被拒绝');
  });
  assert.equal(parseSshUrl('ssh://root@' + 'a'.repeat(260) + '.com').ok, false);
  assert.equal(parseSshUrl('ssh://' + 'a'.repeat(2050) + '@host').ok, false);
});

test('ssh 链接：从命令行参数提取并忽略非 ssh:// 参数', function () {
  const items = extractSshLinks([
    'C:\\HTerm\\HTerm.exe',
    '--flag',
    'ssh://root@192.168.3.78:2222',
    'https://example.com',
    'ssh://root@host/;id'
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].ok, true);
  assert.deepEqual(items[0].target, { username: 'root', host: '192.168.3.78', port: 2222 });
  assert.equal(items[1].ok, false);
});
