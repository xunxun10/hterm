'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const sshState = require('../module/ssh_state');
const { parseSshArgv } = require('../module/ssh_argv');

function proc(overrides, baseTime, hz, uptime) {
  var ageSec = overrides.ageSec || 0;
  var startTicks = Math.max(0, Math.round((uptime - ageSec) * (hz || 100)));
  return Object.assign({
    pid: 0, ppid: 0, pgrp: 0, tpgid: 0, stat: 'S', startTicks: startTicks,
    comm: '', tty: '', argv: []
  }, overrides, { startTicks: overrides.startTicks !== undefined ? overrides.startTicks : startTicks });
}

function parseSnapshot(snapshot, receivedAt) {
  return sshState.parseProbeOutput(sshState.encodeProcSnapshot(snapshot), receivedAt || 1700000000000);
}

test('远程进程探测：解析 /proc 输出并自动识别前台 ssh（含脚本/别名展开后的 argv）', function () {
  var now = 1700000000000;
  var uptime = 10000;
  var hz = 100;
  var snapshot = {
    selfPid: 500, user: 'tester', uptime: uptime, hz: hz,
    processes: [
      proc({ pid: 100, ppid: 1, comm: 'sshd', argv: ['sshd: tester@pts/0'], tty: '' }, now, hz, uptime),
      proc({ pid: 200, ppid: 100, pgrp: 200, tpgid: 300, comm: 'bash', argv: ['-bash'], tty: 'pts/0', ageSec: 120, cwd: '/home/tester/project' }, now, hz, uptime),
      proc({ pid: 210, ppid: 200, pgrp: 300, tpgid: 300, comm: 'bash', argv: ['bash', '/home/tester/connect-prod.sh'], tty: 'pts/0', ageSec: 20 }, now, hz, uptime),
      proc({ pid: 300, ppid: 210, pgrp: 300, tpgid: 300, stat: 'S+', comm: 'ssh', argv: ['ssh', '-p', '2222', '-o', 'User=tester', 'prod-alias'], tty: 'pts/0', ageSec: 2 }, now, hz, uptime),
      proc({ pid: 301, ppid: 200, pgrp: 301, tpgid: 300, comm: 'ssh', argv: ['ssh', 'background-host'], tty: 'pts/0', ageSec: 3 }, now, hz, uptime),
      proc({ pid: 302, ppid: 200, pgrp: 302, tpgid: 300, comm: 'ssh', argv: ['ssh', 'example.com', 'uptime'], tty: 'pts/0', ageSec: 1 }, now, hz, uptime),
      proc({ pid: 500, ppid: 100, pgrp: 500, tpgid: 500, comm: 'sh', argv: ['sh', '-c', 'probe'], tty: '', ageSec: 0 }, now, hz, uptime)
    ]
  };
  var parsed = parseSnapshot(snapshot, now);
  assert.equal(parsed.mode, 'proc');
  assert.equal(parsed.selfPid, 500);
  assert.equal(parsed.user, 'tester');
  assert.equal(parsed.hz, 100);
  var shell = sshState.findBaseShell(parsed, 0);
  assert.ok(shell);
  assert.equal(shell.pid, 200);
  assert.equal(shell.cwd, '/home/tester/project');
  var found = sshState.findChildSsh(parsed, shell.pid);
  assert.ok(found);
  assert.equal(found.pid, 300);
  assert.equal(found.invocation.host, 'prod-alias');
  assert.equal(found.invocation.port, 2222);
  assert.deepEqual(found.invocation.configArgs, ['-p', '2222', '-o', 'User=tester', 'prod-alias']);
  // 缓存 shell PID 仍可命中
  assert.equal(sshState.findBaseShell(parsed, 200).pid, 200);
});

test('远程进程探测：ssh 退出后自动识别为无嵌套目标', function () {
  var now = 1700000000000;
  var snapshot = {
    selfPid: 500, user: 'tester', uptime: 10000, hz: 100,
    processes: [
      proc({ pid: 100, ppid: 1, comm: 'sshd', argv: ['sshd'], tty: '' }, now, 100, 10000),
      proc({ pid: 200, ppid: 100, pgrp: 200, tpgid: 200, comm: 'bash', argv: ['-bash'], tty: 'pts/0', ageSec: 120 }, now, 100, 10000),
      proc({ pid: 500, ppid: 100, comm: 'sh', argv: ['sh', '-c', 'probe'], tty: '', ageSec: 0 }, now, 100, 10000)
    ]
  };
  var parsed = parseSnapshot(snapshot, now);
  var shell = sshState.findBaseShell(parsed, 200);
  assert.equal(shell.pid, 200);
  assert.equal(sshState.findChildSsh(parsed, shell.pid), null);
});

test('远程进程探测：在嵌套控制连接上通过启动时间提示定位交互式 Shell 并发现下一跳', function () {
  var now = 1700000500000;
  var uptime = 20000;
  var hz = 100;
  // 交互式 Shell 在 40 秒前启动；另有一个 5 秒前启动的其他会话
  var snapshot = {
    selfPid: 900, user: 'tester', uptime: uptime, hz: hz,
    processes: [
      proc({ pid: 800, ppid: 1, comm: 'sshd', argv: ['sshd: control'], tty: '' }, now, hz, uptime),
      proc({ pid: 700, ppid: 1, comm: 'sshd', argv: ['sshd: tester@pts/1'], tty: '' }, now, hz, uptime),
      proc({ pid: 710, ppid: 1, comm: 'sshd', argv: ['sshd: other@pts/2'], tty: '' }, now, hz, uptime),
      proc({ pid: 720, ppid: 700, pgrp: 720, tpgid: 730, comm: 'bash', argv: ['-bash'], tty: 'pts/1', ageSec: 40 }, now, hz, uptime),
      proc({ pid: 730, ppid: 720, pgrp: 730, tpgid: 730, stat: 'S+', comm: 'ssh', argv: ['ssh', 'host-c'], tty: 'pts/1', ageSec: 10 }, now, hz, uptime),
      proc({ pid: 760, ppid: 710, pgrp: 760, tpgid: 760, comm: 'zsh', argv: ['-zsh'], tty: 'pts/2', ageSec: 5 }, now, hz, uptime),
      proc({ pid: 900, ppid: 800, comm: 'sh', argv: ['sh', '-c', 'probe'], tty: '', ageSec: 0 }, now, hz, uptime)
    ]
  };
  var parsed = parseSnapshot(snapshot, now);
  var hintMs = now - 39 * 1000;
  var shell = sshState.findNestedShell(parsed, { startHintMs: hintMs });
  assert.ok(shell);
  assert.equal(shell.pid, 720);
  var found = sshState.findChildSsh(parsed, shell.pid);
  assert.ok(found);
  assert.equal(found.pid, 730);
  assert.equal(found.invocation.host, 'host-c');
  // 缓存命中同样可用
  assert.equal(sshState.findNestedShell(parsed, { startHintMs: hintMs, cachedPid: 720 }).pid, 720);
});

test('远程进程探测：无 /proc 时回退到 ps 输出', function () {
  var now = 1700000000000;
  var text = [
    'HTSTART 900 tester ',
    'HTMODE ps1',
    '100 1 ? S 500 sshd',
    '200 100 pts/0 Ss 300 -bash',
    '900 100 ? S 0 sh -c probe',
    '300 200 pts/0 S+ 10 ssh prod-alias',
    'HTEND'
  ].join('\n');
  var parsed = sshState.parseProbeOutput(Buffer.from(text, 'latin1'), now);
  assert.equal(parsed.mode, 'ps1');
  var shell = sshState.findBaseShell(parsed, 0);
  assert.equal(shell.pid, 200);
  var found = sshState.findChildSsh(parsed, shell.pid);
  assert.ok(found);
  assert.equal(found.invocation.host, 'prod-alias');
  assert.ok(found.startMs <= now);
});

test('远程进程探测：读取 Shell 工作目录并忽略已删除或非法路径', function () {
  var now = 1700000000000;
  var snapshot = {
    selfPid: 500, user: 'tester', uptime: 10000, hz: 100,
    processes: [
      proc({ pid: 100, ppid: 1, comm: 'sshd', argv: ['sshd'], tty: '' }, now, 100, 10000),
      proc({ pid: 200, ppid: 100, comm: 'bash', argv: ['-bash'], tty: 'pts/0', ageSec: 120, cwd: '/opt/projects/deleted (deleted)' }, now, 100, 10000),
      proc({ pid: 201, ppid: 100, comm: 'bash', argv: ['-bash'], tty: 'pts/1', ageSec: 120, cwd: 'relative/path' }, now, 100, 10000),
      proc({ pid: 202, ppid: 100, comm: 'bash', argv: ['-bash'], tty: 'pts/2', ageSec: 120, cwd: '/home/tester/项目 目录' }, now, 100, 10000),
      proc({ pid: 500, ppid: 100, comm: 'sh', argv: ['sh', '-c', 'probe'], tty: '', ageSec: 0 }, now, 100, 10000)
    ]
  };
  var parsed = parseSnapshot(snapshot, now);
  var byPid = {};
  parsed.processes.forEach(function (p) { byPid[p.pid] = p; });
  assert.equal(byPid[200].cwd, '');
  assert.equal(byPid[201].cwd, '');
  assert.equal(byPid[202].cwd, '/home/tester/项目 目录');
  var cmd = sshState.buildProbeCommand();
  assert.ok(cmd.indexOf('readlink "$d/cwd"') >= 0);
  assert.ok(cmd.indexOf('"$tty" "$cwd"') >= 0);
});

test('ssh -G 输出解析：解析 HostName / User / Port，忽略 ProxyJump=none', function () {
  var parsed = sshState.parseSshGOutput([
    'host prod-alias',
    'hostname 10.20.30.40',
    'user deploy',
    'port 2200',
    'proxyjump none',
    'identityfile ~/.ssh/id_ed25519'
  ].join('\n'));
  assert.equal(parsed.hostname, '10.20.30.40');
  assert.equal(parsed.user, 'deploy');
  assert.equal(parsed.port, 2200);
  assert.equal(parsed.proxyJump, '');
  var withJump = sshState.parseSshGOutput('hostname b\nuser root\nport 22\nproxyjump jump1,jump2\n');
  assert.equal(withJump.proxyJump, 'jump1,jump2');
});

test('ssh argv 解析：支持配置别名、脚本调用，忽略远程命令与后台转发', function () {
  var inv = parseSshArgv(['/usr/bin/ssh', '-l', 'root', '-p', '2200', 'prod']);
  assert.ok(inv);
  assert.equal(inv.host, 'prod');
  assert.equal(inv.port, 2200);
  assert.equal(inv.username, 'root');
  assert.deepEqual(inv.configArgs, ['-l', 'root', '-p', '2200', 'prod']);

  assert.ok(parseSshArgv(['ssh', '-J', 'jump,bastion', 'target']));
  assert.ok(parseSshArgv(['dbclient', 'host']));
  assert.equal(parseSshArgv(['ssh', 'host', 'uptime']), null);
  assert.equal(parseSshArgv(['ssh', '-N', 'host']), null);
  assert.equal(parseSshArgv(['ssh', '-f', 'host']), null);
  assert.equal(parseSshArgv(['ssh', '-G', 'host']), null);
  assert.equal(parseSshArgv(['ssh-keyscan', 'host']), null);
  assert.equal(parseSshArgv(['bash', '-c', 'ssh host']), null);
});

test('探测命令只读取进程信息，使用 POSIX sh 包装且不包含单引号转义问题', function () {
  var cmd = sshState.buildProbeCommand();
  assert.ok(cmd.indexOf('sh -c ') === 0);
  assert.ok(cmd.indexOf('/proc/[0-9]*') >= 0);
  assert.ok(cmd.indexOf('ps -eo pid=,ppid=,tty=,stat=,etimes=,args=') >= 0);
  assert.ok(cmd.indexOf('cat "$d/cmdline"') >= 0);
  assert.ok(cmd.indexOf('kill') < 0 && cmd.indexOf('rm ') < 0);
  // 脚本内部应没有未转义的单引号
  var inner = cmd.slice(6);
  assert.equal(inner.charAt(0), "'");
  assert.equal(inner.charAt(inner.length - 1), "'");
  assert.equal(inner.slice(1, -1).indexOf("'"), -1);
});
