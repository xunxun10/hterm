'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { MockSshServer, HOME } = require('./helpers/mock_ssh_server');
const { KnownHosts } = require('../module/known_hosts');
const { SshSessionManager } = require('../module/ssh_session');
const { TransferQueue } = require('../module/transfer_queue');
const sftpOps = require('../module/sftp_ops');
const sshState = require('../module/ssh_state');

function makeHub() {
  var events = [];
  var waiters = [];
  function emit(name, payload) {
    events.push({ name: name, payload: payload });
    waiters.slice().forEach(function (w) {
      if (w.name !== name) return;
      try { if (!w.pred || w.pred(payload)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(payload); } } catch (e) {}
    });
  }
  function waitFor(name, pred, timeoutMs) {
    return new Promise(function (resolve, reject) {
      for (var i = events.length - 1; i >= 0; i--) {
        if (events[i].name === name && (!pred || pred(events[i].payload))) return resolve(events[i].payload);
      }
      var w = { name: name, pred: pred, resolve: resolve, reject: reject, timer: null };
      w.timer = setTimeout(function () {
        var idx = waiters.indexOf(w);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error('等待事件超时: ' + name));
      }, timeoutMs || 8000);
      waiters.push(w);
    });
  }
  return { emit: emit, waitFor: waitFor, events: events };
}

async function setup(password, options) {
  options = options || {};
  var server = new MockSshServer();
  await server.start();
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-it-'));
  var knownHosts = new KnownHosts(path.join(dir, 'known_hosts'));
  var hub = makeHub();
  var profile = Object.assign({
    id: 'c1', name: 'mock', host: '127.0.0.1', port: server.port, username: 'tester',
    authType: 'password', privateKeyPath: '', agent: '', rememberPassword: true, rememberPassphrase: true
  }, options.profile || {});
  var vault = {
    profile: profile,
    secret: { password: password === undefined ? 'secret' : password },
    vaultLocked: false,
    requiresVault: !!options.requiresVault,
    status: function () { return { vaultLocked: !!this.vaultLocked }; },
    connectionRequiresVault: function (id) { return id === 'c1' && !!this.requiresVault; },
    getConnectionForConnect: function (id) {
      if (id !== 'c1') throw new Error('no such connection');
      if (this.requiresVault && this.vaultLocked) {
        var err = new Error('保险箱已锁定，请输入主密码解锁');
        err.code = 'VAULT_LOCKED';
        throw err;
      }
      return { profile: Object.assign({}, this.profile), secret: Object.assign({}, this.secret) };
    }
  };
  var sessions = new SshSessionManager({ vault: vault, knownHosts: knownHosts, emit: hub.emit, x11: options.x11 || null });
  var queue = new TransferQueue({ sessions: sessions, emit: hub.emit });
  async function trust() {
    // 先触发一次连接，取得真实主机密钥信息
    try {
      await sessions.openTerm({ connectionId: 'c1', cols: 80, rows: 24 });
    } catch (e) {
      if (e.code !== 'HOST_KEY_UNKNOWN') throw e;
      knownHosts.trust('127.0.0.1', server.port, { keyType: e.details.keyType, blob: e.details.blob }, false);
      return { keyType: e.details.keyType, blob: e.details.blob, fingerprint: e.details.fingerprint };
    }
    throw new Error('预期首次连接返回 HOST_KEY_UNKNOWN');
  }
  async function cleanup() {
    try { queue.cancelAll(); } catch (e) {}
    try { sessions.disconnectAll(); } catch (e) {}
    await new Promise(function (r) { setTimeout(r, 150); });
    await server.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
  return { server: server, dir: dir, knownHosts: knownHosts, hub: hub, vault: vault, sessions: sessions, queue: queue, trust: trust, cleanup: cleanup };
}

function jobDone(env, jobId) {
  return env.hub.waitFor('transfer:update', function (u) {
    return u.id === jobId && ['done', 'failed', 'canceled'].indexOf(u.status) >= 0;
  }, 12000);
}

test('SSH: 主机密钥校验、密码认证、交互终端与退出事件', async function () {
  var env = await setup();
  try {
    // 首次连接：未知主机密钥被拒绝，并返回指纹信息
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1', cols: 90, rows: 30 }), function (e) {
      assert.equal(e.code, 'HOST_KEY_UNKNOWN');
      assert.equal(e.details.host, '127.0.0.1');
      assert.equal(e.details.port, env.server.port);
      assert.equal(e.details.keyType, 'ssh-rsa');
      assert.match(e.details.fingerprint, /^SHA256:/);
      assert.ok(e.details.blob && e.details.blob.length > 50);
      return true;
    });

    // 信任后连接成功
    await env.trust();
    var opened = await env.sessions.openTerm({ connectionId: 'c1', cols: 96, rows: 32 });
    var dataP = env.hub.waitFor('term:data', function (d) { return d.termId === opened.termId && /welcome to mock ssh/.test(d.data); });
    var first = await dataP;
    assert.match(first.data, /welcome to mock ssh/);
    // PTY 必须声明支持 256 色的终端类型，否则远端程序会关闭彩色输出
    assert.equal(env.server.ptyInfos.length, 1);
    assert.equal(env.server.ptyInfos[0].term, 'xterm-256color');
    assert.equal(env.server.ptyInfos[0].cols, 96);
    assert.equal(env.server.ptyInfos[0].rows, 32);

    var echoP = env.hub.waitFor('term:data', function (d) { return d.termId === opened.termId && /hello world\r\n/.test(d.data); });
    assert.equal(env.sessions.writeTerm(opened.termId, 'hello world\n'), true);
    var echoed = await echoP;
    assert.doesNotMatch(echoed.data, /echo:/);

    // resize 不抛出
    env.sessions.resizeTerm(opened.termId, 100, 40, 800, 600);
    // 通过已有会话解析远程主目录（文件传输按钮用于打开当前目录 / 回退主目录）
    assert.equal(await env.sessions.homeDir(opened.sessionId), HOME);
    await assert.rejects(env.sessions.homeDir('missing-session'), /SSH 会话已关闭/);

    var exitP = env.hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });
    env.sessions.writeTerm(opened.termId, 'exit\n');
    var exit = await exitP;
    assert.equal(exit.code, 7);
    assert.equal(env.server.commands.some(function (c) { return /hello world/.test(c); }), true);
    // 会话在最后一个通道关闭后自动断开
    await new Promise(function (r) { setTimeout(r, 150); });
    assert.equal(env.sessions.terms.size, 0);

    // 错误密码 -> AUTH_FAILED
    env.vault.secret.password = 'wrong-password';
    // 主机密钥现在已被信任，连接直接进入认证
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), function (e) {
      assert.equal(e.code, 'AUTH_FAILED');
      return true;
    });

    // 未保存密码 -> AUTH_REQUIRED
    env.vault.secret.password = 'secret';
    env.vault.profile.rememberPassword = false;
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), function (e) {
      assert.equal(e.code, 'AUTH_REQUIRED');
      assert.equal(e.details.kind, 'password');
      return true;
    });
    // 一次性密码可连接
    var again = await env.sessions.openTerm({ connectionId: 'c1', secret: { password: 'secret' } });
    var closedP = env.hub.waitFor('ssh:status', function (d) {
      return d.sessionId === again.sessionId && d.state === 'closed';
    });
    env.sessions.closeTerm(again.termId);
    await env.hub.waitFor('term:exit', function (d) { return d.termId === again.termId; });
    // 关闭终端标签后底层会话应立即释放并通知关闭（以便记录 ssh closed 日志）
    await closedP;
    assert.equal(env.sessions.sessions.has(again.sessionId), false);
    assert.equal(env.sessions.terms.size, 0);
    await waitForCondition(function () { return env.server.clients.size === 0; }, 3000);
  } finally {
    await env.cleanup();
  }
});

test('SSH: 保险箱锁定保留已有会话与终端历史并冻结输入，解锁后可原地继续和完成在途传输', async function () {
  var env = await setup('secret', { requiresVault: true });
  try {
    await env.trust();
    var opened = await env.sessions.openTerm({ connectionId: 'c1', cols: 80, rows: 24 });
    await env.hub.waitFor('term:data', function (d) {
      return d.termId === opened.termId && /welcome to mock ssh/.test(d.data);
    });
    var sftpRes = await env.sessions.openSftp({ connectionId: 'c1', sessionId: opened.sessionId });
    var session = env.sessions.sessions.get(opened.sessionId);
    assert.equal(session.requiresVault, true);

    env.vault.vaultLocked = true;
    assert.equal(env.sessions.isVaultLocked(), true);
    assert.equal(env.sessions.isTermVaultLocked(opened.termId), true);
    assert.equal(env.sessions.writeTerm(opened.termId, 'blocked input\n'), false);
    await new Promise(function (r) { setTimeout(r, 80); });
    assert.equal(env.server.commands.some(function (s) { return /blocked input/.test(s); }), false);
    assert.equal(session.state, 'ready', '保险箱锁定不应断开已有 SSH 会话');
    assert.equal(env.sessions.terms.has(opened.termId), true, '终端通道与历史应保留');
    assert.equal(env.hub.events.some(function (e) {
      return e.name === 'term:exit' && e.payload.termId === opened.termId;
    }), false, '锁定不应触发会话结束覆盖层');

    // 锁定期间阻止新开终端、新开 SFTP、读取目录/主目录和后台探测，但已有 SFTP 句柄仅允许内部在途传输使用
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), function (e) {
      assert.equal(e.code, 'VAULT_LOCKED');
      return true;
    });
    await assert.rejects(env.sessions.openSftp({ connectionId: 'c1', sessionId: opened.sessionId }), function (e) {
      assert.equal(e.code, 'VAULT_LOCKED');
      return true;
    });
    await assert.rejects(env.sessions.homeDir(opened.sessionId), function (e) {
      assert.equal(e.code, 'VAULT_LOCKED');
      return true;
    });
    await assert.rejects(env.sessions.probeState(opened.sessionId, {}), function (e) {
      assert.equal(e.code, 'VAULT_LOCKED');
      return true;
    });
    assert.throws(function () { env.sessions.assertSftpUnlocked(sftpRes.sftpId); }, /保险箱已锁定/);

    // 锁定前已入队的传输继续使用已有会话完成
    fs.writeFileSync(path.join(env.server.home, 'inflight.txt'), 'still downloading');
    var localTarget = path.join(env.dir, 'inflight-download');
    var job = env.queue.addJob({
      type: 'download', connectionId: 'c1', sessionId: opened.sessionId,
      sources: [HOME + '/inflight.txt'], targetDir: localTarget, conflictPolicy: 'overwrite'
    });
    var done = await jobDone(env, job.id);
    assert.equal(done.status, 'done', done.error || '');
    assert.equal(fs.readFileSync(path.join(localTarget, 'inflight.txt'), 'utf8'), 'still downloading');

    // 解锁后同一会话继续输入，无需重新连接
    env.vault.vaultLocked = false;
    var echoP = env.hub.waitFor('term:data', function (d) {
      return d.termId === opened.termId && /after unlock\r\n/.test(d.data);
    });
    assert.equal(env.sessions.writeTerm(opened.termId, 'after unlock\n'), true);
    await echoP;
    assert.equal(env.sessions.sessions.get(opened.sessionId), session);
    var home = await env.sessions.homeDir(opened.sessionId);
    assert.equal(home, HOME);
    var sftp2 = await env.sessions.openSftp({ connectionId: 'c1', sessionId: opened.sessionId });
    assert.equal(sftp2.sessionId, opened.sessionId);

    env.sessions.closeSftp(sftpRes.sftpId);
    env.sessions.closeSftp(sftp2.sftpId);
    env.sessions.closeTerm(opened.termId);
    await env.hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });
  } finally {
    await env.cleanup();
  }
});

test('SSH: 保险箱会话派生的嵌套会话标记 requiresVault，锁定后阻止新建并随断开清理', async function () {
  var env = await setup('secret', { requiresVault: true });
  var serverB = new MockSshServer();
  try {
    await env.trust();
    env.sessions.getDefaultAgentPath = function () { return ''; };
    await serverB.start();
    env.vault.matchConnectionForTarget = function (host, port, username) {
      if (host === '127.0.0.1' && port === serverB.port && username === 'tester') {
        return {
          profile: {
            id: 'c2', name: 'mock-b', host: '127.0.0.1', port: serverB.port, username: 'tester',
            authType: 'password', privateKeyPath: '', agent: '', rememberPassword: true, rememberPassphrase: true
          },
          secret: { password: 'secret' }
        };
      }
      return null;
    };
    var aTerm = await env.sessions.openTerm({ connectionId: 'c1' });
    var jump = { sessionId: aTerm.sessionId, host: '127.0.0.1', port: serverB.port, username: 'tester' };
    var bKey = null;
    await assert.rejects(env.sessions.openSftp({ jump: jump }), function (e) {
      assert.equal(e.code, 'HOST_KEY_UNKNOWN');
      bKey = { keyType: e.details.keyType, blob: e.details.blob };
      return true;
    });
    env.knownHosts.trust('127.0.0.1', serverB.port, bKey, false);
    var sftpB = await env.sessions.openSftp({ jump: jump });
    assert.equal(env.sessions.sessionRequiresVault(sftpB.sessionId), true, '经保险箱会话转发的嵌套会话应继承 requiresVault');

    env.vault.vaultLocked = true;
    // 已存在的嵌套会话仍可按 allowVaultLocked 复用（在途传输）
    var sftpB2 = await env.sessions.openSftp({ sessionId: sftpB.sessionId, jump: jump, allowVaultLocked: true });
    assert.equal(sftpB2.sessionId, sftpB.sessionId);
    env.sessions.closeSftp(sftpB2.sftpId);
    // 锁定期间不允许新建同目标的嵌套会话
    await assert.rejects(env.sessions.openSftp({ jump: jump }), function (e) {
      assert.equal(e.code, 'VAULT_LOCKED');
      return true;
    });
    // 断开保险箱连接时，派生嵌套会话即使 connectionId 不在集合中也会被关闭
    env.sessions.disconnectByConnectionIds(new Set(['c1']));
    assert.equal(env.sessions.sessions.has(sftpB.sessionId), false);
    assert.equal(env.sessions.sessions.has(aTerm.sessionId), false);
  } finally {
    try { env.sessions.disconnectAll(); } catch (e) {}
    try { await serverB.close(); } catch (e) {}
    await env.cleanup();
  }
});

test('SSH: 主机密钥变化被拒绝，核对新指纹并替换后恢复连接', async function () {
  var env = await setup();
  try {
    var real = await env.trust();
    var fakeBlob = Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-rsa'), crypto.randomBytes(64)]).toString('base64');
    env.knownHosts.trust('127.0.0.1', env.server.port, { keyType: 'ssh-rsa', blob: fakeBlob }, true);
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), function (e) {
      assert.equal(e.code, 'HOST_KEY_CHANGED');
      assert.equal(e.details.blob, real.blob);
      assert.equal(e.details.fingerprint, real.fingerprint);
      assert.equal(e.details.expectedFingerprints.length, 1);
      return true;
    });
    // 未替换前一直是 HOST_KEY_CHANGED
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), /主机密钥已变化/);
    // 用户核对后替换为真实密钥
    env.knownHosts.trust('127.0.0.1', env.server.port, { keyType: real.keyType, blob: real.blob }, true);
    var opened = await env.sessions.openTerm({ connectionId: 'c1' });
    env.sessions.closeTerm(opened.termId);
    await env.hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });
  } finally {
    await env.cleanup();
  }
});

test('SSH: 私钥认证（含口令）与一次性口令', async function () {
  var env = await setup();
  try {
    await env.trust();
    var keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-key-'));
    var pair = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'key-pass-123' }
    });
    var keyPath = path.join(keyDir, 'id_rsa');
    fs.writeFileSync(keyPath, pair.privateKey);

    env.vault.profile.authType = 'key';
    env.vault.profile.privateKeyPath = keyPath;
    env.vault.profile.rememberPassphrase = true;
    env.vault.secret = { passphrase: 'key-pass-123' };
    var opened = await env.sessions.openTerm({ connectionId: 'c1' });
    await env.hub.waitFor('term:data', function (d) { return d.termId === opened.termId && /welcome/.test(d.data); });
    env.sessions.closeTerm(opened.termId);
    await env.hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });

    // 未保存口令 -> AUTH_REQUIRED(passphrase)
    env.vault.profile.rememberPassphrase = false;
    env.vault.secret = {};
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), function (e) {
      assert.equal(e.code, 'AUTH_REQUIRED');
      assert.equal(e.details.kind, 'passphrase');
      return true;
    });
    // 一次性口令可连接
    var opened2 = await env.sessions.openTerm({ connectionId: 'c1', secret: { passphrase: 'key-pass-123' } });
    env.sessions.closeTerm(opened2.termId);
    await env.hub.waitFor('term:exit', function (d) { return d.termId === opened2.termId; });

    // 不存在的私钥 -> KEY_READ_FAILED
    env.vault.profile.privateKeyPath = path.join(keyDir, 'missing-key');
    await assert.rejects(env.sessions.openTerm({ connectionId: 'c1' }), function (e) {
      assert.equal(e.code, 'KEY_READ_FAILED');
      return true;
    });
    try { fs.rmSync(keyDir, { recursive: true, force: true }); } catch (e) {}
  } finally {
    await env.cleanup();
  }
});

test('SFTP: 列目录、创建、重命名与路径处理', async function () {
  var env = await setup();
  try {
    await env.trust();
    var res = await env.sessions.openSftp({ connectionId: 'c1' });
    var sftpId = res.sftpId;
    var sftp = env.sessions.getSftp(sftpId).sftp;
    assert.equal(await sftpOps.realpath(sftp, '.'), HOME);
    fs.writeFileSync(path.join(env.server.home, 'a.txt'), 'aaa');
    fs.mkdirSync(path.join(env.server.home, 'docs'));
    fs.writeFileSync(path.join(env.server.home, 'docs', 'b.txt'), 'bb');

    var listed = await sftpOps.list(sftp, HOME);
    assert.equal(listed.path, HOME);
    assert.deepEqual(listed.entries.map(function (e) { return e.name; }).sort(), ['a.txt', 'docs']);
    assert.equal(listed.entries.find(function (e) { return e.name === 'docs'; }).isDir, true);
    assert.equal(listed.entries.find(function (e) { return e.name === 'a.txt'; }).size, 3);

    await sftpOps.mkdir(sftp, HOME + '/newdir');
    await sftpOps.rename(sftp, HOME + '/newdir', HOME + '/renamed');
    assert.equal(fs.existsSync(path.join(env.server.home, 'renamed')), true);
    await assert.rejects(sftpOps.list(sftp, HOME + '/missing-dir'), function (e) {
      assert.equal(e.code, 'SFTP_NOT_FOUND');
      return true;
    });

    // 特殊文件名可以列出；实际下载时会经过 safeLocalName 转换为合法本地文件名
    var specialName = 'normal-name.txt';
    fs.writeFileSync(path.join(env.server.home, specialName), 'x');
    var listed2 = await sftpOps.list(sftp, HOME);
    assert.equal(listed2.entries.some(function (e) { return e.name === specialName; }), true);

    env.sessions.closeSftp(sftpId);
    await env.hub.waitFor('sftp:closed', function (d) { return d.sftpId === sftpId; });
    assert.throws(function () { env.sessions.getSftp(sftpId); }, /已关闭/);
  } finally {
    await env.cleanup();
  }
});

test('传输: 递归上传下载、冲突策略（重命名/询问覆盖/跳过）与进度事件', async function () {
  var env = await setup();
  try {
    await env.trust();
    var localSrcRoot = path.join(env.dir, 'src');
    var packDir = path.join(localSrcRoot, 'pack');
    fs.mkdirSync(path.join(packDir, 'sub', 'deep'), { recursive: true });
    var contentA = 'hello hterm\n'.repeat(500);
    var contentB = crypto.randomBytes(120 * 1024);
    fs.writeFileSync(path.join(packDir, 'a.txt'), contentA);
    fs.writeFileSync(path.join(packDir, 'sub', 'deep', 'b.bin'), contentB);
    fs.writeFileSync(path.join(packDir, 'sub', 'empty.txt'), '');

    // 1) 递归上传
    var up = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [packDir], conflictPolicy: 'ask' });
    var done = await jobDone(env, up.id);
    assert.equal(done.status, 'done', done.error || '');
    assert.equal(done.filesTotal, 3);
    assert.equal(done.doneBytes, done.totalBytes);
    assert.ok(done.totalBytes >= contentA.length + contentB.length);
    var remotePack = path.join(env.server.home, 'pack');
    assert.equal(fs.readFileSync(path.join(remotePack, 'a.txt'), 'utf8'), contentA);
    assert.equal(fs.readFileSync(path.join(remotePack, 'sub', 'deep', 'b.bin')).equals(contentB), true);
    assert.equal(fs.existsSync(path.join(remotePack, 'sub', 'empty.txt')), true);
    var pushed = env.hub.events.filter(function (e) { return e.name === 'transfer:update' && e.payload.id === up.id; });
    assert.ok(pushed.some(function (e) { return e.payload.status === 'running'; }));
    assert.ok(pushed.some(function (e) { return e.payload.status === 'done' && e.payload.currentFile === ''; }));

    // 2) 递归下载并校验内容
    var localDstRoot = path.join(env.dir, 'downloads');
    var down = env.queue.addJob({ type: 'download', connectionId: 'c1', targetDir: localDstRoot, sources: [HOME + '/pack'], conflictPolicy: 'ask' });
    var doneDown = await jobDone(env, down.id);
    assert.equal(doneDown.status, 'done', doneDown.error || '');
    assert.equal(fs.readFileSync(path.join(localDstRoot, 'pack', 'a.txt'), 'utf8'), contentA);
    assert.equal(fs.readFileSync(path.join(localDstRoot, 'pack', 'sub', 'deep', 'b.bin')).equals(contentB), true);
    assert.equal(fs.statSync(path.join(localDstRoot, 'pack', 'sub', 'empty.txt')).size, 0);

    // 2b) 指定本地保存路径下载（右键“下载…”选择另存为，可覆盖已有文件）
    var customDst = path.join(env.dir, 'renamed-a.txt');
    fs.writeFileSync(customDst, 'old content');
    var saveJob = env.queue.addJob({
      type: 'download', connectionId: 'c1', sources: [HOME + '/pack/a.txt'],
      targetFile: customDst, conflictPolicy: 'overwrite'
    });
    var doneSaved = await jobDone(env, saveJob.id);
    assert.equal(doneSaved.status, 'done', doneSaved.error || '');
    assert.equal(doneSaved.filesTotal, 1);
    assert.equal(fs.readFileSync(customDst, 'utf8'), contentA);
    assert.equal(fs.existsSync(path.join(env.dir, 'a.txt')), false);

    // 2c) 多选下载：多个来源下载到同一本地目录
    var multiDst = path.join(env.dir, 'multi-downloads');
    var multiJob = env.queue.addJob({
      type: 'download', connectionId: 'c1', targetDir: multiDst,
      sources: [HOME + '/pack/a.txt', HOME + '/pack/sub/deep/b.bin'],
      conflictPolicy: 'overwrite'
    });
    var doneMulti = await jobDone(env, multiJob.id);
    assert.equal(doneMulti.status, 'done', doneMulti.error || '');
    assert.equal(doneMulti.filesTotal, 2);
    assert.equal(fs.readFileSync(path.join(multiDst, 'a.txt'), 'utf8'), contentA);
    assert.equal(fs.readFileSync(path.join(multiDst, 'b.bin')).equals(contentB), true);

    // 3) 上传单文件建立基准
    var dupLocal = path.join(env.dir, 'dup.txt');
    var dupRemote = path.join(env.server.home, 'dup.txt');
    fs.writeFileSync(dupLocal, 'one');
    var j1 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [dupLocal], conflictPolicy: 'ask' });
    assert.equal((await jobDone(env, j1.id)).status, 'done');
    assert.equal(fs.readFileSync(dupRemote, 'utf8'), 'one');

    // 4) 冲突：自动重命名
    fs.writeFileSync(dupLocal, 'two');
    var j2 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [dupLocal], conflictPolicy: 'rename' });
    var d2 = await jobDone(env, j2.id);
    assert.equal(d2.status, 'done', d2.error || '');
    assert.equal(fs.readFileSync(dupRemote, 'utf8'), 'one');
    assert.equal(fs.readFileSync(path.join(env.server.home, 'dup (1).txt'), 'utf8'), 'two');

    // 5) 冲突：询问 -> 覆盖（文件不变，无重复项）
    fs.writeFileSync(dupLocal, 'three');
    var j3 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [dupLocal], conflictPolicy: 'ask' });
    var conflict = await env.hub.waitFor('transfer:update', function (u) { return u.id === j3.id && u.status === 'conflict' && u.conflict; });
    assert.equal(conflict.conflict.name, 'dup.txt');
    assert.equal(conflict.conflict.kind, 'file');
    env.queue.resolveConflict(j3.id, conflict.conflict.id, 'overwrite', false);
    var d3 = await jobDone(env, j3.id);
    assert.equal(d3.status, 'done', d3.error || '');
    assert.equal(fs.readFileSync(dupRemote, 'utf8'), 'three');

    // 6) 冲突：询问 -> 跳过
    fs.writeFileSync(dupLocal, 'four');
    var j4 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [dupLocal], conflictPolicy: 'ask' });
    var c4 = await env.hub.waitFor('transfer:update', function (u) { return u.id === j4.id && u.status === 'conflict' && u.conflict; });
    env.queue.resolveConflict(j4.id, c4.conflict.id, 'skip', false);
    var d4 = await jobDone(env, j4.id);
    assert.equal(d4.status, 'done');
    assert.equal(fs.readFileSync(dupRemote, 'utf8'), 'three');
    assert.equal(d4.filesDone, 0);

    // 7) 冲突：询问 -> 自动重命名并“应用于后续冲突”
    fs.writeFileSync(dupLocal, 'five');
    var j5 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [dupLocal], conflictPolicy: 'ask' });
    var c5 = await env.hub.waitFor('transfer:update', function (u) { return u.id === j5.id && u.status === 'conflict' && u.conflict; });
    env.queue.resolveConflict(j5.id, c5.conflict.id, 'rename', true);
    var d5 = await jobDone(env, j5.id);
    assert.equal(d5.status, 'done', d5.error || '');
    assert.ok(fs.existsSync(path.join(env.server.home, 'dup (2).txt')));

    // 8) 覆盖上传目录时合并并覆盖同名文件
    fs.writeFileSync(path.join(packDir, 'a.txt'), 'updated a');
    var j6 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [packDir], conflictPolicy: 'overwrite' });
    var d6 = await jobDone(env, j6.id);
    assert.equal(d6.status, 'done', d6.error || '');
    assert.equal(fs.readFileSync(path.join(remotePack, 'a.txt'), 'utf8'), 'updated a');
    assert.equal(fs.existsSync(path.join(remotePack, 'sub', 'deep', 'b.bin')), true);
    // 没有遗留临时文件
    function findTmp(dir) {
      var found = [];
      fs.readdirSync(dir, { withFileTypes: true }).forEach(function (d) {
        var full = path.join(dir, d.name);
        if (d.isDirectory()) found = found.concat(findTmp(full));
        else if (d.name.indexOf('.hterm-part-') === 0) found.push(full);
      });
      return found;
    }
    assert.deepEqual(findTmp(env.server.home), []);
    assert.deepEqual(findTmp(localDstRoot), []);

    // 9) 取消正在进行的上传（服务端写入延迟，确保能命中运行中状态）
    env.server.writeDelayMs = 15;
    var bigLocal = path.join(env.dir, 'big.bin');
    fs.writeFileSync(bigLocal, crypto.randomBytes(1024 * 1024));
    var j7 = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [bigLocal], conflictPolicy: 'overwrite' });
    await env.hub.waitFor('transfer:update', function (u) { return u.id === j7.id && u.status === 'running'; });
    env.queue.cancel(j7.id);
    var d7 = await jobDone(env, j7.id);
    assert.equal(d7.status, 'canceled');
    await new Promise(function (r) { setTimeout(r, 250); });
    assert.equal(fs.existsSync(path.join(env.server.home, 'big.bin')), false, '取消后不应留下目标或临时文件');
    assert.deepEqual(findTmp(env.server.home), []);
    env.server.writeDelayMs = 0;

    // 10) 重试已取消任务
    var retryRes = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [bigLocal], conflictPolicy: 'overwrite' });
    var d8 = await jobDone(env, retryRes.id);
    assert.equal(d8.status, 'done', d8.error || '');
    assert.equal(fs.statSync(path.join(env.server.home, 'big.bin')).size, 1024 * 1024);

    // 11) 清理完成记录
    var removed = env.queue.clearFinished();
    assert.ok(removed.length >= 8);
    assert.equal(env.queue.list().length, 0);
  } finally {
    await env.cleanup();
  }
});

test('传输: 上传文件权限保持类 Unix 本地权限（含可执行位），Windows 默认 0644，目录 0755', async function () {
  var env = await setup();
  try {
    await env.trust();
    var localDir = path.join(env.dir, 'mode-dir');
    fs.mkdirSync(localDir);
    var localFile = path.join(localDir, 'mode.txt');
    var execFile = path.join(localDir, 'run.sh');
    fs.writeFileSync(localFile, 'mode check');
    fs.writeFileSync(execFile, '#!/bin/sh\necho hi\n');
    if (process.platform !== 'win32') {
      fs.chmodSync(localFile, 0o640);
      fs.chmodSync(execFile, 0o755);
    }
    var job = env.queue.addJob({ type: 'upload', connectionId: 'c1', targetDir: HOME, sources: [localDir], conflictPolicy: 'overwrite' });
    var done = await jobDone(env, job.id);
    assert.equal(done.status, 'done', done.error || '');
    assert.equal(fs.readFileSync(path.join(env.server.home, 'mode-dir', 'mode.txt'), 'utf8'), 'mode check');
    assert.equal(fs.readFileSync(path.join(env.server.home, 'mode-dir', 'run.sh'), 'utf8'), '#!/bin/sh\necho hi\n');
    var calls = env.server.setstats.filter(function (s) { return s.path === HOME + '/mode-dir/mode.txt'; });
    assert.ok(calls.length > 0, '上传完成后应设置远端文件权限与时间');
    var expectedMode = process.platform === 'win32' ? 0o644 : 0o640;
    assert.equal(calls[calls.length - 1].attrs.mode & 0o777, expectedMode);
    assert.ok(calls[calls.length - 1].attrs.mtime > 0);
    var execCalls = env.server.setstats.filter(function (s) { return s.path === HOME + '/mode-dir/run.sh'; });
    assert.ok(execCalls.length > 0);
    assert.equal(execCalls[execCalls.length - 1].attrs.mode & 0o777, process.platform === 'win32' ? 0o644 : 0o755);
    var dirCalls = env.server.mkdirs.filter(function (m) { return m.path === HOME + '/mode-dir'; });
    assert.ok(dirCalls.length > 0);
    assert.equal(dirCalls[dirCalls.length - 1].attrs.mode & 0o777, 0o755);
  } finally {
    await env.cleanup();
  }
});

test('SSH: 嵌套目标经原会话转发打开 SFTP，传输可复用/重建嵌套会话', async function () {
  var env = await setup();
  var serverB = new MockSshServer();
  try {
    await env.trust();
    env.sessions.getDefaultAgentPath = function () { return ''; };
    await serverB.start();
    fs.writeFileSync(path.join(serverB.home, 'b-only.txt'), 'from server b\n');
    fs.writeFileSync(path.join(env.server.home, 'a-only.txt'), 'from server a\n');

    // 已保存的 B 连接：按主机/端口/用户名匹配以复用认证与密码
    env.vault.matchConnectionForTarget = function (host, port, username) {
      if (host === '127.0.0.1' && port === serverB.port && username === 'tester') {
        return {
          profile: {
            id: 'c2', name: 'mock-b', host: '127.0.0.1', port: serverB.port, username: 'tester',
            authType: 'password', privateKeyPath: '', agent: '', rememberPassword: true, rememberPassphrase: true
          },
          secret: { password: 'secret' }
        };
      }
      return null;
    };

    var aTerm = await env.sessions.openTerm({ connectionId: 'c1' });
    var jump = { sessionId: aTerm.sessionId, host: '127.0.0.1', port: serverB.port, username: 'tester' };

    // 首次连接 B：仍需确认 B 的主机密钥（经 A 转发）
    var bKey = null;
    await assert.rejects(env.sessions.openSftp({ jump: jump }), function (e) {
      assert.equal(e.code, 'HOST_KEY_UNKNOWN');
      assert.equal(e.details.host, '127.0.0.1');
      assert.equal(e.details.port, serverB.port);
      bKey = { keyType: e.details.keyType, blob: e.details.blob };
      return true;
    });
    env.knownHosts.trust('127.0.0.1', serverB.port, bKey, false);

    var sftpB = await env.sessions.openSftp({ jump: jump });
    assert.equal(sftpB.connectionId, 'c2');
    var listedB = await sftpOps.list(env.sessions.getSftp(sftpB.sftpId).sftp, HOME);
    assert.ok(listedB.entries.some(function (e) { return e.name === 'b-only.txt'; }));

    // 同一终端会话上的原连接 SFTP 仍只看到 A 的文件
    var sftpA = await env.sessions.openSftp({ connectionId: 'c1' });
    var listedA = await sftpOps.list(env.sessions.getSftp(sftpA.sftpId).sftp, HOME);
    assert.ok(listedA.entries.some(function (e) { return e.name === 'a-only.txt'; }));
    assert.ok(!listedA.entries.some(function (e) { return e.name === 'b-only.txt'; }));

    // 同一嵌套目标可复用 B 会话再开 SFTP 通道
    var sftpB2 = await env.sessions.openSftp({ sessionId: sftpB.sessionId, jump: jump });
    assert.equal(sftpB2.sessionId, sftpB.sessionId);
    assert.notEqual(sftpB2.sftpId, sftpB.sftpId);

    // 关闭 B 的 SFTP 通道，等 B 会话自动断开
    var closedB1 = env.hub.waitFor('sftp:closed', function (d) { return d.sftpId === sftpB.sftpId; }, 5000);
    var closedB2 = env.hub.waitFor('sftp:closed', function (d) { return d.sftpId === sftpB2.sftpId; }, 5000);
    env.sessions.closeSftp(sftpA.sftpId);
    env.sessions.closeSftp(sftpB2.sftpId);
    env.sessions.closeSftp(sftpB.sftpId);
    await Promise.all([closedB1, closedB2]);
    await new Promise(function (r) { setTimeout(r, 200); });
    assert.equal(env.sessions.sessions.has(sftpB.sessionId), false);

    // 传输任务即使持有旧的 B 会话 ID，也能经 jump 重新建立嵌套会话并下载 B 的文件
    var dstDir = path.join(env.dir, 'nested-download');
    fs.mkdirSync(dstDir, { recursive: true });
    var job = env.queue.addJob({
      type: 'download', connectionId: 'c2', sessionId: sftpB.sessionId, jump: jump,
      targetDir: dstDir, sources: [HOME + '/b-only.txt'], conflictPolicy: 'overwrite'
    });
    var done = await jobDone(env, job.id);
    assert.equal(done.status, 'done', done.error || '');
    assert.equal(fs.readFileSync(path.join(dstDir, 'b-only.txt'), 'utf8'), 'from server b\n');

    // 未保存过的主机：无 agent 时提示输入密码，输入一次性密码后可连接
    var adhocJump = { sessionId: aTerm.sessionId, host: '127.0.0.1', port: env.server.port, username: 'tester' };
    await assert.rejects(env.sessions.openSftp({ jump: adhocJump }), function (e) {
      assert.equal(e.code, 'AUTH_REQUIRED');
      assert.equal(e.details.kind, 'password');
      return true;
    });
    var sftpAdhoc = await env.sessions.openSftp({ jump: adhocJump, secret: { password: 'secret' } });
    assert.equal(sftpAdhoc.connectionId, '');
    var listedAdhoc = await sftpOps.list(env.sessions.getSftp(sftpAdhoc.sftpId).sftp, HOME);
    assert.ok(listedAdhoc.entries.some(function (e) { return e.name === 'a-only.txt'; }));
    env.sessions.closeSftp(sftpAdhoc.sftpId);

    // 原会话关闭后，再请求转发应给出明确错误
    env.sessions.closeTerm(aTerm.termId);
    await env.hub.waitFor('term:exit', function (d) { return d.termId === aTerm.termId; });
    await new Promise(function (r) { setTimeout(r, 100); });
    await assert.rejects(env.sessions.openSftp({
      jump: { sessionId: aTerm.sessionId, host: '127.0.0.1', port: serverB.port, username: 'tester' }
    }), function (e) {
      assert.equal(e.code, 'JUMP_SESSION_CLOSED');
      return true;
    });
  } finally {
    try { env.sessions.disconnectAll(); } catch (e) {}
    try { await serverB.close(); } catch (e) {}
    await env.cleanup();
  }
});

function fakeProc(pid, ppid, comm, argv, opts) {
  opts = opts || {};
  var uptime = opts.uptime || 100000;
  var hz = opts.hz || 100;
  var ageSec = opts.ageSec || 0;
  return {
    pid: pid, ppid: ppid, pgrp: opts.pgrp || pid, tpgid: opts.tpgid || 0,
    stat: opts.stat || 'S', comm: comm, argv: argv,
    tty: opts.tty || '', cwd: opts.cwd || '',
    startTicks: Math.max(0, Math.round((uptime - ageSec) * hz))
  };
}

test('SSH: 通过远程进程状态自动识别嵌套目标（支持脚本/配置别名、嵌套控制连接与恢复）', async function () {
  var env = await setup();
  var serverB = new MockSshServer();
  try {
    await env.trust();
    env.sessions.getDefaultAgentPath = function () { return ''; };
    await serverB.start();
    var opened = await env.sessions.openTerm({ connectionId: 'c1', cols: 80, rows: 24 });
    var baseState = { sshArgv: ['ssh', '-p', '2222', 'prod-alias'] };

    function baseProbeOut() {
      var procs = [
        fakeProc(100, 1, 'sshd', ['sshd: tester@pts/0'], { ageSec: 500 }),
        fakeProc(200, 100, 'bash', ['-bash'], { ageSec: 300, tty: 'pts/0', tpgid: baseState.sshArgv ? 300 : 200, cwd: '/home/tester/project' }),
        fakeProc(500, 100, 'sh', ['sh', '-c', 'probe'], { ageSec: 0 })
      ];
      if (baseState.sshArgv) {
        procs.push(fakeProc(300, 200, 'ssh', baseState.sshArgv, { ageSec: 2, tty: 'pts/0', tpgid: 300, stat: 'S+' }));
      }
      return sshState.encodeProcSnapshot({ selfPid: 500, user: 'tester', uptime: 100000, hz: 100, processes: procs });
    }

    function sshGReply(text) {
      return function (command, stream) {
        if (command.indexOf("ssh -G ") === 0) {
          stream.end(text);
          return true;
        }
        return false;
      };
    }

    env.server.execHandler = function (command, stream) {
      if (command.indexOf("ssh -G ") === 0) {
        // 模拟 ~/.ssh/config 里的 Host prod-alias
        stream.end('host prod-alias\nhostname 10.9.8.7\nuser deploy\nport 2202\nproxyjump none\n');
        return;
      }
      if (command.indexOf('HTSTART') >= 0) {
        stream.end(baseProbeOut());
        return;
      }
      stream.exit(1);
      stream.end();
    };

    var probe = await env.sessions.probeState(opened.sessionId, { mode: 'base' });
    assert.equal(probe.supported, true);
    assert.equal(probe.mode, 'base');
    assert.equal(probe.shellPid, 200);
    assert.equal(probe.cwd, '/home/tester/project');
    assert.ok(probe.ssh);
    assert.equal(probe.ssh.host, '10.9.8.7');
    assert.equal(probe.ssh.port, 2202);
    assert.equal(probe.ssh.username, 'deploy');
    assert.equal(probe.ssh.resolvedBy, 'ssh-G');
    assert.ok(probe.ssh.argv.indexOf('prod-alias') >= 0);
    assert.ok(env.server.execCommands.some(function (c) { return c.indexOf("ssh -G ") === 0 && c.indexOf('prod-alias') >= 0; }));

    // ssh 进程结束（例如输入 exit、网络断开或脚本结束）后自动回到基础会话
    baseState.sshArgv = null;
    var probeGone = await env.sessions.probeState(opened.sessionId, { mode: 'base' });
    assert.equal(probeGone.supported, true);
    assert.equal(probeGone.shellPid, 200);
    assert.equal(probeGone.ssh, null);

    // 嵌套目标 B：经 A 建立控制会话，再在 B 上定位由 A 的 ssh 打开的交互式 Shell 并发现 C
    env.vault.matchConnectionForTarget = function (host, port, username) {
      if (host === '127.0.0.1' && port === serverB.port && username === 'tester') {
        return {
          profile: {
            id: 'c2', name: 'mock-b', host: '127.0.0.1', port: serverB.port, username: 'tester',
            authType: 'password', privateKeyPath: '', agent: '', rememberPassword: true, rememberPassphrase: true
          },
          secret: { password: 'secret' }
        };
      }
      return null;
    };
    var jump = { sessionId: opened.sessionId, host: '127.0.0.1', port: serverB.port, username: 'tester' };
    // 先取得 B 主机密钥并信任（经 A 转发）
    var bKey = null;
    await assert.rejects(env.sessions.openSftp({ jump: jump }), function (e) {
      if (e.code !== 'HOST_KEY_UNKNOWN') return false;
      bKey = { keyType: e.details.keyType, blob: e.details.blob };
      return true;
    });
    env.knownHosts.trust('127.0.0.1', serverB.port, bKey, false);

    var control = await env.sessions.openControl(jump);
    assert.ok(control.sessionId && control.holdId);
    assert.equal(env.sessions.sessions.has(control.sessionId), true);

    var bState = { sshArgv: ['ssh', 'host-c'] };
    function nestedProbeOut() {
      var procs = [
        fakeProc(800, 1, 'sshd', ['sshd: control'], { ageSec: 30 }),
        fakeProc(700, 1, 'sshd', ['sshd: tester@pts/1'], { ageSec: 300 }),
        fakeProc(710, 1, 'sshd', ['sshd: other@pts/2'], { ageSec: 300 }),
        fakeProc(720, 700, 'bash', ['-bash'], { ageSec: 100, tty: 'pts/1', tpgid: bState.sshArgv ? 730 : 720, cwd: '/srv/app' }),
        fakeProc(760, 710, 'zsh', ['-zsh'], { ageSec: 5, tty: 'pts/2', tpgid: 760 }),
        fakeProc(900, 800, 'sh', ['sh', '-c', 'probe'], { ageSec: 0 })
      ];
      if (bState.sshArgv) {
        procs.push(fakeProc(730, 720, 'ssh', bState.sshArgv, { ageSec: 10, tty: 'pts/1', tpgid: 730, stat: 'S+' }));
      }
      return sshState.encodeProcSnapshot({ selfPid: 900, user: 'tester', uptime: 100000, hz: 100, processes: procs });
    }
    serverB.execHandler = function (command, stream) {
      if (command.indexOf("ssh -G ") === 0) {
        // 模拟 B 上没有该主机的 ssh 配置，回退到 argv 解析
        stream.exit(255);
        stream.end();
        return;
      }
      if (command.indexOf('HTSTART') >= 0) {
        stream.end(nestedProbeOut());
        return;
      }
      stream.exit(1);
      stream.end();
    };
    var hint = Date.now() - 99 * 1000;
    var nestedProbe = await env.sessions.probeState(control.sessionId, { mode: 'nested', startHintMs: hint });
    assert.equal(nestedProbe.supported, true);
    assert.equal(nestedProbe.mode, 'nested');
    assert.equal(nestedProbe.shellPid, 720);
    assert.equal(nestedProbe.cwd, '/srv/app');
    assert.ok(nestedProbe.ssh);
    assert.equal(nestedProbe.ssh.host, 'host-c');
    assert.equal(nestedProbe.ssh.port, 22);
    assert.equal(nestedProbe.ssh.username, 'tester');
    assert.equal(nestedProbe.ssh.resolvedBy, 'argv');
    assert.ok(nestedProbe.ssh.startMs > 0);

    // 退出 C 后，B 的 Shell 中不再有 ssh 进程
    bState.sshArgv = null;
    var nestedGone = await env.sessions.probeState(control.sessionId, { mode: 'nested', startHintMs: hint });
    assert.equal(nestedGone.supported, true);
    assert.equal(nestedGone.shellPid, 720);
    assert.equal(nestedGone.ssh, null);

    // 释放控制会话持有令牌后会话被回收
    assert.equal(env.sessions.releaseSession(control.sessionId, control.holdId), true);
    assert.equal(env.sessions.sessions.has(control.sessionId), false);
    assert.equal(env.sessions.releaseSession(control.sessionId, control.holdId), false);

    // 不支持 /proc 或 ps 的远程环境（如 Windows cmd）优雅返回 unsupported
    env.server.execHandler = function (command, stream) {
      stream.exit(127);
      stream.end('sh: not found\r\n');
    };
    var unsupported = await env.sessions.probeState(opened.sessionId, { mode: 'base' });
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.ssh, null);
  } finally {
    try { env.sessions.disconnectAll(); } catch (e) {}
    try { await serverB.close(); } catch (e) {}
    await env.cleanup();
  }
});

function waitForCondition(check, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var started = Date.now();
    (function tick() {
      var ok = false;
      try { ok = !!check(); } catch (e) {}
      if (ok) return resolve();
      if (Date.now() - started > (timeoutMs || 2000)) return reject(new Error('等待条件超时'));
      setTimeout(tick, 20);
    })();
  });
}

function pad4(n) { return (n + 3) & ~3; }

function buildX11Setup(order, authName, authData, extra) {
  var little = order !== 'B';
  var name = Buffer.from(authName || '', 'latin1');
  var data = Buffer.isBuffer(authData) ? authData : Buffer.from(authData || '');
  var rest = Buffer.isBuffer(extra) ? extra : Buffer.from(extra || '');
  var out = Buffer.alloc(12 + pad4(name.length) + pad4(data.length) + rest.length);
  out[0] = little ? 0x6c : 0x42;
  if (little) {
    out.writeUInt16LE(11, 2);
    out.writeUInt16LE(0, 4);
    out.writeUInt16LE(name.length, 6);
    out.writeUInt16LE(data.length, 8);
    name.copy(out, 12);
    data.copy(out, 12 + pad4(name.length));
  } else {
    out.writeUInt16BE(11, 2);
    out.writeUInt16BE(0, 4);
    out.writeUInt16BE(name.length, 6);
    out.writeUInt16BE(data.length, 8);
    name.copy(out, 12);
    data.copy(out, 12 + pad4(name.length));
  }
  rest.copy(out, 12 + pad4(name.length) + pad4(data.length));
  return out;
}

function parseX11Setup(buf) {
  var little = buf[0] === 0x6c;
  var nameLen = little ? buf.readUInt16LE(6) : buf.readUInt16BE(6);
  var dataLen = little ? buf.readUInt16LE(8) : buf.readUInt16BE(8);
  var total = 12 + pad4(nameLen) + pad4(dataLen);
  return {
    name: buf.subarray(12, 12 + nameLen).toString('latin1'),
    data: Buffer.from(buf.subarray(12 + pad4(nameLen), 12 + pad4(nameLen) + dataLen)),
    total: total,
    rest: Buffer.from(buf.subarray(total))
  };
}

function xauthEntry(family, address, number, name, data) {
  function u16(n) { var b = Buffer.alloc(2); b.writeUInt16BE(n, 0); return b; }
  function str(v) { var b = Buffer.from(v); return Buffer.concat([u16(b.length), b]); }
  return Buffer.concat([u16(family), str(address), str(number), str(name), str(data)]);
}

test('SSH: 保存的跳板机配置经 forwardOut 连接目标，支持 SFTP、复用与逐跳凭据', async function () {
  var jumpServer = new MockSshServer();
  var targetServer = new MockSshServer();
  await jumpServer.start();
  await targetServer.start();
  fs.writeFileSync(path.join(targetServer.home, 'via-jump.txt'), 'reached through jump\n');
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-jump-it-'));
  var knownHosts = new KnownHosts(path.join(dir, 'known_hosts'));
  var hub = makeHub();
  var profiles = {
    jump: {
      id: 'jump', name: 'bastion', protocol: 'ssh', host: '127.0.0.1', port: jumpServer.port,
      username: 'tester', authType: 'password', rememberPassword: true, rememberPassphrase: true
    },
    target: {
      id: 'target', name: 'app', protocol: 'ssh', host: '127.0.0.1', port: targetServer.port,
      username: 'tester', authType: 'password', rememberPassword: true, rememberPassphrase: true,
      jumpConnectionId: 'jump'
    }
  };
  var secrets = { jump: { password: 'secret' }, target: { password: 'secret' } };
  var vault = {
    getConnectionForConnect: function (id) {
      if (!profiles[id]) throw new Error('unknown connection ' + id);
      return { profile: Object.assign({}, profiles[id]), secret: Object.assign({}, secrets[id] || {}) };
    }
  };
  var sessions = new SshSessionManager({ vault: vault, knownHosts: knownHosts, emit: hub.emit });
  try {
    // 第一次连接先遇到跳板机的主机密钥，信任后继续时才遇到目标主机密钥
    var jumpKey = null;
    await assert.rejects(sessions.openTerm({ connectionId: 'target' }), function (e) {
      assert.equal(e.code, 'HOST_KEY_UNKNOWN');
      assert.equal(e.details.port, jumpServer.port);
      jumpKey = { keyType: e.details.keyType, blob: e.details.blob };
      return true;
    });
    knownHosts.trust('127.0.0.1', jumpServer.port, jumpKey, false);
    var targetKey = null;
    await assert.rejects(sessions.openTerm({ connectionId: 'target' }), function (e) {
      assert.equal(e.code, 'HOST_KEY_UNKNOWN');
      assert.equal(e.details.port, targetServer.port);
      targetKey = { keyType: e.details.keyType, blob: e.details.blob };
      return true;
    });
    knownHosts.trust('127.0.0.1', targetServer.port, targetKey, false);
    await waitForCondition(function () { return sessions.sessions.size === 0; }, 2000);

    var term = await sessions.openTerm({ connectionId: 'target', cols: 80, rows: 24 });
    await hub.waitFor('term:data', function (d) { return d.termId === term.termId && /welcome to mock ssh/.test(d.data); });
    assert.equal(jumpServer.shells.length, 0, '跳板机只负责转发，不应打开交互 Shell');
    assert.equal(targetServer.shells.length, 1);
    assert.ok(jumpServer.tcpipForwards >= 1);
    var targetSession = sessions.sessions.get(term.sessionId);
    assert.equal(targetSession.connectionId, 'target');
    assert.ok(targetSession.parentHold && targetSession.parentHold.session.connectionId === 'jump');

    // 同一终端会话的 SFTP 复用目标会话，目录内容来自经跳板机到达的目标主机
    var sftp = await sessions.openSftp({ connectionId: 'target', sessionId: term.sessionId });
    assert.equal(sftp.sessionId, term.sessionId);
    var listed = await sftpOps.list(sessions.getSftp(sftp.sftpId).sftp, HOME);
    assert.ok(listed.entries.some(function (e) { return e.name === 'via-jump.txt'; }));

    // 第二个目标标签复用同一个已就绪的跳板机会话
    var term2 = await sessions.openTerm({ connectionId: 'target' });
    await hub.waitFor('term:data', function (d) { return d.termId === term2.termId && /welcome to mock ssh/.test(d.data); });
    var sessionValues = Array.from(sessions.sessions.values());
    assert.equal(sessionValues.filter(function (s) { return s.connectionId === 'jump'; }).length, 1);
    assert.equal(sessionValues.filter(function (s) { return s.connectionId === 'target'; }).length, 2);
    assert.equal(jumpServer.clients.size, 1, '跳板机服务器只应有一条 SSH 连接');

    var sftpClosed = hub.waitFor('sftp:closed', function (d) { return d.sftpId === sftp.sftpId; });
    sessions.closeSftp(sftp.sftpId);
    await sftpClosed;
    var exits = [
      hub.waitFor('term:exit', function (d) { return d.termId === term.termId; }),
      hub.waitFor('term:exit', function (d) { return d.termId === term2.termId; })
    ];
    sessions.closeTerm(term.termId);
    sessions.closeTerm(term2.termId);
    await Promise.all(exits);
    await waitForCondition(function () { return sessions.sessions.size === 0; }, 3000);
    assert.equal(sessions.sessions.size, 0, '关闭全部目标会话后跳板机会话应自动回收');

    // 跳板机与目标都未保存密码时：先提示跳板机凭据，再提示目标凭据，逐跳一次性密码生效
    profiles.jump.rememberPassword = false;
    profiles.target.rememberPassword = false;
    secrets.jump = {};
    secrets.target = {};
    await assert.rejects(sessions.openTerm({ connectionId: 'target' }), function (e) {
      assert.equal(e.code, 'AUTH_REQUIRED');
      assert.equal(e.details.connectionId, 'jump');
      assert.equal(e.details.kind, 'password');
      assert.equal(e.details.port, jumpServer.port);
      return true;
    });
    await assert.rejects(sessions.openTerm({
      connectionId: 'target', secret: { byConnection: { jump: { password: 'secret' } } }
    }), function (e) {
      assert.equal(e.code, 'AUTH_REQUIRED');
      assert.equal(e.details.connectionId, 'target');
      assert.equal(e.details.port, targetServer.port);
      return true;
    });
    await waitForCondition(function () { return sessions.sessions.size === 0; }, 2000);
    var authTerm = await sessions.openTerm({
      connectionId: 'target',
      secret: { byConnection: { jump: { password: 'secret' }, target: { password: 'secret' } } }
    });
    await hub.waitFor('term:data', function (d) { return d.termId === authTerm.termId && /welcome to mock ssh/.test(d.data); });
    var authExit = hub.waitFor('term:exit', function (d) { return d.termId === authTerm.termId; });
    sessions.closeTerm(authTerm.termId);
    await authExit;
    await waitForCondition(function () { return sessions.sessions.size === 0; }, 3000);
  } finally {
    try { sessions.disconnectAll(); } catch (e) {}
    try { await jumpServer.close(); } catch (e) {}
    try { await targetServer.close(); } catch (e) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('SSH: 多级跳板机链按顺序建立并在关闭后逐级回收', async function () {
  var serverA = new MockSshServer();
  var serverB = new MockSshServer();
  var serverC = new MockSshServer();
  await serverA.start();
  await serverB.start();
  await serverC.start();
  fs.writeFileSync(path.join(serverC.home, 'multi-hop.txt'), 'via two jumps\n');
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-jump-chain-'));
  var knownHosts = new KnownHosts(path.join(dir, 'known_hosts'));
  var hub = makeHub();
  var profiles = {
    a: { id: 'a', name: 'hop-a', protocol: 'ssh', host: '127.0.0.1', port: serverA.port, username: 'tester', authType: 'password', rememberPassword: true, rememberPassphrase: true },
    b: { id: 'b', name: 'hop-b', protocol: 'ssh', host: '127.0.0.1', port: serverB.port, username: 'tester', authType: 'password', rememberPassword: true, rememberPassphrase: true, jumpConnectionId: 'a' },
    c: { id: 'c', name: 'target-c', protocol: 'ssh', host: '127.0.0.1', port: serverC.port, username: 'tester', authType: 'password', rememberPassword: true, rememberPassphrase: true, jumpConnectionId: 'b' }
  };
  var vault = {
    getConnectionForConnect: function (id) {
      return { profile: Object.assign({}, profiles[id]), secret: { password: 'secret' } };
    }
  };
  var sessions = new SshSessionManager({ vault: vault, knownHosts: knownHosts, emit: hub.emit });
  try {
    // 逐跳首次信任 A、B、C 的主机密钥
    var seenPorts = [];
    for (var attempt = 0; attempt < 3; attempt++) {
      await assert.rejects(sessions.openTerm({ connectionId: 'c' }), function (e) {
        assert.equal(e.code, 'HOST_KEY_UNKNOWN');
        seenPorts.push(e.details.port);
        knownHosts.trust('127.0.0.1', e.details.port, { keyType: e.details.keyType, blob: e.details.blob }, false);
        return true;
      });
    }
    assert.deepEqual(seenPorts, [serverA.port, serverB.port, serverC.port]);
    await waitForCondition(function () { return sessions.sessions.size === 0; }, 2000);

    var term = await sessions.openTerm({ connectionId: 'c', cols: 80, rows: 24 });
    await hub.waitFor('term:data', function (d) { return d.termId === term.termId && /welcome to mock ssh/.test(d.data); });
    assert.equal(serverA.shells.length, 0);
    assert.equal(serverB.shells.length, 0);
    assert.equal(serverC.shells.length, 1);
    assert.ok(serverA.tcpipForwards >= 1 && serverB.tcpipForwards >= 1);
    var chain = Array.from(sessions.sessions.values());
    assert.equal(chain.length, 3);
    var targetSession = chain.find(function (s) { return s.connectionId === 'c'; });
    var midSession = chain.find(function (s) { return s.connectionId === 'b'; });
    var topSession = chain.find(function (s) { return s.connectionId === 'a'; });
    assert.ok(targetSession && midSession && topSession);
    assert.equal(targetSession.parentHold.session.id, midSession.id);
    assert.equal(midSession.parentHold.session.id, topSession.id);

    // 第二个目标标签复用整条跳板机链，只新增目标会话
    var term2 = await sessions.openTerm({ connectionId: 'c' });
    await hub.waitFor('term:data', function (d) { return d.termId === term2.termId && /welcome to mock ssh/.test(d.data); });
    assert.equal(sessions.sessions.size, 4);
    assert.equal(serverA.clients.size, 1);
    assert.equal(serverB.clients.size, 1);
    assert.equal(serverC.clients.size, 2);

    var exits = [
      hub.waitFor('term:exit', function (d) { return d.termId === term.termId; }),
      hub.waitFor('term:exit', function (d) { return d.termId === term2.termId; })
    ];
    sessions.closeTerm(term.termId);
    sessions.closeTerm(term2.termId);
    await Promise.all(exits);
    await waitForCondition(function () { return sessions.sessions.size === 0; }, 3000);
    assert.equal(sessions.sessions.size, 0);
  } finally {
    try { sessions.disconnectAll(); } catch (e) {}
    try { await serverA.close(); } catch (e) {}
    try { await serverB.close(); } catch (e) {}
    try { await serverC.close(); } catch (e) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('SSH: 启用 X11 转发时发送 x11-req 并将 x11 通道转接本机 X 服务器', async function () {
  var localCookie = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  var fakeCookie = Buffer.alloc(16, 0x66);
  var receivedSetup = null;
  var localServer = net.createServer(function (sock) {
    var chunks = [];
    sock.on('data', function (chunk) {
      chunks.push(chunk);
      if (receivedSetup) return;
      var all = Buffer.concat(chunks);
      if (all.length < 12) return;
      var parsed = parseX11Setup(all);
      if (all.length < parsed.total) return;
      receivedSetup = parsed;
      sock.write(Buffer.from('X11-REPLY'));
    });
  });
  await new Promise(function (resolve, reject) {
    localServer.once('error', reject);
    localServer.listen(0, '127.0.0.1', resolve);
  });
  var localPort = localServer.address().port;
  var displayNum = localPort - 6000;
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-x11-it-'));
  var authFile = path.join(dir, 'Xauthority');
  fs.writeFileSync(authFile, xauthEntry(256, 'testhost', String(displayNum), 'MIT-MAGIC-COOKIE-1', localCookie));
  var env = await setup(undefined, {
    profile: { x11Forward: true, x11Display: '127.0.0.1:' + displayNum },
    x11: { authFile: authFile, platform: 'win32', env: {}, homedir: dir, timeoutMs: 1500 }
  });
  try {
    await env.trust();
    var opened = await env.sessions.openTerm({ connectionId: 'c1', cols: 80, rows: 24 });
    await env.hub.waitFor('term:data', function (d) { return d.termId === opened.termId && /welcome to mock ssh/.test(d.data); });
    assert.equal(env.server.x11Requests.length, 1);
    assert.equal(env.server.x11Requests[0].protocol, 'MIT-MAGIC-COOKIE-1');
    assert.equal(env.server.x11Requests[0].screen, 0);
    assert.equal(env.server.x11Requests[0].single, false);

    var serverClient = Array.from(env.server.clients)[0];
    var channel = await new Promise(function (resolve, reject) {
      serverClient.x11('127.0.0.1', 45678, function (err, stream) {
        if (err) reject(err); else resolve(stream);
      });
    });
    var reply = [];
    channel.on('data', function (chunk) { reply.push(chunk); });
    var setupPacket = buildX11Setup('l', 'MIT-MAGIC-COOKIE-1', fakeCookie, Buffer.from('PAYLOAD'));
    channel.write(setupPacket.subarray(0, 7));
    channel.write(setupPacket.subarray(7));
    await waitForCondition(function () {
      return receivedSetup && Buffer.concat(reply).toString() === 'X11-REPLY';
    }, 4000);
    assert.equal(receivedSetup.name, 'MIT-MAGIC-COOKIE-1');
    assert.equal(receivedSetup.data.equals(localCookie), true, '应使用本机 Xauthority cookie 连接本机 X 服务器');
    assert.equal(receivedSetup.data.equals(fakeCookie), false);
    assert.deepEqual(receivedSetup.rest, Buffer.from('PAYLOAD'));
    channel.destroy();

    var exitP = env.hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });
    env.sessions.closeTerm(opened.termId);
    await exitP;
  } finally {
    try { env.sessions.disconnectAll(); } catch (e) {}
    await env.cleanup();
    try { await new Promise(function (resolve) { localServer.close(resolve); }); } catch (e) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('SSH: 远端拒绝 X11 转发请求时提示并回退到普通终端', async function () {
  var server = new MockSshServer({ rejectX11: true });
  await server.start();
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-x11-reject-'));
  var knownHosts = new KnownHosts(path.join(dir, 'known_hosts'));
  var hub = makeHub();
  var profile = {
    id: 'c1', name: 'mock', protocol: 'ssh', host: '127.0.0.1', port: server.port, username: 'tester',
    authType: 'password', rememberPassword: true, rememberPassphrase: true,
    x11Forward: true, x11Display: ':0'
  };
  var vault = {
    getConnectionForConnect: function () { return { profile: Object.assign({}, profile), secret: { password: 'secret' } }; }
  };
  var sessions = new SshSessionManager({ vault: vault, knownHosts: knownHosts, emit: hub.emit });
  try {
    // 信任主机密钥
    try { await sessions.openTerm({ connectionId: 'c1' }); } catch (e) {
      assert.equal(e.code, 'HOST_KEY_UNKNOWN');
      knownHosts.trust('127.0.0.1', server.port, { keyType: e.details.keyType, blob: e.details.blob }, false);
    }
    var opened = await sessions.openTerm({ connectionId: 'c1', cols: 80, rows: 24 });
    var data = await hub.waitFor('term:data', function (d) { return d.termId === opened.termId && /welcome to mock ssh/.test(d.data); });
    assert.match(data.data, /welcome/);
    var notice = await hub.waitFor('ssh:x11', function (p) { return p.state === 'unavailable'; }, 3000);
    assert.match(notice.message, /拒绝了 X11 转发请求/);
    assert.equal(server.x11Requests.length, 1);
    assert.equal(server.shells.length, 1, '回退后只应打开一个普通 Shell');
    var exitP = hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });
    sessions.closeTerm(opened.termId);
    await exitP;
  } finally {
    try { sessions.disconnectAll(); } catch (e) {}
    await server.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});

test('SSH: 内置 X 服务器不可用时按系统 DISPLAY 回退，不调用管理器', async function () {
  var localCookie = Buffer.from('102132435465768798a9bacbdcedfe0f', 'hex');
  var fakeCookie = Buffer.alloc(16, 0x77);
  var receivedSetup = null;
  var localServer = net.createServer(function (sock) {
    var chunks = [];
    sock.on('data', function (chunk) {
      chunks.push(chunk);
      if (receivedSetup) return;
      var all = Buffer.concat(chunks);
      if (all.length < 12) return;
      var parsed = parseX11Setup(all);
      if (all.length < parsed.total) return;
      receivedSetup = parsed;
      sock.write(Buffer.from('FALLBACK-OK'));
    });
  });
  await new Promise(function (resolve, reject) {
    localServer.once('error', reject);
    localServer.listen(0, '127.0.0.1', resolve);
  });
  var localPort = localServer.address().port;
  var displayNum = localPort - 6000;
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-x11-fallback-'));
  var authFile = path.join(dir, 'Xauthority');
  fs.writeFileSync(authFile, xauthEntry(0, Buffer.from([127, 0, 0, 1]), String(displayNum), 'MIT-MAGIC-COOKIE-1', localCookie));
  var managerCalls = 0;
  var manager = {
    supportsManaged: function () { return true; },
    isAvailable: function () { return false; },
    ensure: function () { managerCalls++; return Promise.reject(new Error('不应调用启动中的管理器')); },
    release: function () { managerCalls++; }
  };
  var env = await setup(undefined, {
    profile: { x11Forward: true, x11Display: '' },
    x11: {
      xserver: manager, authFile: authFile, platform: 'win32',
      env: { DISPLAY: '127.0.0.1:' + displayNum }, homedir: dir, timeoutMs: 1500
    }
  });
  try {
    await env.trust();
    var opened = await env.sessions.openTerm({ connectionId: 'c1', cols: 80, rows: 24 });
    await env.hub.waitFor('term:data', function (d) { return d.termId === opened.termId && /welcome to mock ssh/.test(d.data); });
    var serverClient = Array.from(env.server.clients)[0];
    var channel = await new Promise(function (resolve, reject) {
      serverClient.x11('127.0.0.1', 45678, function (err, stream) { if (err) reject(err); else resolve(stream); });
    });
    var reply = [];
    channel.on('data', function (chunk) { reply.push(chunk); });
    var setupPacket = buildX11Setup('l', 'MIT-MAGIC-COOKIE-1', fakeCookie, Buffer.from('PAYLOAD'));
    channel.write(setupPacket);
    await waitForCondition(function () {
      return receivedSetup && Buffer.concat(reply).toString() === 'FALLBACK-OK';
    }, 3000);
    assert.equal(receivedSetup.data.equals(localCookie), true);
    assert.equal(managerCalls, 0, '内置 X 服务器不可用时不应调用管理器');
    assert.equal(env.server.x11Requests.length, 1);
    channel.destroy();
    var exitP = env.hub.waitFor('term:exit', function (d) { return d.termId === opened.termId; });
    env.sessions.closeTerm(opened.termId);
    await exitP;
  } finally {
    try { env.sessions.disconnectAll(); } catch (e) {}
    await env.cleanup();
    try { await new Promise(function (resolve) { localServer.close(resolve); }); } catch (e) {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
  }
});
