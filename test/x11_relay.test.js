'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { EventEmitter } = require('events');
const { PassThrough, Duplex } = require('stream');
const relay = require('../module/x11_relay');

function makeChannel() {
  var clientToServer = new PassThrough();
  var serverToClient = new PassThrough();
  var remote = new Duplex({
    read: function () {},
    write: function (chunk, enc, cb) { serverToClient.write(chunk, enc, cb); },
    final: function (cb) { serverToClient.end(); cb(); },
    destroy: function (err, cb) {
      try { clientToServer.destroy(); } catch (e) {}
      try { serverToClient.destroy(); } catch (e) {}
      cb(err);
    }
  });
  clientToServer.on('data', function (chunk) { remote.push(chunk); });
  clientToServer.on('end', function () { remote.push(null); });
  remote._clientInput = clientToServer;
  remote._serverOutput = serverToClient;
  return remote;
}

function pad4(n) { return (n + 3) & ~3; }

function buildSetup(opts) {
  opts = opts || {};
  var little = opts.order !== 'B';
  var name = Buffer.from(opts.name || 'MIT-MAGIC-COOKIE-1', 'latin1');
  var data = Buffer.isBuffer(opts.data) ? opts.data : Buffer.from(opts.data || '');
  var extra = Buffer.isBuffer(opts.extra) ? opts.extra : Buffer.alloc(0);
  var out = Buffer.alloc(12 + pad4(name.length) + pad4(data.length) + extra.length);
  out[0] = little ? 0x6c : 0x42;
  if (little) {
    out.writeUInt16LE(11, 2);
    out.writeUInt16LE(opts.minor === undefined ? 0 : opts.minor, 4);
    out.writeUInt16LE(name.length, 6);
    out.writeUInt16LE(data.length, 8);
  } else {
    out.writeUInt16BE(11, 2);
    out.writeUInt16BE(opts.minor === undefined ? 0 : opts.minor, 4);
    out.writeUInt16BE(name.length, 6);
    out.writeUInt16BE(data.length, 8);
  }
  name.copy(out, 12);
  data.copy(out, 12 + pad4(name.length));
  extra.copy(out, 12 + pad4(name.length) + pad4(data.length));
  return out;
}

function readAuthFromSetup(buf) {
  var little = buf[0] === 0x6c;
  var nameLen = little ? buf.readUInt16LE(6) : buf.readUInt16BE(6);
  var dataLen = little ? buf.readUInt16LE(8) : buf.readUInt16BE(8);
  var name = buf.subarray(12, 12 + nameLen).toString('latin1');
  var data = Buffer.from(buf.subarray(12 + pad4(nameLen), 12 + pad4(nameLen) + dataLen));
  return { name: name, data: data, major: little ? buf.readUInt16LE(2) : buf.readUInt16BE(2), minor: little ? buf.readUInt16LE(4) : buf.readUInt16BE(4), rest: Buffer.from(buf.subarray(12 + pad4(nameLen) + pad4(dataLen))) };
}

function authEntry(family, address, number, name, data) {
  function u16(n) { var b = Buffer.alloc(2); b.writeUInt16BE(n, 0); return b; }
  function str(v) { var b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'latin1'); return Buffer.concat([u16(b.length), b]); }
  return Buffer.concat([u16(family), str(address), str(number), str(name), str(data)]);
}

function freePort() {
  return new Promise(function (resolve, reject) {
    var s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', function () {
      var p = s.address().port;
      s.close(function () { resolve(p); });
    });
  });
}

test('x11: parseDisplay 支持常见 DISPLAY 格式并生成连接候选', function () {
  var d = relay.parseDisplay(':0', 'win32');
  assert.equal(d.displayNumber, 0);
  assert.equal(d.isLocal, true);
  assert.deepEqual(d.candidates, [{ type: 'tcp', host: '127.0.0.1', port: 6000 }]);

  var l = relay.parseDisplay('localhost:10.2', 'linux');
  assert.equal(l.displayNumber, 10);
  assert.equal(l.screen, 2);
  assert.equal(l.candidates[0].type, 'unix');
  assert.equal(l.candidates[0].path, '/tmp/.X11-unix/X10');
  assert.equal(l.candidates[1].path, '\0/tmp/.X11-unix/X10');
  assert.deepEqual(l.candidates[2], { type: 'tcp', host: '127.0.0.1', port: 6010 });

  var v6 = relay.parseDisplay('[::1]:1', 'linux');
  assert.equal(v6.candidates[v6.candidates.length - 1].host, '::1');
  assert.equal(v6.candidates[v6.candidates.length - 1].port, 6001);

  var remote = relay.parseDisplay('192.168.1.5:0', 'win32');
  assert.equal(remote.isLocal, false);
  assert.deepEqual(remote.candidates, [{ type: 'tcp', host: '192.168.1.5', port: 6000 }]);

  var quartz = relay.parseDisplay('/private/tmp/com.apple.launchd.x/org.xquartz:0', 'darwin');
  assert.equal(quartz.candidates.length, 1);
  assert.equal(quartz.candidates[0].type, 'unix');
  assert.equal(quartz.candidates[0].path, '/private/tmp/com.apple.launchd.x/org.xquartz:0');

  assert.throws(function () { relay.parseDisplay('', 'win32'); }, /不能为空/);
  assert.throws(function () { relay.parseDisplay('not-a-display', 'win32'); }, /格式无效/);
});

test('x11: 解析 Xauthority 并按显示编号与地址选择 MIT-MAGIC-COOKIE-1', function () {
  var buf = Buffer.concat([
    authEntry(0, Buffer.from([10, 0, 0, 9]), '0', 'MIT-MAGIC-COOKIE-1', Buffer.from('wrong')),
    authEntry(256, Buffer.from('myhost'), '0', 'MIT-MAGIC-COOKIE-1', Buffer.from('cookie-0')),
    authEntry(256, Buffer.from('myhost'), '1', 'MIT-MAGIC-COOKIE-1', Buffer.from('cookie-1')),
    authEntry(256, Buffer.from('myhost'), '0', 'XC-QUERY-SECURITY-1', Buffer.from('other'))
  ]);
  var entries = relay.parseXauthority(buf);
  assert.equal(entries.length, 4);
  var cookie0 = relay.selectCookie(entries, { displayNumber: 0, host: '' }, { hostname: 'myhost' });
  assert.equal(cookie0.name, 'MIT-MAGIC-COOKIE-1');
  assert.equal(cookie0.data.toString(), 'cookie-0');
  var cookie1 = relay.selectCookie(entries, { displayNumber: 1, host: '' }, { hostname: 'myhost' });
  assert.equal(cookie1.data.toString(), 'cookie-1');
  var missing = relay.selectCookie(entries, { displayNumber: 7, host: '' }, { hostname: 'myhost' });
  assert.equal(missing, null);

  // 同一显示编号存在多条 IPv4 记录时按目标主机选择（修复原始字节与文本地址比较）
  var multi4 = Buffer.concat([
    authEntry(0, Buffer.from([10, 0, 0, 1]), '0', 'MIT-MAGIC-COOKIE-1', Buffer.from('host1')),
    authEntry(0, Buffer.from([10, 0, 0, 9]), '0', 'MIT-MAGIC-COOKIE-1', Buffer.from('host9'))
  ]);
  var e4 = relay.parseXauthority(multi4);
  assert.equal(relay.selectCookie(e4, { displayNumber: 0, host: '10.0.0.9' }, { hostname: 'myhost' }).data.toString(), 'host9');
  assert.equal(relay.selectCookie(e4, { displayNumber: 0, host: '10.0.0.1' }, { hostname: 'myhost' }).data.toString(), 'host1');

  // 本机显示优先 FamilyLocal hostname；非本机显示优先匹配的 FamilyInternet
  var mixed = Buffer.concat([
    authEntry(256, Buffer.from('myhost'), '0', 'MIT-MAGIC-COOKIE-1', Buffer.from('local-cookie')),
    authEntry(0, Buffer.from([192, 168, 1, 5]), '0', 'MIT-MAGIC-COOKIE-1', Buffer.from('remote-cookie'))
  ]);
  var em = relay.parseXauthority(mixed);
  assert.equal(relay.selectCookie(em, { displayNumber: 0, host: '', isLocal: true }, { hostname: 'myhost' }).data.toString(), 'local-cookie');
  assert.equal(relay.selectCookie(em, { displayNumber: 0, host: '192.168.1.5', isLocal: false }, { hostname: 'myhost' }).data.toString(), 'remote-cookie');

  // IPv6 原始 16 字节匹配，支持 :: 压缩写法
  var v6a = Buffer.from('20010db8000000000000000000000001', 'hex');
  var v6b = Buffer.from('20010db8000000000000000000000002', 'hex');
  var multi6 = Buffer.concat([
    authEntry(6, v6b, '10', 'MIT-MAGIC-COOKIE-1', Buffer.from('v6b')),
    authEntry(6, v6a, '10', 'MIT-MAGIC-COOKIE-1', Buffer.from('v6a'))
  ]);
  var e6 = relay.parseXauthority(multi6);
  assert.equal(relay.selectCookie(e6, { displayNumber: 10, host: '2001:db8::1', isLocal: false }, { hostname: 'myhost' }).data.toString(), 'v6a');
  assert.equal(relay.selectCookie(e6, { displayNumber: 10, host: '2001:DB8:0:0:0:0:0:2', isLocal: false }, { hostname: 'myhost' }).data.toString(), 'v6b');

  assert.throws(function () { relay.parseXauthority(Buffer.from([0, 1, 0, 5, 1])); }, /不完整/);

  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-xauth-'));
  try {
    var file = path.join(dir, 'Xauthority');
    fs.writeFileSync(file, buf);
    var c = relay.readCookie({ displayNumber: 0, host: '' }, { authFile: file, hostname: 'myhost' });
    assert.equal(c.data.toString(), 'cookie-0');
    assert.equal(relay.readCookie({ displayNumber: 0, host: '' }, { authFile: path.join(dir, 'missing') }), null);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('x11: 初始化包改写只替换认证字段，支持分段到达与大小端', function () {
  var fakeCookie = Buffer.alloc(16, 0xab);
  var localCookie = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  var extra = Buffer.from('after-setup-bytes');
  var packet = buildSetup({ order: 'l', data: fakeCookie, extra: extra, minor: 3 });
  var rw = new relay.X11SetupRewriter({ name: 'MIT-MAGIC-COOKIE-1', data: localCookie });

  // 按不同长度拆分写入（覆盖 12 字节头跨包、名称和认证数据跨包）
  assert.equal(rw.push(packet.subarray(0, 5)).length, 0);
  assert.equal(rw.push(packet.subarray(5, 16)).length, 0);
  assert.equal(rw.push(packet.subarray(16, 29)).length, 0);
  var out = rw.push(Buffer.concat([packet.subarray(29), Buffer.from('second-chunk')]));
  assert.ok(out.length > 0);
  var parsed = readAuthFromSetup(out);
  assert.equal(parsed.name, 'MIT-MAGIC-COOKIE-1');
  assert.equal(parsed.data.equals(localCookie), true);
  assert.equal(parsed.major, 11);
  assert.equal(parsed.minor, 3);
  assert.deepEqual(parsed.rest, Buffer.concat([extra, Buffer.from('second-chunk')]));
  // 完成后原样透传
  var tail = Buffer.from('tail');
  assert.equal(rw.push(tail), tail);

  // 大端格式
  var bePacket = buildSetup({ order: 'B', data: fakeCookie, extra: extra });
  var rwBe = new relay.X11SetupRewriter({ name: 'MIT-MAGIC-COOKIE-1', data: localCookie });
  var beOut = rwBe.push(bePacket);
  var beParsed = readAuthFromSetup(beOut);
  assert.equal(beOut[0], 0x42);
  assert.equal(beParsed.name, 'MIT-MAGIC-COOKIE-1');
  assert.equal(beParsed.data.equals(localCookie), true);
  assert.deepEqual(beParsed.rest, extra);

  // 无本机 cookie：清空认证字段（X 服务器允许本地无认证访问时使用）
  var noAuth = new relay.X11SetupRewriter(null).push(packet);
  var noAuthParsed = readAuthFromSetup(noAuth);
  assert.equal(noAuthParsed.name, '');
  assert.equal(noAuthParsed.data.length, 0);
  assert.deepEqual(noAuthParsed.rest, extra);
});

test('x11: relay 接受 x11 通道、改写 cookie 并与本机 X 服务器双向转发', async function () {
  var localCookie = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  var fakeCookie = Buffer.alloc(16, 0x5a);
  var receivedSetup = null;
  var server = net.createServer(function (sock) {
    var chunks = [];
    sock.on('data', function (chunk) {
      chunks.push(chunk);
      var all = Buffer.concat(chunks);
      if (!receivedSetup && all.length >= 12) {
        var parsed = readAuthFromSetup(all);
        if (all.length >= 12 + pad4(parsed.name.length) + pad4(parsed.data.length) + 5) {
          receivedSetup = parsed;
          sock.write(Buffer.from('X11-OK'));
        }
      }
    });
  });
  await new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  var port = server.address().port;
  var displayNum = port - 6000;
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-x11-'));
  var authFile = path.join(dir, 'Xauthority');
  fs.writeFileSync(authFile, authEntry(256, Buffer.from('testhost'), String(displayNum), 'MIT-MAGIC-COOKIE-1', localCookie));
  var events = [];
  var r = new relay.X11Relay({
    sessionId: 's1', connectionId: 'c1', display: '127.0.0.1:' + displayNum,
    authFile: authFile, platform: 'win32', env: {}, homedir: dir,
    emit: function (name, payload) { events.push({ name: name, payload: payload }); }
  });
  var fakeClient = new EventEmitter();
  r.attach(fakeClient);
  var remote = makeChannel();
  var remoteOut = [];
  remote._serverOutput.on('data', function (chunk) { remoteOut.push(chunk); });
  var rejected = 0;
  fakeClient.emit('x11', { originAddr: '127.0.0.1' }, function accept() { return remote; }, function reject() { rejected++; });
  assert.equal(rejected, 0);
  var setup = buildSetup({ order: 'l', data: fakeCookie, extra: Buffer.from('HELLO') });
  remote._clientInput.write(setup.subarray(0, 7));
  remote._clientInput.write(setup.subarray(7));
  await new Promise(function (resolve, reject) {
    var started = Date.now();
    (function wait() {
      if (receivedSetup && Buffer.concat(remoteOut).toString() === 'X11-OK') return resolve();
      if (Date.now() - started > 3000) return reject(new Error('等待 X11 relay 转发超时: received=' + !!receivedSetup + ' out=' + Buffer.concat(remoteOut).toString()));
      setTimeout(wait, 20);
    })();
  });
  assert.equal(receivedSetup.name, 'MIT-MAGIC-COOKIE-1');
  assert.equal(receivedSetup.data.equals(localCookie), true);
  assert.deepEqual(receivedSetup.rest, Buffer.from('HELLO'));
  assert.equal(Buffer.concat(remoteOut).toString(), 'X11-OK');
  assert.equal(events.filter(function (e) { return e.payload && e.payload.state === 'error'; }).length, 0);
  r.close();
  remote.destroy();
  await new Promise(function (resolve) { server.close(resolve); });
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
});

test('x11: 留空显示地址时使用会话隔离 X 服务器并改写为其随机 cookie', async function () {
  var managedCookie = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex');
  var fakeCookie = Buffer.alloc(16, 0x44);
  var receivedSetup = null;
  var server = net.createServer(function (sock) {
    var chunks = [];
    sock.on('data', function (chunk) {
      chunks.push(chunk);
      var all = Buffer.concat(chunks);
      if (!receivedSetup && all.length >= 12) {
        var parsed = readAuthFromSetup(all);
        if (all.length >= 12 + pad4(parsed.name.length) + pad4(parsed.data.length) + 6) {
          receivedSetup = parsed;
          sock.write(Buffer.from('MANAGED-OK'));
        }
      }
    });
  });
  await new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  var port = server.address().port;
  var displayNum = port - 6000;
  var ensured = [];
  var released = [];
  var manager = {
    ensure: async function (sessionId) {
      ensured.push(sessionId);
      return {
        sessionId: sessionId,
        display: '127.0.0.1:' + displayNum,
        displayNumber: displayNum,
        port: port,
        auth: { name: 'MIT-MAGIC-COOKIE-1', data: Buffer.from(managedCookie) }
      };
    },
    release: function (sessionId) { released.push(sessionId); }
  };
  var events = [];
  var r = new relay.X11Relay({
    sessionId: 's-managed', connectionId: 'c-managed', display: '',
    xserverManager: manager, platform: 'win32', env: {}, timeoutMs: 1500,
    emit: function (name, payload) { events.push({ name: name, payload: payload }); }
  });
  var fakeClient = new EventEmitter();
  r.attach(fakeClient);
  var remote = makeChannel();
  var remoteOut = [];
  remote._serverOutput.on('data', function (chunk) { remoteOut.push(chunk); });
  fakeClient.emit('x11', {}, function accept() { return remote; }, function () {});
  var setup = buildSetup({ order: 'l', data: fakeCookie, extra: Buffer.from('HELLO!') });
  remote._clientInput.write(setup);
  await new Promise(function (resolve, reject) {
    var started = Date.now();
    (function wait() {
      if (receivedSetup && Buffer.concat(remoteOut).toString() === 'MANAGED-OK') return resolve();
      if (Date.now() - started > 3000) return reject(new Error('等待隔离 X 服务器转发超时'));
      setTimeout(wait, 20);
    })();
  });
  assert.deepEqual(ensured, ['s-managed']);
  assert.equal(receivedSetup.name, 'MIT-MAGIC-COOKIE-1');
  assert.equal(receivedSetup.data.equals(managedCookie), true);
  assert.equal(receivedSetup.data.equals(fakeCookie), false);
  assert.deepEqual(receivedSetup.rest, Buffer.from('HELLO!'));
  var managedEvents = events.filter(function (e) { return e.payload && e.payload.state === 'managed'; });
  assert.equal(managedEvents.length, 1);
  assert.match(managedEvents[0].payload.message, /隔离 X 显示/);
  assert.match(managedEvents[0].payload.message, /剪贴板共享已禁用/);

  r.close();
  remote.destroy();
  assert.deepEqual(released, ['s-managed']);
  await new Promise(function (resolve) { server.close(resolve); });
});

test('x11: 隔离 X 服务器启动失败时反馈错误且不连接旧显示', async function () {
  var events = [];
  var manager = {
    ensure: async function () { throw new Error('未找到内置隔离 X 服务器'); },
    release: function () {}
  };
  var r = new relay.X11Relay({
    sessionId: 's-managed-fail', connectionId: 'c', display: '',
    xserverManager: manager, platform: 'win32', env: { DISPLAY: '127.0.0.1:99' }, timeoutMs: 600,
    emit: function (name, payload) { events.push({ name: name, payload: payload }); }
  });
  var fakeClient = new EventEmitter();
  r.attach(fakeClient);
  var remote = new PassThrough();
  remote.resume();
  fakeClient.emit('x11', {}, function accept() { return remote; }, function () {});
  await new Promise(function (resolve, reject) {
    var started = Date.now();
    (function wait() {
      if (events.length) return resolve();
      if (Date.now() - started > 2000) return reject(new Error('未收到隔离 X 服务器错误事件'));
      setTimeout(wait, 20);
    })();
  });
  assert.equal(events[0].payload.state, 'error');
  assert.match(events[0].payload.message, /未找到内置隔离 X 服务器/);
  r.close();
  remote.destroy();
});

test('x11: 本机 X 服务器不可用时发出错误事件', async function () {
  var p = await freePort();
  var displayNum = p - 6000;
  var events = [];
  var r = new relay.X11Relay({
    sessionId: 's2', connectionId: 'c2', display: '127.0.0.1:' + displayNum,
    platform: 'win32', env: {}, timeoutMs: 800,
    emit: function (name, payload) { events.push({ name: name, payload: payload }); }
  });
  var fakeClient = new EventEmitter();
  r.attach(fakeClient);
  var remote = new PassThrough();
  remote.resume();
  fakeClient.emit('x11', {}, function accept() { return remote; }, function () {});
  await new Promise(function (resolve, reject) {
    var started = Date.now();
    (function wait() {
      if (events.length) return resolve();
      if (Date.now() - started > 3000) return reject(new Error('未收到 X11 relay 错误事件'));
      setTimeout(wait, 20);
    })();
  });
  assert.equal(events[0].name, 'ssh:x11');
  assert.equal(events[0].payload.state, 'error');
  assert.match(events[0].payload.message, /无法连接本机 X 服务器/);
  r.close();
  remote.destroy();
});
