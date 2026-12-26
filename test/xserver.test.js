'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const {
  XServerManager,
  buildXauthorityCookie,
  encodeXauthorityEntry,
  resolveXServerExecutable,
  X11_AUTH_NAME
} = require('../module/xserver');
const { parseXauthority } = require('../module/x11_relay');

function makeFakeSpawn(spawned) {
  return function fakeSpawn(executable, args, options) {
    var child = new EventEmitter();
    child.exitCode = null;
    child.pid = 10000 + spawned.length;
    var display = parseInt(args[0].slice(1), 10);
    var port = 6000 + display;
    var server = net.createServer(function (sock) {
      sock.on('error', function () {});
    });
    server.on('error', function (err) {
      child.exitCode = 1;
      child.emit('error', err);
    });
    server.listen(port, '127.0.0.1');
    child.kill = function () {
      if (child.exitCode !== null) return false;
      child.exitCode = 0;
      try { server.close(); } catch (e) {}
      try { child.emit('exit', 0, null); } catch (e) {}
      return true;
    };
    spawned.push({ executable: executable, args: args, options: options, child: child });
    return child;
  };
}

test('xserver: 生成合法 Xauthority 记录并使用随机 MIT-MAGIC-COOKIE-1', function () {
  var cookie = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  var raw = buildXauthorityCookie(215, cookie);
  var entries = parseXauthority(raw);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].family, 65535);
  assert.equal(entries[0].address.length, 0);
  assert.equal(entries[0].number.toString('latin1'), '215');
  assert.equal(entries[0].name.toString('latin1'), X11_AUTH_NAME);
  assert.equal(entries[0].data.equals(cookie), true);

  var generic = encodeXauthorityEntry(256, Buffer.from('host'), '7', 'MIT-MAGIC-COOKIE-1', Buffer.from('c'));
  var parsed = parseXauthority(generic)[0];
  assert.equal(parsed.family, 256);
  assert.equal(parsed.address.toString('latin1'), 'host');
  assert.equal(parsed.number.toString('latin1'), '7');
});

test('xserver: 查找内置 VcXsrv 可执行文件', function () {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-xs-exe-'));
  try {
    var devRoot = path.join(dir, 'app');
    var devExe = path.join(devRoot, 'vendor', 'vcxsrv', 'vcxsrv.exe');
    fs.mkdirSync(path.dirname(devExe), { recursive: true });
    fs.writeFileSync(devExe, 'fake');
    assert.equal(resolveXServerExecutable({ executable: devExe }), devExe);
    assert.equal(resolveXServerExecutable({ executable: '' }), '');
    assert.equal(resolveXServerExecutable({ resourcesPath: path.join(dir, 'missing'), appRoot: devRoot }), devExe);

    var resources = path.join(dir, 'resources');
    var packagedExe = path.join(resources, 'xserver', 'vcxsrv.exe');
    fs.mkdirSync(path.dirname(packagedExe), { recursive: true });
    fs.writeFileSync(packagedExe, 'fake');
    assert.equal(resolveXServerExecutable({ resourcesPath: resources, appRoot: devRoot }), packagedExe);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('xserver: 每个 SSH 会话独立启动、复用和回收隔离 X 服务器', async function () {
  var tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-xs-mgr-'));
  var spawned = [];
  var manager = new XServerManager({
    platform: 'win32',
    executable: __filename,
    tempRoot: tempRoot,
    spawn: makeFakeSpawn(spawned),
    timeoutMs: 2500
  });
  try {
    assert.equal(manager.supportsManaged(), true);
    assert.equal(manager.isAvailable(), true);

    var info1 = await manager.ensure('session-1');
    assert.match(info1.display, /^127\.0\.0\.1:\d+$/);
    assert.equal(info1.displayNumber >= 100 && info1.displayNumber <= 999, true);
    assert.equal(info1.port, 6000 + info1.displayNumber);
    assert.equal(info1.managed, true);
    assert.equal(info1.auth.name, 'MIT-MAGIC-COOKIE-1');
    assert.equal(info1.auth.data.length, 16);
    assert.equal(fs.existsSync(info1.authFile), true);
    var onDisk = parseXauthority(fs.readFileSync(info1.authFile));
    assert.equal(onDisk.length, 1);
    assert.equal(onDisk[0].data.equals(info1.auth.data), true);
    assert.equal(onDisk[0].number.toString('latin1'), String(info1.displayNumber));

    var args = spawned[0].args;
    assert.equal(args[0], ':' + info1.displayNumber);
    assert.equal(args[args.indexOf('-auth') + 1], info1.authFile);
    assert.ok(args.includes('-noclipboard'));
    assert.ok(args.includes('-noprimary'));
    assert.ok(args.includes('-notrayicon'));
    assert.ok(args.includes('-silent-dup-error'));
    assert.equal(args.includes('-ac'), false, '不得关闭 X 访问控制');

    // 同一会话复用同一个实例与 cookie
    var info1Again = await manager.ensure('session-1');
    assert.equal(info1Again.display, info1.display);
    assert.equal(info1Again.auth.data.equals(info1.auth.data), true);
    assert.equal(spawned.length, 1);

    // 不同会话使用独立 display 与独立 cookie
    var info2 = await manager.ensure('session-2');
    assert.notEqual(info2.display, info1.display);
    assert.equal(info2.auth.data.equals(info1.auth.data), false);
    assert.equal(spawned.length, 2);

    manager.release('session-1');
    assert.equal(fs.existsSync(info1.authFile), false);
    assert.equal(spawned[0].child.exitCode, 0);
    assert.equal(manager.servers.has('session-1'), false);
    assert.equal(fs.existsSync(info2.authFile), true);

    manager.stopAll();
    assert.equal(fs.existsSync(info2.authFile), false);
    assert.equal(spawned[1].child.exitCode, 0);
    assert.equal(manager.status().running, 0);
  } finally {
    manager.stopAll();
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) {}
  }
});

test('xserver: 平台不支持或缺少内置程序时给出明确错误', async function () {
  var linuxManager = new XServerManager({ platform: 'linux', executable: __filename });
  assert.equal(linuxManager.supportsManaged(), false);
  assert.equal(linuxManager.isAvailable(), false);
  await assert.rejects(linuxManager.ensure('s1'), /当前平台不支持内置隔离 X 服务器/);

  var missingManager = new XServerManager({ platform: 'win32', executable: '', tempRoot: os.tmpdir() });
  assert.equal(missingManager.isAvailable(), false);
  await assert.rejects(missingManager.ensure('s2'), /未找到内置隔离 X 服务器/);
});

test('xserver: 启动失败时清理临时目录并回收 display', async function () {
  var tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-xs-fail-'));
  var spawnCount = 0;
  var manager = new XServerManager({
    platform: 'win32',
    executable: __filename,
    tempRoot: tempRoot,
    timeoutMs: 500,
    spawn: function () {
      spawnCount++;
      var child = new EventEmitter();
      child.exitCode = null;
      child.kill = function () {
        if (child.exitCode === null) {
          child.exitCode = 1;
          child.emit('exit', 1, null);
        }
        return true;
      };
      setTimeout(function () {
        if (child.exitCode === null) {
          child.exitCode = 1;
          child.emit('exit', 1, null);
        }
      }, 30);
      return child;
    }
  });
  try {
    await assert.rejects(manager.ensure('s-fail'), /启动内置 X 服务器/);
    assert.equal(manager.servers.size, 0);
    assert.equal(manager.claimedDisplays.size, 0);
    assert.deepEqual(fs.readdirSync(tempRoot), []);
    assert.ok(spawnCount >= 1);
  } finally {
    manager.stopAll();
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) {}
  }
});

function waitUntil(check, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var started = Date.now();
    (function tick() {
      var ok = false;
      try { ok = !!check(); } catch (e) {}
      if (ok) { resolve(); return; }
      if (Date.now() - started > (timeoutMs || 2000)) { reject(new Error('等待条件超时')); return; }
      setTimeout(tick, 10);
    })();
  });
}

function makeDelayedFakeSpawn(spawned, delayMs) {
  return function delayedSpawn(executable, args, options) {
    var child = new EventEmitter();
    child.exitCode = null;
    child.pid = 20000 + spawned.length;
    var display = parseInt(args[0].slice(1), 10);
    var port = 6000 + display;
    var server = null;
    var killed = false;
    var timer = setTimeout(function () {
      if (killed) return;
      server = net.createServer(function (sock) { sock.on('error', function () {}); });
      server.on('error', function (err) {
        if (child.exitCode === null) {
          child.exitCode = 1;
          child.emit('error', err);
        }
      });
      server.listen(port, '127.0.0.1');
    }, delayMs);
    child.kill = function () {
      if (child.exitCode !== null) return false;
      killed = true;
      clearTimeout(timer);
      child.exitCode = 0;
      if (server) { try { server.close(); } catch (e) {} }
      try { child.emit('exit', 0, null); } catch (e) {}
      return true;
    };
    spawned.push({ executable: executable, args: args, options: options, child: child });
    return child;
  };
}

test('xserver: 并发 ensure 同一会话只启动一个实例，不同会话编号不冲突', async function () {
  var tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-xs-concurrent-'));
  var spawned = [];
  var manager = new XServerManager({
    platform: 'win32',
    executable: process.execPath,
    tempRoot: tempRoot,
    spawn: makeFakeSpawn(spawned),
    timeoutMs: 2500
  });
  try {
    var infos = await Promise.all([
      manager.ensure('same-session'),
      manager.ensure('same-session'),
      manager.ensure('same-session')
    ]);
    assert.equal(spawned.length, 1, '同一会话并发 ensure 只应启动一个 X 服务器');
    assert.equal(infos[0].display, infos[1].display);
    assert.equal(infos[1].display, infos[2].display);
    assert.equal(infos[0].auth.data.equals(infos[1].auth.data), true);
    assert.equal(manager.servers.size, 1);
    assert.equal(manager.pendingStarts.size, 0);

    var pair = await Promise.all([manager.ensure('session-a'), manager.ensure('session-b')]);
    assert.notEqual(pair[0].display, pair[1].display, '不同会话的显示编号与 cookie 应独立');
    assert.equal(pair[0].auth.data.equals(pair[1].auth.data), false);
    assert.equal(spawned.length, 3);

    manager.release('same-session');
    assert.equal(spawned[0].child.exitCode, 0);
    assert.equal(manager.servers.has('same-session'), false);
    assert.equal(manager.claimedDisplays.has(infos[0].displayNumber), false);
  } finally {
    manager.stopAll();
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) {}
  }
});

test('xserver: 启动过程中 release/stopAll 会取消并清理子进程与临时目录', async function () {
  var tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-xs-cancel-'));
  var spawned = [];
  var manager = new XServerManager({
    platform: 'win32',
    executable: process.execPath,
    tempRoot: tempRoot,
    spawn: makeDelayedFakeSpawn(spawned, 180),
    timeoutMs: 2500
  });
  try {
    var p = manager.ensure('sess-cancel');
    await waitUntil(function () { return spawned.length === 1; });
    assert.equal(manager.pendingStarts.size, 1);
    manager.release('sess-cancel');
    await assert.rejects(p, /启动已取消/);
    assert.equal(spawned[0].child.exitCode, 0);
    assert.equal(manager.pendingStarts.size, 0);
    assert.equal(manager.servers.size, 0);
    assert.equal(manager.claimedDisplays.size, 0);
    assert.deepEqual(fs.readdirSync(tempRoot), []);

    // 取消后同一会话可以重新启动
    var info = await manager.ensure('sess-cancel');
    assert.equal(fs.existsSync(info.authFile), true);
    assert.equal(manager.servers.size, 1);

    var p2 = manager.ensure('sess-stop');
    await waitUntil(function () { return spawned.length === 3; });
    manager.stopAll();
    await assert.rejects(p2, /启动已取消/);
    assert.equal(spawned[2].child.exitCode, 0);
    assert.equal(manager.pendingStarts.size, 0);
    assert.equal(manager.servers.size, 0);
    assert.equal(manager.claimedDisplays.size, 0);
    assert.deepEqual(fs.readdirSync(tempRoot), []);
  } finally {
    manager.stopAll();
    try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) {}
  }
});
