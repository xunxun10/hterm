'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vault } = require('../module/vault');
const core = require('../module/vault_core');

const TWELVE_HOURS = 12 * 60 * 60 * 1000;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-vault-autolock-'));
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

function makeClock(start) {
  var now = start;
  var nextId = 1;
  var timers = new Map();
  function setTimeout(fn, delay) {
    var id = nextId++;
    timers.set(id, { at: now + Math.max(0, Number(delay) || 0), fn: fn });
    return { id: id, unref: function () { return this; } };
  }
  function clearTimeout(handle) {
    if (handle) timers.delete(handle.id);
  }
  function advance(ms) {
    var target = now + ms;
    while (true) {
      var bestId = null;
      var best = null;
      timers.forEach(function (timer, id) {
        if (timer.at <= target && (!best || timer.at < best.at)) { best = timer; bestId = id; }
      });
      if (!best) break;
      timers.delete(bestId);
      now = best.at;
      best.fn();
    }
    now = target;
  }
  return {
    now: function () { return now; },
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    advance: advance
  };
}

function newVault(dir, clock, autoLocks) {
  return new Vault({
    file: path.join(dir, 'vault.json'),
    safeStorage: fakeSafeStorage(),
    platform: 'win32',
    getMaterial: function () { return 'device-material-A'; },
    scrypt: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onAutoLock: function (status) { autoLocks.push(status); }
  });
}

test('vault: 保险箱解锁 12 小时后自动锁定，重新解锁后重新计时，普通连接不受影响', async function () {
  var dir = tmpDir();
  var clock = makeClock(1700000000000);
  var autoLocks = [];
  var v = newVault(dir, clock, autoLocks);
  var st0 = await v.init();
  assert.equal(st0.autoLockMs, TWELVE_HOURS);
  assert.equal(st0.autoLockAt, '');
  var normal = v.upsertConnection({ host: 'normal.example.com', username: 'u', authType: 'password' }, { password: 'normal-pw' });
  var vaulted = v.upsertConnection({ host: 'vault.example.com', username: 'u', authType: 'password', inVault: true }, { password: 'vault-pw' });

  await v.setMasterPassword('', 'correct horse battery');
  var st = v.status();
  assert.equal(st.unlockMode, 'master');
  assert.equal(st.autoLockAt, new Date(clock.now() + TWELVE_HOURS).toISOString());
  assert.equal(st.autoLockRemainingMs, TWELVE_HOURS);

  clock.advance(TWELVE_HOURS - 1);
  assert.equal(v.status().vaultLocked, false);
  assert.equal(autoLocks.length, 0);

  clock.advance(1);
  assert.equal(v.status().locked, false, '自动锁定仅锁定保险箱，普通区仍可使用');
  assert.equal(v.status().vaultLocked, true);
  assert.equal(v.status().vaultUnlockMode, null);
  assert.equal(v.status().autoLockAt, '');
  assert.equal(autoLocks.length, 1);
  assert.equal(autoLocks[0].vaultLocked, true);
  assert.equal(v.getConnectionForConnect(normal.id).secret.password, 'normal-pw');
  assert.throws(function () { v.getConnectionForConnect(vaulted.id); }, /保险箱已锁定/);

  // 再次输入主密码解锁应重新开始 12 小时倒计时
  await v.unlockWithMaster('correct horse battery');
  assert.equal(v.status().vaultLocked, false);
  assert.equal(v.status().autoLockRemainingMs, TWELVE_HOURS);
  clock.advance(TWELVE_HOURS);
  assert.equal(v.status().vaultLocked, true);
  assert.equal(v.status().locked, false);
  assert.equal(autoLocks.length, 2);
});

test('vault: 修改主密码不重置倒计时，手动锁定保险箱与移除主密码会取消自动锁定', async function () {
  var dir = tmpDir();
  var clock = makeClock(1700000000000);
  var autoLocks = [];
  var v = newVault(dir, clock, autoLocks);
  await v.init();
  v.upsertConnection({ host: 'vault.example.com', username: 'u', authType: 'password', inVault: true }, { password: 'vault-pw' });

  await v.setMasterPassword('', 'master-pass-1');
  var firstDeadline = v.status().autoLockAt;
  clock.advance(60 * 60 * 1000);
  await v.setMasterPassword('master-pass-1', 'master-pass-2');
  assert.equal(v.status().autoLockAt, firstDeadline, '修改主密码沿用原解锁时间');
  assert.equal(v.status().autoLockRemainingMs, TWELVE_HOURS - 60 * 60 * 1000);

  v.lockVault();
  assert.equal(v.status().vaultLocked, true);
  assert.equal(v.status().locked, false);
  assert.equal(v.status().autoLockAt, '');
  assert.equal(v.listConnections().length, 1);
  clock.advance(TWELVE_HOURS);
  assert.equal(autoLocks.length, 0, '手动锁定后不再触发自动锁定');

  await v.unlockWithMaster('master-pass-2');
  assert.equal(v.status().autoLockRemainingMs, TWELVE_HOURS);
  clock.advance(60 * 60 * 1000);
  var removed = await v.removeMasterPassword('master-pass-2');
  assert.equal(removed.hasMaster, false);
  assert.equal(removed.autoLockAt, '');
  clock.advance(TWELVE_HOURS * 2);
  assert.equal(v.status().locked, false, '移除主密码后处于自动解锁模式，不再按主密码模式定时锁定');
  assert.equal(v.status().vaultLocked, false);
  assert.equal(autoLocks.length, 0);
});

test('vault: 修改主密码期间触发自动锁定不会误报成功', async function () {
  var dir = tmpDir();
  var clock = makeClock(1700000000000);
  var autoLocks = [];
  var v = newVault(dir, clock, autoLocks);
  await v.init();
  v.upsertConnection({ host: 'vault.example.com', username: 'u', authType: 'password', inVault: true }, { password: 'vault-pw' });
  await v.setMasterPassword('', 'master-pass-1');

  var origWrap = core.wrapDekWithSecret;
  core.wrapDekWithSecret = async function (dek, secret, params) {
    var wrap = await origWrap(dek, secret, params);
    clock.advance(TWELVE_HOURS);
    return wrap;
  };
  try {
    await assert.rejects(v.setMasterPassword('master-pass-1', 'master-pass-2'), /保险箱已锁定/);
  } finally {
    core.wrapDekWithSecret = origWrap;
  }
  assert.equal(autoLocks.length, 1);
  assert.equal(v.status().vaultLocked, true);
  await assert.rejects(v.unlockWithMaster('master-pass-2'), /主密码不正确/);
  await v.unlockWithMaster('master-pass-1');
  assert.equal(v.status().vaultLocked, false);
});

test('vault: 移除主密码期间触发自动锁定不会误报成功', async function () {
  var dir = tmpDir();
  var clock = makeClock(1700000000000);
  var autoLocks = [];
  var v = newVault(dir, clock, autoLocks);
  await v.init();
  v.upsertConnection({ host: 'vault.example.com', username: 'u', authType: 'password', inVault: true }, { password: 'vault-pw' });
  await v.setMasterPassword('', 'master-pass-1');

  var origUnwrap = core.unwrapDekWithSecret;
  core.unwrapDekWithSecret = async function (wrap, secret) {
    var dek = await origUnwrap(wrap, secret);
    clock.advance(TWELVE_HOURS);
    return dek;
  };
  try {
    await assert.rejects(v.removeMasterPassword('master-pass-1'), /保险箱已锁定/);
  } finally {
    core.unwrapDekWithSecret = origUnwrap;
  }
  assert.equal(autoLocks.length, 1);
  assert.equal(v.status().hasMaster, true);
  assert.equal(v.status().vaultLocked, true);
  await v.unlockWithMaster('master-pass-1');
  assert.equal(v.status().vaultLocked, false);
});
