'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vault } = require('../module/vault');
const core = require('../module/vault_core');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-vault-test-'));
}

function fakeSafeStorage(available) {
  return {
    available: available,
    isEncryptionAvailable: function () { return available; },
    encryptString: function (str) { return Buffer.from('SAFE::' + str, 'utf8'); },
    decryptString: function (buf) {
      var s = Buffer.from(buf).toString('utf8');
      if (s.indexOf('SAFE::') !== 0) throw new Error('bad safe storage data');
      return s.slice(6);
    },
    getSelectedStorageBackend: function () { return 'gnome_libsecret'; }
  };
}

function newVault(dir, opts) {
  opts = opts || {};
  return new Vault({
    file: path.join(dir, 'vault.json'),
    safeStorage: opts.safeStorage !== undefined ? opts.safeStorage : fakeSafeStorage(true),
    platform: opts.platform || 'win32',
    getMaterial: opts.getMaterial || function () { return 'device-material-A'; },
    scrypt: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }
  });
}

test('vault: 自动解锁、加密保存凭据、启动解密', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  var st = await v.init();
  assert.equal(st.locked, false);
  assert.equal(st.unlockMode, 'safe_storage');

  var saved = v.upsertConnection({
    name: 'prod', host: '10.0.0.5', port: 2222, username: 'root',
    authType: 'password', rememberPassword: true
  }, { password: 'super-secret-password' });
  assert.equal(saved.hasPassword, true);
  assert.equal(saved.password, undefined);

  var raw = fs.readFileSync(path.join(dir, 'vault.json'), 'utf8');
  assert.equal(raw.includes('super-secret-password'), false, '明文密码不能出现在保险库文件中');
  assert.equal(raw.includes('10.0.0.5'), false, '连接信息应保存在加密载荷中');

  // 重新启动：自动解锁并解密
  var v2 = newVault(dir);
  var st2 = await v2.init();
  assert.equal(st2.locked, false);
  var listed = v2.listConnections();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hasPassword, true);
  var conn = v2.getConnectionForConnect(listed[0].id);
  assert.equal(conn.secret.password, 'super-secret-password');
  assert.equal(conn.profile.host, '10.0.0.5');
  assert.equal(conn.profile.port, 2222);
});

test('vault: 设主密码后必须输入主密码，锁定后不能自动解锁', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var c = v.upsertConnection({ host: 'example.com', username: 'alice', authType: 'password' }, { password: 'pw1' });
  await assert.rejects(v.setMasterPassword('', 'short'), /至少需要 8/);

  var st = await v.setMasterPassword('', 'correct horse battery');
  assert.equal(st.hasMaster, true);
  assert.equal(st.unlockMode, 'master');
  assert.deepEqual(Object.keys(v._readFile().wraps), ['master']);

  // 重启
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, true);
  assert.equal(s2.hasMaster, true);
  assert.equal(s2.canAutoUnlock, false);
  var autoOk = await v2.unlockAuto();
  assert.equal(autoOk, false);
  assert.throws(function () { v2.listConnections(); }, /锁定/);

  await assert.rejects(v2.unlockWithMaster('wrong password'), /主密码不正确/);
  var s3 = await v2.unlockWithMaster('correct horse battery');
  assert.equal(s3.locked, false);
  assert.equal(v2.getConnectionForConnect(c.id).secret.password, 'pw1');

  // 修改主密码
  await assert.rejects(v2.setMasterPassword('wrong', 'another password'), /当前主密码不正确/);
  await v2.setMasterPassword('correct horse battery', 'another password');
  v2.lock();

  var v3 = newVault(dir);
  assert.equal((await v3.init()).locked, true);
  await assert.rejects(v3.unlockWithMaster('correct horse battery'), /主密码不正确/);
  await v3.unlockWithMaster('another password');
  assert.equal(v3.listConnections().length, 1);
});

test('vault: 设置主密码后移除旧自动解锁备份并轮换 DEK', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var c = v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'pw-before-master' });
  var file = path.join(dir, 'vault.json');
  var oldDek = Buffer.from(v.dek);
  assert.equal(fs.existsSync(file + '.bak'), true);
  var legacyAutoBackup = fs.readFileSync(file + '.bak', 'utf8');

  await v.setMasterPassword('', 'master-pass-1');
  assert.equal(fs.existsSync(file + '.bak'), false, '设置主密码后不能保留可自动解锁的旧备份');
  var doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(doc.wraps), ['master']);
  assert.equal(fs.readFileSync(file, 'utf8').includes('pw-before-master'), false);
  // 旧 DEK 无法解密新载荷
  assert.throws(function () { core.decryptPayload(oldDek, doc.payload); });

  // 模拟旧版本残留的自动解锁备份：启动时应清理
  fs.writeFileSync(file + '.bak', legacyAutoBackup);
  v.lock();
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, true);
  assert.equal(fs.existsSync(file + '.bak'), false, '启动时应清理残留的自动解锁备份');
  assert.equal(await v2.unlockAuto(), false);
  await v2.unlockWithMaster('master-pass-1');
  assert.equal(v2.getConnectionForConnect(c.id).secret.password, 'pw-before-master');

  // 普通保存生成的 .bak 同样是加密载荷
  v2.upsertConnection({ host: 'h2', username: 'u2', authType: 'password' }, { password: 'second-secret' });
  assert.equal(fs.existsSync(file + '.bak'), true);
  var bakRaw = fs.readFileSync(file + '.bak', 'utf8');
  assert.equal(bakRaw.includes('pw-before-master'), false);
  assert.equal(bakRaw.includes('second-secret'), false);
});

test('vault: 修改或移除主密码会轮换 DEK 且不保留旧包装备份', async function () {
  var dir = tmpDir();
  var file = path.join(dir, 'vault.json');
  var v = newVault(dir);
  await v.init();
  v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'secret' });
  await v.setMasterPassword('', 'master-pass-1');

  var dek1 = Buffer.from(v.dek);
  await v.setMasterPassword('master-pass-1', 'master-pass-2');
  assert.equal(v.dek.equals(dek1), false);
  var doc2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.throws(function () { core.decryptPayload(dek1, doc2.payload); });
  assert.equal(fs.existsSync(file + '.bak'), false);

  var dek2 = Buffer.from(v.dek);
  var st = await v.removeMasterPassword('master-pass-2');
  assert.equal(st.hasMaster, false);
  assert.equal(v.dek.equals(dek2), false);
  var doc3 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.throws(function () { core.decryptPayload(dek2, doc3.payload); });
  assert.equal(fs.existsSync(file + '.bak'), false);
  assert.deepEqual(Object.keys(doc3.wraps), ['auto']);

  v.lock();
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, false);
  assert.equal(v2.getConnectionForConnect(v2.listConnections()[0].id).secret.password, 'secret');
});

test('vault: 主密码至少 8 位，空凭据与清除语义', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  await assert.rejects(v.setMasterPassword('', '1234567'), /至少需要 8/);
  var c = v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'abc' });
  assert.equal(c.hasPassword, true);
  // 留空（未传 password 字段）保持原密码
  c = v.upsertConnection(Object.assign({}, c), {});
  assert.equal(c.hasPassword, true);
  // 显式 null 清除
  c = v.upsertConnection(Object.assign({}, c), { password: null });
  assert.equal(c.hasPassword, false);
  // 不保存密码
  c = v.upsertConnection(Object.assign({}, c, { rememberPassword: false }), { password: 'should-not-save' });
  assert.equal(c.hasPassword, false);
  assert.equal(v.getConnectionForConnect(c.id).secret.password, undefined);
  // 切换认证方式清除不相关凭据
  var k = v.upsertConnection({ host: 'h', username: 'u', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { passphrase: 'pp' });
  assert.equal(k.hasPassphrase, true);
  assert.equal(k.hasPassword, false);
  k = v.upsertConnection(Object.assign({}, k, { authType: 'agent' }), {});
  assert.equal(k.hasPassphrase, false);
});

test('vault: 移除主密码恢复自动解锁，错误当前密码被拒绝', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'p' });
  await v.setMasterPassword('', 'master-pass-1');
  await assert.rejects(v.removeMasterPassword('bad-pass'), /当前主密码不正确/);
  var st = await v.removeMasterPassword('master-pass-1');
  assert.equal(st.hasMaster, false);
  assert.equal(st.unlockMode, 'safe_storage');
  v.lock();
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, false);
  assert.equal(v2.listConnections().length, 1);
});

test('vault: 无系统安全存储时回退设备绑定，设备变化后自动解锁失败', async function () {
  var dir = tmpDir();
  var material = 'device-A';
  var v = newVault(dir, { safeStorage: fakeSafeStorage(false), getMaterial: function () { return material; } });
  var st = await v.init();
  assert.equal(st.unlockMode, 'device');
  assert.equal(st.autoModes.indexOf('safeStorage'), -1);
  v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'pw-device' });
  v.lock();

  var v2 = newVault(dir, { safeStorage: fakeSafeStorage(false), getMaterial: function () { return material; } });
  var s2 = await v2.init();
  assert.equal(s2.locked, false);
  assert.equal(v2.unlockMode, 'device');
  assert.equal(v2.listConnections().length, 1);

  v2.lock();
  var v3 = newVault(dir, { safeStorage: fakeSafeStorage(false), getMaterial: function () { return 'device-B'; } });
  var s3 = await v3.init();
  assert.equal(s3.locked, true);
  assert.equal(s3.canAutoUnlock, true);
  assert.equal(await v3.unlockAuto(), false);
  assert.equal((await v3.status()).locked, true);
});

test('vault: 单连接保存支持共用其他主机密码并拒绝无效来源', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var base = v.upsertConnection({ name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'shared-pw' });
  var child = v.upsertConnection({ name: 'child', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.equal(child.passwordFrom, base.id);
  assert.equal(child.hasPassword, true);
  assert.equal(v.getConnectionForConnect(child.id).secret.password, 'shared-pw');

  // 来源修改密码后自动同步
  v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'new-shared-pw' });
  assert.equal(v.getConnectionForConnect(child.id).secret.password, 'new-shared-pw');

  // 解除共用后不再拥有来源密码
  var unlinked = v.upsertConnection({ id: child.id, name: 'child', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: '' }, {});
  assert.equal(unlinked.passwordFrom, '');
  assert.equal(unlinked.hasPassword, false);

  // 不存在的来源、非密码认证来源与循环引用均被拒绝
  assert.throws(function () {
    v.upsertConnection({ host: 'h', username: 'u', authType: 'password', passwordFrom: 'missing-id' }, {});
  }, /密码来源连接不存在/);
  var keyConn = v.upsertConnection({ host: 'k', username: 'u', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, {});
  assert.throws(function () {
    v.upsertConnection({ host: 'h2', username: 'u', authType: 'password', passwordFrom: keyConn.id }, {});
  }, /只能共用密码认证/);
  var linked = v.upsertConnection({ name: 'linked', host: '10.0.0.3', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.throws(function () {
    v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password', passwordFrom: linked.id }, {});
  }, /循环引用/);
});

test('vault: 锁定后错误主密码被拒绝且保持锁定，不提供重置接口', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'p' });
  await v.setMasterPassword('', 'master-pass-1');
  v.lock();
  var v2 = newVault(dir);
  await v2.init();
  await assert.rejects(v2.unlockWithMaster('totally-wrong'), /主密码不正确/);
  var st = await v2.status();
  assert.equal(st.locked, true);
  assert.equal(st.canReset, undefined);
  assert.equal(typeof v2.reset, 'undefined');
  assert.throws(function () { v2.listConnections(); }, /保险库已锁定/);
});

test('vault: 载荷被篡改时 GCM 校验失败', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  await v.setMasterPassword('', 'master-pass-1');
  v.lock();
  var file = path.join(dir, 'vault.json');
  var doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  var buf = Buffer.from(doc.payload.data, 'base64');
  buf[0] = buf[0] ^ 0xff;
  doc.payload.data = buf.toString('base64');
  fs.writeFileSync(file, JSON.stringify(doc));
  var v2 = newVault(dir);
  await v2.init();
  await assert.rejects(v2.unlockWithMaster('master-pass-1'), /解密失败/);
});

test('vault: 同一连接重复保存不会产生重复项，认证变更清理旧凭据', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var a = v.upsertConnection({ host: 'a.com', username: 'u', authType: 'password' }, { password: 'p1' });
  var b = v.upsertConnection({ id: a.id, host: 'b.com', username: 'u2', authType: 'password' }, {});
  assert.equal(v.listConnections().length, 1);
  assert.equal(b.id, a.id);
  assert.equal(v.getConnectionForConnect(a.id).secret.password, 'p1');
  assert.equal(v.getConnectionForConnect(a.id).profile.host, 'b.com');
  assert.throws(function () { v.upsertConnection({ host: 'bad host', username: 'u' }, {}); }, /非法字符/);
  assert.throws(function () { v.upsertConnection({ host: '-oProxyCommand=x', username: 'u' }, {}); }, /不能以 - 开头/);
});

test('vault: 按主机/端口/用户名匹配已保存连接以复用嵌套 SSH 凭据', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var src = v.upsertConnection({ name: '密码源', host: '10.0.0.9', port: 22, username: 'root', authType: 'password' }, { password: 'shared-pw' });
  var bRoot = v.upsertConnection({ name: 'B-root', host: '10.0.0.5', port: 22, username: 'root', authType: 'password', passwordFrom: src.id }, {});
  var bAdmin = v.upsertConnection({ name: 'B-admin', host: '10.0.0.5', port: 22, username: 'admin', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { passphrase: 'pp' });

  // 用户名精确匹配优先，并解析“密码同”
  var exact = v.matchConnectionForTarget('10.0.0.5', 22, 'root');
  assert.equal(exact.profile.id, bRoot.id);
  assert.equal(exact.secret.password, 'shared-pw');
  // 同主机不同用户名命中各自连接的认证材料
  var admin = v.matchConnectionForTarget('10.0.0.5', 22, 'admin');
  assert.equal(admin.profile.id, bAdmin.id);
  assert.equal(admin.secret.passphrase, 'pp');
  // 同主机同端口但没有同名用户时回退到该主机的一个已保存连接
  var other = v.matchConnectionForTarget('10.0.0.5', 22, 'someone');
  assert.equal(other.profile.id, bRoot.id);
  // 端口或主机不匹配时返回 null
  assert.equal(v.matchConnectionForTarget('10.0.0.5', 2222, 'root'), null);
  assert.equal(v.matchConnectionForTarget('10.0.0.6', 22, 'root'), null);
  // 大小写与方括号归一化
  var upper = v.matchConnectionForTarget(' 10.0.0.5 ', '22', 'root');
  assert.equal(upper.profile.id, bRoot.id);
});
