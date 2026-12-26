'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSshArgv } = require('../module/ssh_argv');

test('ssh argv 解析：进程参数来自脚本/别名展开，不依赖终端输入', function () {
  var direct = parseSshArgv(['/usr/bin/ssh', 'root@10.0.0.5']);
  assert.deepEqual(direct, {
    host: '10.0.0.5', port: 22, username: 'root', proxyJump: '',
    configArgs: ['root@10.0.0.5']
  });
  var scripted = parseSshArgv(['ssh', '-vp', '2200', '-o', 'StrictHostKeyChecking=no', '-oUserKnownHostsFile=/tmp/kh', 'tester@host.internal']);
  assert.equal(scripted.host, 'host.internal');
  assert.equal(scripted.port, 2200);
  assert.equal(scripted.username, 'tester');
  assert.deepEqual(scripted.configArgs, ['-vp', '2200', '-o', 'StrictHostKeyChecking=no', '-oUserKnownHostsFile=/tmp/kh', 'tester@host.internal']);

  var alias = parseSshArgv(['ssh', '-p2222', '-l', 'admin', 'prod']);
  assert.equal(alias.host, 'prod');
  assert.equal(alias.port, 2222);
  assert.equal(alias.username, 'admin');
  assert.deepEqual(alias.configArgs, ['-p2222', '-l', 'admin', 'prod']);

  var uri = parseSshArgv(['/usr/bin/ssh.exe', 'ssh://root@host:2222/']);
  assert.equal(uri.host, 'host');
  assert.equal(uri.port, 2222);
  assert.equal(uri.username, 'root');

  var ipv6 = parseSshArgv(['ssh', 'root@[2001:db8::1]']);
  assert.equal(ipv6.host, '2001:db8::1');
  assert.equal(ipv6.username, 'root');

  var jump = parseSshArgv(['ssh', '-J', 'jump,bastion', 'target']);
  assert.equal(jump.host, 'target');
  assert.equal(jump.proxyJump, 'jump,bastion');

  var dashdash = parseSshArgv(['ssh', '--', 'user@host']);
  assert.equal(dashdash.host, 'host');
  assert.equal(dashdash.username, 'user');

  var dbclient = parseSshArgv(['/usr/bin/dbclient', 'host']);
  assert.equal(dbclient.host, 'host');

  // 选项放在目标主机之后（GNU/Linux OpenSSH 支持），同主机不同端口也能识别
  var trailingPort = parseSshArgv(['ssh', 'root@10.0.0.5', '-p', '2223']);
  assert.equal(trailingPort.host, '10.0.0.5');
  assert.equal(trailingPort.port, 2223);
  assert.equal(trailingPort.username, 'root');
  assert.deepEqual(trailingPort.configArgs, ['-p', '2223', 'root@10.0.0.5']);

  var trailingMixed = parseSshArgv(['ssh', 'host', '-l', 'admin', '-p2224', '-v']);
  assert.equal(trailingMixed.host, 'host');
  assert.equal(trailingMixed.port, 2224);
  assert.equal(trailingMixed.username, 'admin');
  assert.deepEqual(trailingMixed.configArgs, ['-l', 'admin', '-p2224', '-v', 'host']);
});

test('ssh argv 解析：忽略非交互式/远程命令/后台转发进程', function () {
  [
    ['ssh'],
    ['ssh', '-p'],
    ['ssh', '-p', 'abc', 'host'],
    ['ssh', '-p', '0', 'host'],
    ['ssh', '-p', '70000', 'host'],
    ['ssh', '-N', 'host'],
    ['ssh', '-f', 'host'],
    ['ssh', '-G', 'host'],
    ['ssh', '-O', 'check', 'host'],
    ['ssh', '-V'],
    ['ssh', '-W', 'host:22', 'host'],
    ['ssh', 'host', 'uptime'],
    ['ssh', 'host', '-p', '2222', 'uptime'],
    ['ssh', 'host', '-p'],
    ['ssh', '@host'],
    ['ssh', 'user@'],
    ['ssh', 'user@@host'],
    ['bash', '-c', 'ssh host'],
    ['ssh-keyscan', 'host'],
    ['ssh-agent', 'host'],
    []
  ].forEach(function (argv) {
    assert.equal(parseSshArgv(argv), null, '应忽略: ' + argv.join(' '));
  });
});
