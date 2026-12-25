'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const WebSocket = require('ws');
const { Vault } = require('../module/vault');
const { RemoteBridgeManager } = require('../module/remote_bridge');
const { RdpTrustStore } = require('../module/rdp_trust');
const rdpProxy = require('../module/rdp_proxy');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'hterm-remote-test-'));
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: function () { return true; },
    encryptString: function (str) { return Buffer.from('SAFE::' + str, 'utf8'); },
    decryptString: function (buf) { return Buffer.from(buf).toString('utf8').slice(6); },
    getSelectedStorageBackend: function () { return 'gnome_libsecret'; }
  };
}

async function newVault() {
  var dir = tmpDir('hterm-remote-vault-');
  var v = new Vault({
    file: path.join(dir, 'vault.json'),
    safeStorage: fakeSafeStorage(),
    platform: 'win32',
    getMaterial: function () { return 'device-material-A'; },
    scrypt: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }
  });
  await v.init();
  return v;
}

function waitFor(predicate, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var start = Date.now();
    (function tick() {
      if (predicate()) { resolve(); return; }
      if (Date.now() - start > (timeoutMs || 4000)) { reject(new Error('等待超时')); return; }
      setTimeout(tick, 20);
    })();
  });
}

function closeServer(server) {
  return new Promise(function (resolve) { try { server.close(function () { resolve(); }); } catch (e) { resolve(); } });
}

test('vault: 支持 VNC 与远程桌面连接类型、默认端口与字段校验', async function () {
  var v = await newVault();
  var vnc = v.upsertConnection({ name: 'vnc-box', protocol: 'vnc', host: '10.0.0.5', username: '', authType: 'password' }, { password: 'vnc-pw' });
  assert.equal(vnc.protocol, 'vnc');
  assert.equal(vnc.port, 5900);
  assert.equal(vnc.username, '');
  assert.equal(vnc.name, 'vnc-box');
  assert.equal(vnc.hasPassword, true);
  assert.equal(v.getConnectionForConnect(vnc.id).secret.password, 'vnc-pw');

  var rdp = v.upsertConnection({ name: 'rdp-box', protocol: 'rdp', host: '10.0.0.6', username: 'admin', domain: 'CONTOSO', authType: 'password' }, { password: 'rdp-pw' });
  assert.equal(rdp.protocol, 'rdp');
  assert.equal(rdp.port, 3389);
  assert.equal(rdp.domain, 'CONTOSO');
  assert.equal(v.getConnectionForConnect(rdp.id).secret.password, 'rdp-pw');

  // 远程桌面需要用户名，VNC 允许空用户名
  assert.throws(function () {
    v.upsertConnection({ protocol: 'rdp', host: '10.0.0.7', username: '', authType: 'password' }, {});
  }, /用户名不能为空/);
  // 非 SSH 仅支持密码认证
  assert.throws(function () {
    v.upsertConnection({ protocol: 'vnc', host: '10.0.0.8', username: '', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, {});
  }, /仅支持密码认证/);
  // 非 SSH 不支持主机地址范围
  assert.throws(function () {
    v.upsertConnection({ protocol: 'vnc', host: '10.0.0.8-9', username: '', authType: 'password' }, {});
  }, /仅 SSH 连接支持主机地址范围/);
  // 不能跨连接类型共用密码
  assert.throws(function () {
    v.upsertConnection({ protocol: 'rdp', host: '10.0.0.9', username: 'admin', authType: 'password', passwordFrom: vnc.id }, {});
  }, /相同连接类型/);
  // 嵌套 SSH 目标匹配不命中 VNC/远程桌面连接
  assert.equal(v.matchConnectionForTarget('10.0.0.5', 5900, ''), null);
  assert.equal(v.matchConnectionForTarget('10.0.0.6', 3389, 'admin'), null);

  // 编辑时 preserve protocol/domain
  var edited = v.upsertConnection({ id: rdp.id, protocol: 'rdp', host: '10.0.0.6', username: 'admin', domain: 'NEWDOM', authType: 'password' }, {});
  assert.equal(edited.protocol, 'rdp');
  assert.equal(edited.domain, 'NEWDOM');
  assert.equal(edited.hasPassword, true);
});

test('vault: 批量设置可导出并重新导入用户名为空的 VNC 连接', async function () {
  var v = await newVault();
  var vnc = v.upsertConnection({ name: 'vnc-no-user', protocol: 'vnc', host: '10.0.0.5', username: '', authType: 'password' }, { password: 'vnc-pw' });
  v.upsertConnection({ name: 'rdp-box', protocol: 'rdp', host: '10.0.0.6', username: 'admin', domain: 'CONTOSO', authType: 'password' }, { password: 'rdp-pw' });
  var text = v.exportConnectionsText();
  var result = v.applyConnectionBatch(text, {});
  assert.equal(result.updated, 2);
  assert.equal(result.created, 0);
  var saved = v.listConnections().find(function (c) { return c.id === vnc.id; });
  assert.equal(saved.protocol, 'vnc');
  assert.equal(saved.username, '');
  assert.equal(saved.port, 5900);
  assert.equal(saved.hasPassword, true);
});

test('remote bridge: TCP 在 WebSocket 连接前关闭会清理会话', async function () {
  var sockets = [];
  var tcpServer = net.createServer(function (socket) {
    sockets.push(socket);
    socket.on('error', function () {});
    setTimeout(function () { try { socket.destroy(); } catch (e) {} }, 60);
  });
  await new Promise(function (resolve) { tcpServer.listen(0, '127.0.0.1', resolve); });
  var port = tcpServer.address().port;
  var mgr = new RemoteBridgeManager();
  try {
    var opened = await mgr.openVnc({ host: '127.0.0.1', port: port });
    assert.match(opened.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\//);
    await waitFor(function () { return mgr.sessions.size === 0; }, 3000);
    assert.equal(mgr.sessions.size, 0);
    // 会话关闭后 WebSocket 不应再能接入
    await new Promise(function (resolve) {
      var ws = new WebSocket(opened.wsUrl);
      var done = false;
      function finish() { if (done) return; done = true; try { ws.terminate(); } catch (e) {} resolve(); }
      ws.on('open', finish);
      ws.on('error', finish);
      ws.on('close', finish);
      setTimeout(finish, 1500);
    });
  } finally {
    mgr.closeAll();
    sockets.forEach(function (s) { try { s.destroy(); } catch (e) {} });
    await closeServer(tcpServer);
  }
});

test('remote bridge: 本地 WebSocket 桥双向转发 VNC TCP 数据并在关闭后清理', async function () {
  var tcpServer = net.createServer(function (socket) {
    socket.write(Buffer.from('HELLO'));
    socket.on('data', function (d) {
      socket.write(Buffer.concat([Buffer.from('ECHO:'), d]));
    });
    socket.on('error', function () {});
  });
  await new Promise(function (resolve) { tcpServer.listen(0, '127.0.0.1', resolve); });
  var port = tcpServer.address().port;
  var mgr = new RemoteBridgeManager();
  var opened = await mgr.openVnc({ host: '127.0.0.1', port: port });
  assert.match(opened.wsUrl, /^ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
  var ws = new WebSocket(opened.wsUrl);
  var messages = [];
  await new Promise(function (resolve, reject) {
    ws.on('message', function (data) {
      messages.push(data.toString());
      if (messages.length === 1) ws.send(Buffer.from('PING'));
      else if (messages.includes('ECHO:PING')) resolve();
    });
    ws.on('error', reject);
    setTimeout(function () { reject(new Error('桥接测试超时')); }, 4000);
  });
  assert.deepEqual(messages.slice(0, 2), ['HELLO', 'ECHO:PING']);
  ws.close();
  await waitFor(function () { return mgr.sessions.size === 0; }, 2000);
  assert.equal(mgr.sessions.size, 0);
  mgr.closeAll();
  await closeServer(tcpServer);
});

test('rdp: RDCleanPath 请求解析、证书信任存储与错误响应格式', function () {
  var token = 'token-abc';
  var x224 = rdpProxy.defaultX224Request();
  var request = rdpProxy.buildRDCleanPathRequest(x224, '10.0.0.6:3389', token);
  var parsed = rdpProxy.parseRDCleanPathRequest(request);
  assert.equal(parsed.destination, '10.0.0.6:3389');
  assert.equal(parsed.proxyAuth, token);
  assert.deepEqual(parsed.x224ConnectionRequest, x224);

  assert.equal(rdpProxy.parseDestination('[2001:db8::1]:3390').port, 3390);
  assert.equal(rdpProxy.parseDestination('host').port, 3389);
  assert.equal(rdpProxy.formatHostPort('2001:db8::1', 3389), '[2001:db8::1]:3389');
  assert.equal(rdpProxy.destinationMatches('10.0.0.6', '10.0.0.6', 3389), true);
  assert.equal(rdpProxy.destinationMatches('10.0.0.7:3389', '10.0.0.6', 3389), false);

  // X.224 Connection Confirm: PROTOCOL_SSL selected
  var confirm = Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 1, 0, 0, 0]);
  var neg = rdpProxy.parseX224Negotiation(confirm);
  assert.equal(neg.selectedProtocol, 1);
  assert.equal(neg.failureCode, null);
  // 协商失败响应
  var fail = Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 3, 0, 8, 0, 2, 0, 0, 0]);
  assert.equal(rdpProxy.parseX224Negotiation(fail).failureCode, 2);

  var errPdu = rdpProxy.buildRDCleanPathNegotiationError(confirm);
  assert.equal(errPdu[0], 0x30);
  assert.ok(errPdu.indexOf(confirm) > 0);

  var dir = tmpDir('hterm-rdp-trust-');
  var store = new RdpTrustStore(path.join(dir, 'rdp_known_hosts.json'));
  assert.equal(store.check('10.0.0.6', 3389, 'AA:BB').status, 'unknown');
  store.trust('10.0.0.6', 3389, { fingerprint256: 'AA:BB', subject: 'CN=x', issuer: 'CN=x', validFrom: 'a', validTo: 'b' });
  assert.equal(store.check('10.0.0.6', 3389, 'aabb').status, 'match');
  assert.equal(store.check('10.0.0.6', 3389, 'CC:DD').status, 'changed');
  var reloaded = new RdpTrustStore(path.join(dir, 'rdp_known_hosts.json'));
  assert.equal(reloaded.check('10.0.0.6', 3389, 'AA:BB').status, 'match');
});

test('rdp: TLS 探测、RDCleanPath 代理握手与双向中继', async function () {
  var key = fs.readFileSync(path.join(__dirname, 'fixtures', 'rdp_test_key.pem'));
  var cert = fs.readFileSync(path.join(__dirname, 'fixtures', 'rdp_test_cert.pem'));
  var expectedFp = new crypto.X509Certificate(cert).fingerprint256;
  var x224Confirm = Buffer.from([3, 0, 0, 19, 14, 0xd0, 0, 0, 0, 0, 0, 2, 0, 8, 0, 1, 0, 0, 0]);
  var tlsCount = 0;
  var server = net.createServer(function (socket) {
    var buf = Buffer.alloc(0);
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      var len = buf.readUInt16BE(2);
      if (buf.length < len) return;
      socket.removeListener('data', onData);
      socket.write(x224Confirm);
      var tlsSocket = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: tls.createSecureContext({ key: key, cert: cert })
      });
      tlsCount++;
      tlsSocket.on('error', function () {});
      tlsSocket.on('secure', function () { tlsSocket.write(Buffer.from('SERVERDATA')); });
      tlsSocket.on('data', function (d) {
        if (d.toString('utf8') === 'PING') tlsSocket.write(Buffer.from('PONG'));
      });
    }
    socket.on('data', onData);
    socket.on('error', function () {});
  });
  await new Promise(function (resolve) { server.listen(0, '127.0.0.1', resolve); });
  var port = server.address().port;
  try {
    var info = await rdpProxy.probeRdpCertificate('127.0.0.1', port);
    assert.equal(info.fingerprint256, expectedFp);
    assert.ok(info.subject.indexOf('127.0.0.1') >= 0);

    var token = 'rdp-token';
    var proxy = new rdpProxy.RdpProxyServer({
      host: '127.0.0.1', port: port, token: token, expectedFingerprint: info.fingerprint256
    });
    var started = await proxy.start();
    assert.match(started.url, /^ws:\/\/127\.0\.0\.1:\d+\//);
    var ws = new WebSocket(started.url);
    var messages = [];
    await new Promise(function (resolve, reject) {
      ws.on('open', function () {
        ws.send(rdpProxy.buildRDCleanPathRequest(rdpProxy.defaultX224Request(), '127.0.0.1:' + port, token));
      });
      ws.on('message', function (data) {
        messages.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
        var all = Buffer.concat(messages);
        if (messages[0][0] === 0x30 && all.indexOf(Buffer.from('SERVERDATA')) >= 0 && all.indexOf(Buffer.from('PONG')) < 0 && messages.length >= 2) {
          ws.send(Buffer.from('PING'));
        }
        if (all.indexOf(Buffer.from('PONG')) >= 0) resolve();
      });
      ws.on('error', reject);
      setTimeout(function () { reject(new Error('RDP 代理中继超时')); }, 6000);
    }).catch(function (e) {
      ws.close();
      throw e;
    });
    assert.equal(messages[0][0], 0x30);
    var all = Buffer.concat(messages);
    assert.ok(all.indexOf(Buffer.from('SERVERDATA')) >= 0);
    assert.ok(all.indexOf(Buffer.from('PONG')) >= 0);
    assert.ok(tlsCount >= 2); // probe + proxy handshake
    ws.close();
    await waitFor(function () { return proxy.connections.size === 0; }, 2000);
    proxy.close();
  } finally {
    await new Promise(function (resolve) { setTimeout(resolve, 100); });
    await closeServer(server);
  }
});
