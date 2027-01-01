'use strict';

const os = require('os');
const { app } = require('electron');
const ctx = require('./shared');
const { defaultAgentPath } = require('../../module/ssh_session');

const { wrap, stringArg, ensureVault, ensureUnlocked, publicVaultStatus, cleanupForVaultLock } = ctx;

// ==================== 保险箱 ====================

wrap('app:info', async function () {
  return {
    name: ctx.APP_NAME,
    version: app.getVersion(),
    platform: process.platform,
    isWindows: process.platform === 'win32',
    home: os.homedir(),
    agentPath: defaultAgentPath(),
    dataDir: ctx.localDataDir,
    logDir: ctx.logDir,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    arch: process.arch,
    supportsManagedX11: !!(ctx.xserverManager && ctx.xserverManager.isAvailable())
  };
});

wrap('vault:status', async function () {
  return publicVaultStatus();
});

wrap('vault:unlock-master', async function (p) {
  ensureVault();
  return await ctx.vault.unlockWithMaster(stringArg(p.password, '主密码', 512));
});

wrap('vault:unlock-auto', async function () {
  ensureVault();
  var ok = await ctx.vault.unlockAuto();
  return Object.assign({ success: ok }, ctx.vault.status());
});

wrap('vault:lock', async function (p) {
  ensureVault();
  var status = ctx.vault.lockVault();
  cleanupForVaultLock({ disconnectSessions: !!(p && p.disconnectSessions) });
  return status;
});

wrap('vault:set-master', async function (p) {
  ensureUnlocked();
  return await ctx.vault.setMasterPassword(p.currentPassword || '', String(p.newPassword || ''));
});

wrap('vault:remove-master', async function (p) {
  ensureUnlocked();
  return await ctx.vault.removeMasterPassword(p.currentPassword || '');
});

// ==================== 数据保险箱 ====================

wrap('data-vault:list', async function () {
  ensureVault();
  return ctx.vault.listDataEntries();
});

wrap('data-vault:value', async function (p) {
  ensureVault();
  p = p || {};
  return ctx.vault.getDataEntryValue(stringArg(p.id, '条目 ID', 128));
});

wrap('data-vault:save', async function (p) {
  ensureVault();
  p = p || {};
  var input = {
    id: p.id === undefined || p.id === null ? '' : stringArg(p.id, '条目 ID', 128),
    name: p.name,
    remark: p.remark
  };
  if (p.value !== undefined) input.value = p.value;
  return ctx.vault.upsertDataEntry(input);
});

wrap('data-vault:delete', async function (p) {
  ensureVault();
  p = p || {};
  return ctx.vault.deleteDataEntry(stringArg(p.id, '条目 ID', 128));
});
