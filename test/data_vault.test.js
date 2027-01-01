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

test('data vault: 元数据无需解锁即可列出与修改，值加密保存且不落明文', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();

  var created = v.upsertDataEntry({ name: '生产数据库', value: 'super-secret-value-123', remark: '仅限运维使用' });
  assert.ok(created.id);
  assert.equal(created.name, '生产数据库');
  assert.equal(created.hasValue, true);
  assert.equal(created.remark, '仅限运维使用');
  assert.equal(v.getDataEntryValue(created.id), 'super-secret-value-123');

  var raw = fs.readFileSync(path.join(dir, 'vault.json'), 'utf8');
  assert.equal(raw.includes('生产数据库'), false, '名称不能明文落盘');
  assert.equal(raw.includes('super-secret-value-123'), false, '值不能明文落盘');
  assert.equal(raw.includes('仅限运维使用'), false, '备注不能明文落盘');

  var listed = v.listDataEntries();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].value, undefined, '列表不返回明文值');
  // 返回副本，修改不会污染主进程中的数据
  listed[0].name = 'tampered';
  assert.equal(v.listDataEntries()[0].name, '生产数据库');

  // 锁定保险箱区后仍可查看、搜索和修改名称/备注，但读取或修改值需要解锁
  v.lockVault();
  var lockedList = v.listDataEntries();
  assert.equal(lockedList.length, 1);
  assert.equal(lockedList[0].name, '生产数据库');
  assert.equal(lockedList[0].remark, '仅限运维使用');
  assert.equal(lockedList[0].hasValue, true);
  assert.throws(function () { v.getDataEntryValue(created.id); }, /保险箱已锁定/);
  var metaUpdated = v.upsertDataEntry({ id: created.id, name: '生产数据库-改名', remark: '仅限运维使用-改' });
  assert.equal(metaUpdated.name, '生产数据库-改名');
  assert.equal(metaUpdated.remark, '仅限运维使用-改');
  assert.equal(metaUpdated.hasValue, true);
  assert.throws(function () { v.upsertDataEntry({ id: created.id, name: 'x', remark: 'y', value: '' }); }, /保险箱已锁定/);
  var metaOnly = v.upsertDataEntry({ name: '仅备注', value: '', remark: 'temp' });
  assert.equal(metaOnly.hasValue, false);
  assert.throws(function () { v.upsertDataEntry({ name: '需要值', value: 'secret' }); }, /保险箱已锁定/);

  await v.unlockAuto();
  assert.equal(v.getDataEntryValue(created.id), 'super-secret-value-123');
  var del = v.deleteDataEntry(metaOnly.id);
  assert.deepEqual(del, { deleted: true, id: metaOnly.id });

  var v2 = newVault(dir);
  var st = await v2.init();
  assert.equal(st.vaultLocked, false);
  var after = v2.listDataEntries();
  assert.equal(after.length, 1);
  assert.equal(after[0].id, created.id);
  assert.equal(after[0].name, '生产数据库-改名');
  assert.equal(after[0].remark, '仅限运维使用-改');
  assert.equal(after[0].hasValue, true);
  assert.equal(v2.getDataEntryValue(created.id), 'super-secret-value-123');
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
  assert.equal(updated.remark, 'new-note');
  assert.equal(updated.hasValue, true);
  assert.equal(v.getDataEntryValue(a.id), '10');
  assert.equal(v.listDataEntries().length, 2);

  // 仅更新名称/备注时保留原值
  var metaOnly = v.upsertDataEntry({ id: a.id, name: 'a-renamed-2', remark: 'new-note-2' });
  assert.equal(metaOnly.name, 'a-renamed-2');
  assert.equal(metaOnly.hasValue, true);
  assert.equal(v.getDataEntryValue(a.id), '10');

  var del = v.deleteDataEntry(b.id);
  assert.deepEqual(del, { deleted: true, id: b.id });
  assert.throws(function () { v.deleteDataEntry(b.id); }, /不存在/);

  var v2 = newVault(dir);
  await v2.init();
  var list = v2.listDataEntries();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, a.id);
  assert.equal(list[0].name, 'a-renamed-2');
  assert.equal(list[0].remark, 'new-note-2');
  assert.equal(list[0].hasValue, true);
  assert.equal(v2.getDataEntryValue(a.id), '10');
});

test('data vault: 主密码锁定后列表无需解锁，读写值需解锁，修改或移除主密码不丢数据', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var saved = v.upsertDataEntry({ name: 'token', value: 'secret-token-value', remark: 'api' });
  await v.setMasterPassword('', 'master-password-1');
  v.lockVault();
  var lockedList = v.listDataEntries();
  assert.equal(lockedList.length, 1);
  assert.equal(lockedList[0].name, 'token');
  assert.equal(lockedList[0].remark, 'api');
  assert.throws(function () { v.getDataEntryValue(saved.id); }, /保险箱已锁定/);

  // 重启后保险箱锁定，名称/备注仍可读取，主密码解锁后可读取值
  var v2 = newVault(dir);
  var st2 = await v2.init();
  assert.equal(st2.vaultLocked, true);
  assert.equal(v2.listDataEntries()[0].name, 'token');
  assert.equal(v2.listDataEntries()[0].remark, 'api');
  assert.throws(function () { v2.getDataEntryValue(saved.id); }, /保险箱已锁定/);
  await v2.unlockWithMaster('master-password-1');
  assert.equal(v2.getDataEntryValue(saved.id), 'secret-token-value');

  // 修改主密码后数据仍在且使用新主密码解锁
  await v2.setMasterPassword('master-password-1', 'master-password-2');
  v2.lockVault();
  var v3 = newVault(dir);
  var st3 = await v3.init();
  assert.equal(st3.vaultLocked, true);
  assert.equal(v3.listDataEntries()[0].id, saved.id);
  await assert.rejects(v3.unlockWithMaster('master-password-1'), /主密码不正确/);
  await v3.unlockWithMaster('master-password-2');
  assert.equal(v3.listDataEntries()[0].id, saved.id);
  assert.equal(v3.getDataEntryValue(saved.id), 'secret-token-value');

  // 移除主密码后恢复自动解锁，数据保留
  await v3.removeMasterPassword('master-password-2');
  v3.lock();
  var v4 = newVault(dir);
  var st4 = await v4.init();
  assert.equal(st4.vaultLocked, false);
  assert.equal(v4.listDataEntries().length, 1);
  assert.equal(v4.getDataEntryValue(saved.id), 'secret-token-value');
});

test('data vault: 锁定状态不允许删除，解锁后删除会同时移除值', async function () {
  var dir = tmpDir();
  var v = newVault(dir);
  await v.init();
  var saved = v.upsertDataEntry({ name: 'temp', value: 'secret', remark: '' });
  var empty = v.upsertDataEntry({ name: 'empty', value: '', remark: '' });
  await v.setMasterPassword('', 'master-password-1');
  v.lockVault();
  // 无论条目是否有值，未解锁都不允许删除
  assert.throws(function () { v.deleteDataEntry(saved.id); }, /保险箱已锁定/);
  assert.throws(function () { v.deleteDataEntry(empty.id); }, /保险箱已锁定/);
  assert.equal(v.listDataEntries().length, 2);

  await v.unlockWithMaster('master-password-1');
  var del = v.deleteDataEntry(saved.id);
  assert.deepEqual(del, { deleted: true, id: saved.id });
  assert.equal(v.listDataEntries().length, 1);
  assert.throws(function () { v.getDataEntryValue(saved.id); }, /不存在/);
  assert.equal(v.vaultPayload.dataValues[saved.id], undefined);
  assert.equal(v.listDataEntries()[0].id, empty.id);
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
  assert.throws(function () { v.getDataEntryValue('missing-id'); }, /不存在/);
  assert.throws(function () { v.getDataEntryValue(''); }, /缺少条目 ID/);
  assert.equal(v.listDataEntries().length, 0);
});
