'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vault } = require('../module/vault');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-data-vault-test-'));
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: function () { return true; },
    encryptString: function (str) { return Buffer.from('SAFE::' + str, 'utf8'); },
    decryptString: function (buf) {
      var s = Buffer.from(buf).toString('utf8');
      if (s.indexOf('SAFE::') !== 0) throw new Error('bad safe storage data');
      return s.slice(6);
    },
    getSelectedStorageBackend: function () { return 'gnome_libsecret'; }
  };
}

function newVault(dir) {
  return new Vault({
    file: path.join(dir, 'vault.json'),
    safeStorage: fakeSafeStorage(),
    platform: 'win32',
    getMaterial: function () { return 'device-material-data-vault'; },
    scrypt: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }
  });
}

test('data vault: 条目加密保存且不落明文，重启后恢复', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();

  var created = v.upsertDataEntry({ name: '生产数据库', value: 'super-secret-value-123', remark: '仅限运维使用' });
  assert.ok(created.id);
  assert.equal(created.name, '生产数据库');
  assert.equal(created.value, 'super-secret-value-123');
  assert.equal(created.remark, '仅限运维使用');

  var raw = fs.readFileSync(path.join(dir, 'vault.json'), 'utf8');
  assert.equal(raw.includes('生产数据库'), false, '名称不能明文落盘');
  assert.equal(raw.includes('super-secret-value-123'), false, '值不能明文落盘');
  assert.equal(raw.includes('仅限运维使用'), false, '备注不能明文落盘');

  var listed = v.listDataEntries();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].value, 'super-secret-value-123');
  // 返回副本，修改不会污染主进程中的加密数据
  listed[0].value = 'tampered';
  assert.equal(v.listDataEntries()[0].value, 'super-secret-value-123');

  v.lockVault();
  assert.throws(function () { v.listDataEntries(); }, /保险箱已锁定/);
  assert.throws(function () { v.upsertDataEntry({ name: 'x', value: 'y' }); }, /保险箱已锁定/);

  var v2 = newVault(dir);
  var st = await v2.init();
  assert.equal(st.vaultLocked, false);
  var after = v2.listDataEntries();
  assert.equal(after.length, 1);
  assert.equal(after[0].name, '生产数据库');
  assert.equal(after[0].value, 'super-secret-value-123');
  assert.equal(after[0].remark, '仅限运维使用');
});

test('data vault: 更新、备注修改与删除会持久化', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var a = v.upsertDataEntry({ name: 'a', value: '1', remark: '' });
  var b = v.upsertDataEntry({ name: 'b', value: '2', remark: 'note-b' });

  var updated = v.upsertDataEntry({ id: a.id, name: 'a-renamed', value: '10', remark: 'new-note' });
  assert.equal(updated.id, a.id);
  assert.equal(updated.name, 'a-renamed');
  assert.equal(updated.value, '10');
  assert.equal(updated.remark, 'new-note');
  assert.equal(v.listDataEntries().length, 2);

  var del = v.deleteDataEntry(b.id);
  assert.deepEqual(del, { deleted: true, id: b.id });
  assert.throws(function () { v.deleteDataEntry(b.id); }, /不存在/);

  var v2 = newVault(dir);
  await v2.init();
  var list = v2.listDataEntries();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, a.id);
  assert.equal(list[0].name, 'a-renamed');
  assert.equal(list[0].value, '10');
  assert.equal(list[0].remark, 'new-note');
});

test('data vault: 主密码锁定后需解锁，修改或移除主密码不丢数据', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var saved = v.upsertDataEntry({ name: 'token', value: 'secret-token-value', remark: 'api' });
  await v.setMasterPassword('', 'master-password-1');
  v.lockVault();
  assert.throws(function () { v.listDataEntries(); }, /保险箱已锁定/);

  // 重启后保险箱锁定，主密码解锁后可读取
  var v2 = newVault(dir);
  var st2 = await v2.init();
  assert.equal(st2.vaultLocked, true);
  assert.throws(function () { v2.listDataEntries(); }, /保险箱已锁定/);
  await v2.unlockWithMaster('master-password-1');
  assert.equal(v2.listDataEntries()[0].value, 'secret-token-value');

  // 修改主密码后数据仍在且使用新主密码解锁
  await v2.setMasterPassword('master-password-1', 'master-password-2');
  v2.lockVault();
  var v3 = newVault(dir);
  var st3 = await v3.init();
  assert.equal(st3.vaultLocked, true);
  await assert.rejects(v3.unlockWithMaster('master-password-1'), /主密码不正确/);
  await v3.unlockWithMaster('master-password-2');
  assert.equal(v3.listDataEntries()[0].id, saved.id);
  assert.equal(v3.listDataEntries()[0].value, 'secret-token-value');

  // 移除主密码后恢复自动解锁，数据保留
  await v3.removeMasterPassword('master-password-2');
  v3.lock();
  var v4 = newVault(dir);
  var st4 = await v4.init();
  assert.equal(st4.vaultLocked, false);
  assert.equal(v4.listDataEntries().length, 1);
  assert.equal(v4.listDataEntries()[0].value, 'secret-token-value');
});

test('data vault: 校验名称、值长度与不存在的条目', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  assert.throws(function () { v.upsertDataEntry({ name: '', value: 'x' }); }, /名称不能为空/);
  assert.throws(function () { v.upsertDataEntry({ name: '   ', value: 'x' }); }, /名称不能为空/);
  assert.throws(function () { v.upsertDataEntry({ name: 'a\nb', value: 'x' }); }, /控制字符/);
  assert.throws(function () { v.upsertDataEntry({ name: 'x'.repeat(201), value: '' }); }, /不能超过/);
  assert.throws(function () { v.upsertDataEntry({ name: 'ok', value: 'x'.repeat(1024 * 1024 + 1) }); }, /不能超过 1 MB/);
  assert.throws(function () { v.upsertDataEntry({ name: 'ok', value: 'v', remark: 'r'.repeat(4001) }); }, /备注不能超过/);
  assert.throws(function () { v.upsertDataEntry({ name: 'ok', value: 123 }); }, /格式错误/);
  assert.throws(function () { v.upsertDataEntry({ id: 'missing-id', name: 'ok', value: 'v' }); }, /不存在/);
  assert.throws(function () { v.deleteDataEntry('missing-id'); }, /不存在/);
  assert.equal(v.listDataEntries().length, 0);
});
