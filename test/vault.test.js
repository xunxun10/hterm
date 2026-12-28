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
  assert.equal(raw.includes('super-secret-password'), false, '明文密码不能出现在保险箱文件中');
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

test('vault: 设主密码后仅保险箱连接需要主密码，启动时按需解锁', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var normal = v.upsertConnection({ name: 'normal', host: 'normal.example.com', username: 'alice', authType: 'password' }, { password: 'normal-pw' });
  var vaulted = v.upsertConnection({ name: 'vaulted', host: 'vault.example.com', username: 'bob', authType: 'password', inVault: true }, { password: 'vault-pw' });
  assert.equal(normal.inVault, false);
  assert.equal(normal.requiresVault, false);
  assert.equal(vaulted.inVault, true);
  assert.equal(vaulted.requiresVault, true);

  await assert.rejects(v.setMasterPassword('', 'short'), /至少需要 8/);
  var st = await v.setMasterPassword('', 'correct horse battery');
  assert.equal(st.hasMaster, true);
  assert.equal(st.unlockMode, 'master');
  assert.equal(st.vaultLocked, false);
  var doc = v._readFile();
  assert.deepEqual(Object.keys(doc.normal.wraps), ['auto']);
  assert.deepEqual(Object.keys(doc.vault.wraps), ['master']);

  // 重启：普通区自动解锁，保险箱保持锁定
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, false);
  assert.equal(s2.vaultLocked, true);
  assert.equal(s2.hasMaster, true);
  assert.equal(s2.canAutoUnlock, false);
  assert.equal(await v2.unlockAuto(), false);
  assert.equal(v2.listConnections().length, 2);
  assert.equal(v2.connectionRequiresVault(normal.id), false);
  assert.equal(v2.connectionRequiresVault(vaulted.id), true, '保险箱锁定时仍可判断连接是否依赖保险箱');
  assert.equal(v2.getConnectionForConnect(normal.id).secret.password, 'normal-pw');
  assert.throws(function () { v2.getConnectionForConnect(vaulted.id); }, /保险箱已锁定/);

  await assert.rejects(v2.unlockWithMaster('wrong password'), /主密码不正确/);
  var s3 = await v2.unlockWithMaster('correct horse battery');
  assert.equal(s3.vaultLocked, false);
  assert.equal(v2.getConnectionForConnect(vaulted.id).secret.password, 'vault-pw');

  // 修改主密码
  await assert.rejects(v2.setMasterPassword('wrong', 'another password'), /当前主密码不正确/);
  await v2.setMasterPassword('correct horse battery', 'another password');
  v2.lock();

  var v3 = newVault(dir);
  var s4 = await v3.init();
  assert.equal(s4.locked, false);
  assert.equal(s4.vaultLocked, true);
  await assert.rejects(v3.unlockWithMaster('correct horse battery'), /主密码不正确/);
  await v3.unlockWithMaster('another password');
  assert.equal(v3.listConnections().length, 2);
  assert.equal(v3.getConnectionForConnect(vaulted.id).secret.password, 'vault-pw');
  assert.equal(v3.getConnectionForConnect(normal.id).secret.password, 'normal-pw');
});

test('vault: 设置主密码后轮换保险箱 DEK 且不误删 .bak 备份', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var c = v.upsertConnection({ host: 'h', username: 'u', authType: 'password', inVault: true }, { password: 'pw-before-master' });
  var file = path.join(dir, 'vault.json');
  var oldDek = Buffer.from(v.vaultDek);
  assert.equal(fs.existsSync(file + '.bak'), false, '正常保存后不保留旧备份');
  var legacyAutoBackup = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file + '.bak', legacyAutoBackup);

  await v.setMasterPassword('', 'master-pass-1');
  assert.equal(fs.existsSync(file + '.bak'), true, '不应自动删除用户创建的 .bak 备份');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), legacyAutoBackup);
  var doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(doc.normal.wraps), ['auto']);
  assert.deepEqual(Object.keys(doc.vault.wraps), ['master']);
  assert.equal(fs.readFileSync(file, 'utf8').includes('pw-before-master'), false);
  // 旧保险箱 DEK 无法解密新载荷
  assert.throws(function () { core.decryptPayload(oldDek, doc.vault.payload); });
  // 普通区载荷不包含保险箱密码
  var normalPayload = core.decryptPayload(v.normalDek, doc.normal.payload);
  assert.deepEqual(normalPayload.secrets, {});

  // 重启时同样不删除用户备份
  v.lock();
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, false);
  assert.equal(s2.vaultLocked, true);
  assert.equal(fs.existsSync(file + '.bak'), true, '启动时不应自动删除用户备份');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), legacyAutoBackup);
  assert.equal(await v2.unlockAuto(), false);
  await v2.unlockWithMaster('master-pass-1');
  assert.equal(v2.getConnectionForConnect(c.id).secret.password, 'pw-before-master');

  // 普通保存也不改动已有 .bak 备份，且当前文件不包含明文密码
  v2.upsertConnection({ host: 'h2', username: 'u2', authType: 'password' }, { password: 'second-secret' });
  assert.equal(fs.existsSync(file + '.bak'), true);
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), legacyAutoBackup);
  assert.equal(fs.readFileSync(file, 'utf8').includes('second-secret'), false);
});

test('vault: 自动解锁模式下保存不生成 .bak 且不误删用户备份', async function () {
  var dir = tmpDir();
  var file = path.join(dir, 'vault.json');
  var v = newVault(dir);
  await v.init();
  assert.equal(fs.existsSync(file + '.bak'), false);
  v.upsertConnection({ host: 'h', username: 'u', authType: 'password' }, { password: 'secret-1' });
  assert.equal(fs.existsSync(file + '.bak'), false, '保存成功后不应保留 .bak');

  // 用户自行创建的备份应原样保留
  var userBackup = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file + '.bak', userBackup);
  var v2 = newVault(dir);
  await v2.init();
  assert.equal(fs.existsSync(file + '.bak'), true, '启动时不应误删用户备份');
  assert.equal(fs.readFileSync(file + '.bak', 'utf8'), userBackup);
  assert.equal(v2.getConnectionForConnect(v2.listConnections()[0].id).secret.password, 'secret-1');
});

test('vault: 修改或移除主密码会轮换保险箱 DEK 且不保留旧包装备份', async function () {
  var dir = tmpDir();
  var file = path.join(dir, 'vault.json');
  var v = newVault(dir);
  await v.init();
  v.upsertConnection({ host: 'h', username: 'u', authType: 'password', inVault: true }, { password: 'secret' });
  await v.setMasterPassword('', 'master-pass-1');

  var dek1 = Buffer.from(v.vaultDek);
  await v.setMasterPassword('master-pass-1', 'master-pass-2');
  assert.equal(v.vaultDek.equals(dek1), false);
  var doc2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.throws(function () { core.decryptPayload(dek1, doc2.vault.payload); });
  assert.equal(fs.existsSync(file + '.bak'), false);

  var dek2 = Buffer.from(v.vaultDek);
  var st = await v.removeMasterPassword('master-pass-2');
  assert.equal(st.hasMaster, false);
  assert.equal(st.vaultLocked, false);
  assert.equal(v.vaultDek.equals(dek2), false);
  var doc3 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.throws(function () { core.decryptPayload(dek2, doc3.vault.payload); });
  assert.equal(fs.existsSync(file + '.bak'), false);
  assert.deepEqual(Object.keys(doc3.vault.wraps), ['auto']);
  assert.deepEqual(Object.keys(doc3.normal.wraps), ['auto']);

  v.lock();
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.locked, false);
  assert.equal(s2.vaultLocked, false);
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
  assert.equal(v2.status().unlockMode, 'device');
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

test('vault: 锁定保险箱后错误主密码被拒绝且不提供重置接口', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var c = v.upsertConnection({ host: 'h', username: 'u', authType: 'password', inVault: true }, { password: 'p' });
  await v.setMasterPassword('', 'master-pass-1');
  v.lock();
  var v2 = newVault(dir);
  await v2.init();
  await assert.rejects(v2.unlockWithMaster('totally-wrong'), /主密码不正确/);
  var st = await v2.status();
  assert.equal(st.locked, false);
  assert.equal(st.vaultLocked, true);
  assert.equal(st.canReset, undefined);
  assert.equal(typeof v2.reset, 'undefined');
  assert.equal(v2.listConnections().length, 1);
  assert.throws(function () { v2.getConnectionForConnect(c.id); }, /保险箱已锁定/);
});

test('vault: 保险箱载荷被篡改时 GCM 校验失败', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  await v.setMasterPassword('', 'master-pass-1');
  v.lock();
  var file = path.join(dir, 'vault.json');
  var doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  var buf = Buffer.from(doc.vault.payload.data, 'base64');
  buf[0] = buf[0] ^ 0xff;
  doc.vault.payload.data = buf.toString('base64');
  fs.writeFileSync(file, JSON.stringify(doc));
  var v2 = newVault(dir);
  var st = await v2.init();
  assert.equal(st.locked, false);
  assert.equal(st.vaultLocked, true);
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

test('vault: 普通区与保险箱分离，锁定保险箱不影响普通连接与普通保存', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var normal = v.upsertConnection({ name: 'normal', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'normal-pw' });
  var vaulted = v.upsertConnection({ name: 'vaulted', host: '10.0.0.2', username: 'root', authType: 'password', inVault: true }, { password: 'vault-pw' });
  await v.setMasterPassword('', 'master-pass-1');

  v.lockVault();
  var st = v.status();
  assert.equal(st.locked, false);
  assert.equal(st.vaultLocked, true);
  assert.equal(v.getConnectionForConnect(normal.id).secret.password, 'normal-pw');
  assert.throws(function () { v.getConnectionForConnect(vaulted.id); }, /保险箱已锁定/);
  // 保险箱锁定时仍可见连接列表元数据与锁标记
  var listed = v.listConnections();
  assert.equal(listed.length, 2);
  var listedVault = listed.find(function (c) { return c.id === vaulted.id; });
  assert.equal(listedVault.inVault, true);
  assert.equal(listedVault.requiresVault, true);
  assert.equal(listedVault.hasPassword, false);

  // 保险箱锁定时修改普通连接：写文件保留原加密保险箱
  var edited = v.upsertConnection({ id: normal.id, name: 'normal-2', host: '10.0.0.1', username: 'root', authType: 'password', inVault: false }, {});
  assert.equal(edited.name, 'normal-2');
  assert.equal(v.status().vaultLocked, true);

  // 重新加载后保险箱仍然可解锁，且密码未丢失
  var v2 = newVault(dir);
  var s2 = await v2.init();
  assert.equal(s2.vaultLocked, true);
  assert.equal(v2.listConnections().find(function (c) { return c.id === normal.id; }).name, 'normal-2');
  await v2.unlockWithMaster('master-pass-1');
  assert.equal(v2.getConnectionForConnect(vaulted.id).secret.password, 'vault-pw');

  // 删除保险箱连接需先解锁；普通连接可直接删除
  v2.lockVault();
  assert.throws(function () { v2.deleteConnection(vaulted.id); }, /保险箱已锁定/);
  v2.deleteConnection(normal.id);
  await v2.unlockWithMaster('master-pass-1');
  v2.deleteConnection(vaulted.id);
  assert.equal(v2.listConnections().length, 0);
});

test('vault: 连接可在普通与保险箱之间移动，共用密码跟随来源区域', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var base = v.upsertConnection({ name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'shared-pw' });
  var child = v.upsertConnection({ name: 'child', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.equal(child.requiresVault, false);
  assert.equal(v.getConnectionForConnect(child.id).secret.password, 'shared-pw');
  await v.setMasterPassword('', 'master-pass-1');

  // 来源移入保险箱后，共用它的普通连接也需要解锁保险箱
  var moved = v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password', inVault: true }, {});
  assert.equal(moved.inVault, true);
  var childListed = v.listConnections().find(function (c) { return c.id === child.id; });
  assert.equal(childListed.inVault, false);
  assert.equal(childListed.requiresVault, true);
  assert.equal(v.getConnectionForConnect(child.id).secret.password, 'shared-pw');

  v.lockVault();
  assert.throws(function () { v.getConnectionForConnect(child.id); }, /保险箱已锁定/);
  assert.throws(function () {
    v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password', inVault: false }, {});
  }, /保险箱已锁定/);
  await v.unlockWithMaster('master-pass-1');
  // 移回普通区后密码跟随移动，不再需要解锁保险箱
  var back = v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password', inVault: false }, {});
  assert.equal(back.inVault, false);
  assert.equal(v.getConnectionForConnect(base.id).secret.password, 'shared-pw');
  assert.equal(v.listConnections().find(function (c) { return c.id === child.id; }).requiresVault, false);
  assert.equal(v.status().vaultLocked, false);
});

test('vault: 重命名分组会移动同组连接，支持合并、未分组与保险箱解锁校验', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var vaulted = v.upsertConnection({ name: 'va', group: '旧组', host: '10.0.0.1', username: 'root', authType: 'password', inVault: true }, { password: 'pw-a' });
  var normal = v.upsertConnection({ name: 'nb', group: '旧组', host: '10.0.0.2', username: 'root', authType: 'password' }, { password: 'pw-b' });
  var existing = v.upsertConnection({ name: 'nc', group: '已有组', host: '10.0.0.3', username: 'root', authType: 'password' }, {});
  var ungrouped = v.upsertConnection({ name: 'nu', host: '10.0.0.4', username: 'root', authType: 'password' }, {});
  await v.setMasterPassword('', 'master-pass-1');
  v.lockVault();

  // 纯普通连接的分组在保险箱锁定时也可重命名
  var renamedNormal = v.renameGroup('已有组', '新组');
  assert.equal(renamedNormal.renamed, 1);
  assert.equal(renamedNormal.merged, false);
  assert.equal(v.listConnections().find(function (c) { return c.id === existing.id; }).group, '新组');

  // 未分组连接可以归入新分组
  var renamedUngrouped = v.renameGroup('', '已归类');
  assert.equal(renamedUngrouped.renamed, 1);
  assert.equal(v.listConnections().find(function (c) { return c.id === ungrouped.id; }).group, '已归类');

  // 含保险箱连接的分组需要先解锁保险箱
  assert.throws(function () { v.renameGroup('旧组', '新组'); }, /保险箱已锁定/);
  assert.equal(v.listConnections().filter(function (c) { return c.group === '旧组'; }).length, 2);

  await v.unlockWithMaster('master-pass-1');
  assert.equal(v.getConnectionForConnect(vaulted.id).secret.password, 'pw-a');
  var merged = v.renameGroup('旧组', '新组');
  assert.equal(merged.renamed, 2);
  assert.equal(merged.merged, true);
  var after = v.listConnections().filter(function (c) { return c.group === '新组'; });
  assert.equal(after.length, 3);
  assert.equal(v.getConnectionForConnect(vaulted.id).secret.password, 'pw-a');
  assert.equal(v.getConnectionForConnect(normal.id).secret.password, 'pw-b');

  // 非法名称与不存在的分组
  assert.throws(function () { v.renameGroup('新组', '   '); }, /分组名称不能为空/);
  assert.throws(function () { v.renameGroup('新组', '未分组'); }, /保留名称/);
  assert.throws(function () { v.renameGroup('不存在', '其他'); }, /分组不存在/);

  // 重新加载后分组名与凭据保持
  var v2 = newVault(dir);
  await v2.init();
  assert.equal(v2.listConnections().filter(function (c) { return c.group === '新组'; }).length, 3);
  await v2.unlockWithMaster('master-pass-1');
  assert.equal(v2.getConnectionForConnect(vaulted.id).secret.password, 'pw-a');
});

test('vault: 保险箱锁定时可用当前主密码修改或移除主密码', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  v.upsertConnection({ name: 'v', host: '10.0.0.1', username: 'root', authType: 'password', inVault: true }, { password: 'vault-pw' });
  await v.setMasterPassword('', 'master-pass-1');
  v.lockVault();

  await assert.rejects(v.setMasterPassword('wrong-pass', 'master-pass-2'), /当前主密码不正确/);
  var st = await v.setMasterPassword('master-pass-1', 'master-pass-2');
  assert.equal(st.hasMaster, true);
  assert.equal(st.vaultLocked, false);
  assert.equal(v.getConnectionForConnect(v.listConnections()[0].id).secret.password, 'vault-pw');

  v.lockVault();
  await assert.rejects(v.removeMasterPassword('wrong-pass'), /当前主密码不正确/);
  var removed = await v.removeMasterPassword('master-pass-2');
  assert.equal(removed.hasMaster, false);
  assert.equal(removed.vaultLocked, false);
  assert.equal(v.getConnectionForConnect(v.listConnections()[0].id).secret.password, 'vault-pw');
});

test('vault: 仅支持当前保险箱文件格式', async function () {
  var dir = tmpDir();
  var file = path.join(dir, 'vault.json');
  fs.writeFileSync(file, JSON.stringify({ format: 1, updatedAt: new Date().toISOString(), wraps: {}, payload: {} }));
  var v = newVault(dir);
  await assert.rejects(v.init(), /保险箱文件格式不受支持/);
});

test('vault: 普通区自动解锁失败时主密码不会误报解锁成功', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  v.upsertConnection({ name: 'vaulted', host: '10.0.0.1', username: 'root', authType: 'password', inVault: true }, { password: 'vault-pw' });
  await v.setMasterPassword('', 'master-pass-1');

  var v2 = newVault(dir, { safeStorage: fakeSafeStorage(false), getMaterial: function () { return 'device-B'; } });
  var st = await v2.init();
  assert.equal(st.locked, true);
  assert.equal(st.hasMaster, true);
  assert.equal(st.vaultLocked, true);
  await assert.rejects(v2.unlockWithMaster('master-pass-1'), /普通连接区/);
  assert.equal(v2.status().locked, true);
  assert.equal(v2.status().vaultLocked, true);
});

test('vault: 共用密码来源必须可表示为唯一的 用户名@主机', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();

  var vncBase = v.upsertConnection({ name: 'vnc-a', protocol: 'vnc', host: '10.0.0.1', username: '', authType: 'password' }, { password: 'p' });
  assert.throws(function () {
    v.upsertConnection({ name: 'vnc-b', protocol: 'vnc', host: '10.0.0.2', username: '', authType: 'password', passwordFrom: vncBase.id }, {});
  }, /用户名@主机/);

  var atBase = v.upsertConnection({ name: 'at-user', host: '10.0.0.2', username: 'user@realm', authType: 'password' }, { password: 'p' });
  assert.throws(function () {
    v.upsertConnection({ name: 'at-child', host: '10.0.0.3', username: 'root', authType: 'password', passwordFrom: atBase.id }, {});
  }, /用户名@主机/);

  var base = v.upsertConnection({ name: 'base', host: '10.0.0.4', username: 'root', authType: 'password' }, { password: 'p' });
  assert.throws(function () {
    v.upsertConnection({ name: 'same-user-host', host: '10.0.0.4', port: 2222, username: 'root', authType: 'password', passwordFrom: base.id }, {});
  }, /不唯一/);
  var child = v.upsertConnection({ name: 'child', host: '10.0.0.5', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.equal(child.passwordFrom, base.id);
  // 新增与共用来源相同的 用户名@主机 会破坏已有引用，也应拒绝
  assert.throws(function () {
    v.upsertConnection({ name: 'dup', host: '10.0.0.4', port: 2222, username: 'root', authType: 'password' }, { password: 'p2' });
  }, /不唯一/);

  // 导出的文本必须可以原样重新导入
  var text = v.exportConnectionsText();
  var applied = v.applyConnectionBatch(text, {});
  assert.equal(applied.updated, v.listConnections().length);
});

test('vault: 跳板机引用校验、级联清理与 X11 字段持久化', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var jump = v.upsertConnection({ name: 'jump', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'jp' });
  var app = v.upsertConnection({
    name: 'app', host: '10.0.0.2', username: 'root', authType: 'password',
    jumpConnectionId: jump.id, x11Forward: true, x11Display: '127.0.0.1:0'
  }, { password: 'ap' });
  assert.equal(app.jumpConnectionId, jump.id);
  assert.equal(app.x11Forward, true);
  assert.equal(app.x11Display, '127.0.0.1:0');

  // 自身、缺失、循环与非 SSH 跳板机均被拒绝
  assert.throws(function () {
    v.upsertConnection({ id: app.id, name: 'app', host: '10.0.0.2', username: 'root', authType: 'password', jumpConnectionId: app.id }, {});
  }, /跳板机不能是连接自身/);
  assert.throws(function () {
    v.upsertConnection({ id: jump.id, name: 'jump', host: '10.0.0.1', username: 'root', authType: 'password', jumpConnectionId: app.id }, {});
  }, /循环引用/);
  assert.throws(function () {
    v.upsertConnection({ name: 'x', host: '10.0.0.3', username: 'root', authType: 'password', jumpConnectionId: 'missing' }, {});
  }, /跳板机连接不存在/);
  var vnc = v.upsertConnection({ name: 'v', protocol: 'vnc', host: '10.0.0.5', port: 5900, username: 'root', authType: 'password' }, { password: 'v' });
  assert.throws(function () {
    v.upsertConnection({ id: app.id, name: 'app', host: '10.0.0.2', username: 'root', authType: 'password', jumpConnectionId: vnc.id }, {});
  }, /跳板机必须是 SSH 连接/);
  assert.throws(function () {
    v.upsertConnection({ id: app.id, name: 'app', host: '10.0.0.2', username: 'root', authType: 'password', x11Display: 'bad display' }, {});
  }, /不能包含空白/);

  // 非 SSH 连接不保留跳板机与 X11 设置
  assert.equal(vnc.jumpConnectionId, '');
  assert.equal(vnc.x11Forward, false);
  assert.equal(vnc.x11Display, '');

  // 重启后字段保留
  var v2 = newVault(dir);
  await v2.init();
  var restored = v2.listConnections().find(function (c) { return c.id === app.id; });
  assert.equal(restored.jumpConnectionId, jump.id);
  assert.equal(restored.x11Forward, true);
  assert.equal(restored.x11Display, '127.0.0.1:0');

  // 跳板机位于保险箱时，普通连接打开依赖它的连接也需要先解锁保险箱
  var vaultedJump = v2.upsertConnection({ name: 'vj', host: '10.0.0.6', username: 'root', authType: 'password', inVault: true }, { password: 'vjp' });
  var dep = v2.upsertConnection({ name: 'dep', host: '10.0.0.7', username: 'root', authType: 'password', jumpConnectionId: vaultedJump.id, inVault: false }, { password: 'dp' });
  assert.equal(dep.inVault, false);
  assert.equal(dep.requiresVault, true);
  await v2.setMasterPassword('', 'master-pass-1');
  v2.lockVault();
  assert.throws(function () { v2.getConnectionForConnect(dep.id); }, /保险箱已锁定/);
  await v2.unlockWithMaster('master-pass-1');

  // 删除跳板机连接会解除依赖连接上的引用，且不再需要保险箱
  v2.deleteConnection(vaultedJump.id);
  var after = v2.listConnections().find(function (c) { return c.id === dep.id; });
  assert.equal(after.jumpConnectionId, '');
  assert.equal(after.requiresVault, false);
});

test('vault: 复制连接弹框保存时按需继承原连接密码与私钥口令', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var src = v.upsertConnection({ name: 'src', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'src-pw' });
  assert.equal(v.listConnections().length, 1);

  // 弹框保存前不会自动产生副本
  var copy = v.upsertConnection({ name: 'src 副本', host: '10.0.0.2', username: 'root', authType: 'password' }, { copySecretFromId: src.id });
  assert.notEqual(copy.id, src.id);
  assert.equal(v.listConnections().length, 2);
  assert.equal(copy.hasPassword, true);
  assert.equal(v.getConnectionForConnect(copy.id).secret.password, 'src-pw');
  // 来源之后修改密码不影响已保存的副本
  v.upsertConnection({ id: src.id, name: 'src', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'new-src-pw' });
  assert.equal(v.getConnectionForConnect(src.id).secret.password, 'new-src-pw');
  assert.equal(v.getConnectionForConnect(copy.id).secret.password, 'src-pw');

  // 输入新密码时覆盖继承；显式不复制（null）时不保存密码
  var override = v.upsertConnection({ name: 'src 副本 2', host: '10.0.0.3', username: 'root', authType: 'password' }, { copySecretFromId: src.id, password: 'own-pw' });
  assert.equal(v.getConnectionForConnect(override.id).secret.password, 'own-pw');
  var skipped = v.upsertConnection({ name: 'src 副本 3', host: '10.0.0.4', username: 'root', authType: 'password' }, { copySecretFromId: src.id, password: null });
  assert.equal(skipped.hasPassword, false);
  assert.equal(v.getConnectionForConnect(skipped.id).secret.password, undefined);

  // 私钥口令同样按需继承、覆盖或跳过
  var keySrc = v.upsertConnection({ name: 'key-src', host: '10.0.0.5', username: 'root', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { passphrase: 'key-pp' });
  var keyCopy = v.upsertConnection({ name: 'key 副本', host: '10.0.0.6', username: 'root', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { copySecretFromId: keySrc.id });
  assert.equal(keyCopy.hasPassphrase, true);
  assert.equal(v.getConnectionForConnect(keyCopy.id).secret.passphrase, 'key-pp');
  var keyOverride = v.upsertConnection({ name: 'key 副本 2', host: '10.0.0.7', username: 'root', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { copySecretFromId: keySrc.id, passphrase: 'own-pp' });
  assert.equal(v.getConnectionForConnect(keyOverride.id).secret.passphrase, 'own-pp');
  var keySkipped = v.upsertConnection({ name: 'key 副本 3', host: '10.0.0.8', username: 'root', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { copySecretFromId: keySrc.id, passphrase: null });
  assert.equal(keySkipped.hasPassphrase, false);

  // 共用密码连接保存副本时仍共用来源
  var base = v.upsertConnection({ name: 'base', host: '10.0.0.9', username: 'root', authType: 'password' }, { password: 'shared-pw' });
  var child = v.upsertConnection({ name: 'child', host: '10.0.0.10', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  var childCopy = v.upsertConnection({ name: 'child 副本', host: '10.0.0.11', username: 'root', authType: 'password', passwordFrom: base.id }, { copySecretFromId: child.id });
  assert.equal(childCopy.passwordFrom, base.id);
  assert.equal(childCopy.hasPassword, true);
  assert.equal(v.getConnectionForConnect(childCopy.id).secret.password, 'shared-pw');

  // 来源不存在时拒绝保存
  assert.throws(function () {
    v.upsertConnection({ name: 'bad', host: '10.0.0.12', username: 'root', authType: 'password' }, { copySecretFromId: 'missing-id' });
  }, /原连接不存在/);

  // 主机范围复制同样把原连接密码带入每个新连接
  var range = v.upsertConnection({ name: 'range', host: '10.0.1.10-11', username: 'root', authType: 'password' }, { copySecretFromId: src.id });
  assert.equal(range.created, 2);
  assert.equal(range.connections.length, 2);
  range.connections.forEach(function (c) {
    assert.equal(c.hasPassword, true);
    assert.equal(v.getConnectionForConnect(c.id).secret.password, 'new-src-pw');
  });

  // 重启后副本凭据仍然保留
  var v2 = newVault(dir);
  await v2.init();
  assert.equal(v2.getConnectionForConnect(copy.id).secret.password, 'src-pw');
  assert.equal(v2.getConnectionForConnect(keyCopy.id).secret.passphrase, 'key-pp');
});

test('vault: 从保险箱连接复制凭据需要先解锁并写入目标分区', async function () {
  var dir = tmpDir();
  var file = path.join(dir, 'vault.json');
  var v = newVault(dir);
  await v.init();
  var vaulted = v.upsertConnection({ name: 'v', host: '10.0.0.1', username: 'root', authType: 'password', inVault: true }, { password: 'vault-src-secret' });
  await v.setMasterPassword('', 'master-pass-1');
  v.lockVault();

  // 来源在保险箱且已锁定时无法读取其密码，且不会写入任何新连接
  assert.throws(function () {
    v.upsertConnection({ name: 'normal-copy', host: '10.0.0.2', username: 'root', authType: 'password', inVault: false }, { copySecretFromId: vaulted.id });
  }, /保险箱已锁定/);
  assert.equal(v.listConnections().length, 1);

  await v.unlockWithMaster('master-pass-1');
  var normalCopy = v.upsertConnection({ name: 'normal-copy', host: '10.0.0.2', username: 'root', authType: 'password', inVault: false }, { copySecretFromId: vaulted.id });
  assert.equal(normalCopy.inVault, false);
  assert.equal(normalCopy.hasPassword, true);
  assert.equal(v.getConnectionForConnect(normalCopy.id).secret.password, 'vault-src-secret');
  assert.equal(fs.readFileSync(file, 'utf8').includes('vault-src-secret'), false);

  var vaultCopy = v.upsertConnection({ name: 'vault-copy', host: '10.0.0.3', username: 'root', authType: 'password', inVault: true }, { copySecretFromId: vaulted.id });
  assert.equal(vaultCopy.inVault, true);
  assert.equal(vaultCopy.hasPassword, true);
  assert.equal(v.getConnectionForConnect(vaultCopy.id).secret.password, 'vault-src-secret');

  // 锁定保险箱后普通区副本仍可用，保险箱副本不可访问
  v.lockVault();
  assert.equal(v.getConnectionForConnect(normalCopy.id).secret.password, 'vault-src-secret');
  assert.throws(function () { v.getConnectionForConnect(vaultCopy.id); }, /保险箱已锁定/);
  await v.unlockWithMaster('master-pass-1');
  assert.equal(v.getConnectionForConnect(vaultCopy.id).secret.password, 'vault-src-secret');
});

