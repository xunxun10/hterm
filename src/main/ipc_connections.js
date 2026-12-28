'use strict';

const os = require('os');
const path = require('path');
const { dialog } = require('electron');
const ctx = require('./shared');
const hostRange = require('../../module/host_range');
const { safeLocalName } = require('../../util/path_util');
const { rememberDownloadDir, getLastDownloadDir, saveUiState } = require('./preferences');

const { wrap, stringArg, requireArray, ensureUnlocked, AppError } = ctx;

// ==================== 连接配置 ====================

wrap('connections:list', async function () {
  ensureUnlocked();
  return ctx.vault.listConnections();
});

wrap('connections:mark-used', async function (p) {
  var id = stringArg(p && p.id, '连接 ID', 200).trim();
  if (!id) throw new AppError('INVALID_ARGUMENT', '连接 ID 不能为空');
  var at = new Date().toISOString();
  ctx.connectionLastUsed[id] = at;
  saveUiState();
  return { id: id, at: at };
});

wrap('connections:save', async function (p) {
  ensureUnlocked();
  if (!p || typeof p !== 'object') throw new AppError('INVALID_ARGUMENT', '参数错误');
  return ctx.vault.upsertConnection(p.profile || {}, p.secretUpdate || {});
});

wrap('connections:delete', async function (p) {
  ensureUnlocked();
  return ctx.vault.deleteConnection(stringArg(p.id, '连接 ID'));
});

wrap('connections:delete-many', async function (p) {
  ensureUnlocked();
  var ids = requireArray(p.ids, '连接 ID 列表');
  if (!ids.length) throw new AppError('INVALID_ARGUMENT', '请选择要删除的连接');
  if (ids.length > 10000) throw new AppError('INVALID_ARGUMENT', '一次删除的连接数量过多');
  return ctx.vault.deleteConnections(ids.map(function (id) { return stringArg(id, '连接 ID'); }));
});

wrap('connections:rename-group', async function (p) {
  ensureUnlocked();
  if (!p || typeof p !== 'object') throw new AppError('INVALID_ARGUMENT', '参数错误');
  return ctx.vault.renameGroup(stringArg(p.from, '原分组', 1024), stringArg(p.to, '新分组', 1024));
});

wrap('connections:expand-hosts', async function (p) {
  var host = stringArg(p.host, '主机地址', 512).trim();
  if (!host) return { hosts: [], count: 0, error: '' };
  try {
    var hosts = hostRange.expandHosts(host);
    return { hosts: hosts, count: hosts.length, error: '' };
  } catch (e) {
    if (e instanceof AppError) return { hosts: [], count: 0, error: e.message };
    throw e;
  }
});

wrap('connections:batch-export', async function () {
  ensureUnlocked();
  return { text: ctx.vault.exportConnectionsText() };
});

wrap('connections:batch-save', async function (p) {
  ensureUnlocked();
  return ctx.vault.applyConnectionBatch(stringArg(p.text, '连接文本', 2 * 1024 * 1024), { deleteMissing: !!p.deleteMissing });
});

wrap('dialog:pick-key', async function () {
  var result = await dialog.showOpenDialog(ctx.mainWindow, {
    title: '选择私钥文件',
    defaultPath: path.join(os.homedir(), '.ssh'),
    properties: ['openFile', 'showHiddenFiles']
  });
  return { path: (!result.canceled && result.filePaths[0]) ? result.filePaths[0] : '' };
});

wrap('dialog:pick-folder', async function (p) {
  ensureUnlocked();
  var title = stringArg(p.title, '标题', 200) || '选择文件夹';
  var defaultPath = stringArg(p.defaultPath, '默认路径', 4096) || getLastDownloadDir();
  var result = await dialog.showOpenDialog(ctx.mainWindow, {
    title: title,
    defaultPath: defaultPath,
    properties: ['openDirectory', 'createDirectory', 'showHiddenFiles']
  });
  var picked = (!result.canceled && result.filePaths[0]) || '';
  if (picked) rememberDownloadDir(picked);
  return { canceled: !!result.canceled, path: picked };
});

wrap('dialog:pick-save', async function (p) {
  ensureUnlocked();
  var title = stringArg(p.title, '标题', 200) || '选择保存位置';
  var rawName = stringArg(p.defaultName, '文件名', 512) || 'download';
  var fileName = safeLocalName(rawName, process.platform === 'win32');
  var defaultDir = stringArg(p.defaultDir, '默认目录', 4096) || getLastDownloadDir();
  var result = await dialog.showSaveDialog(ctx.mainWindow, {
    title: title,
    defaultPath: path.join(defaultDir, fileName),
    properties: ['showOverwriteConfirmation', 'createDirectory']
  });
  if (result.canceled || !result.filePath) return { canceled: true, path: '', dir: '', name: '' };
  var pickedDir = path.dirname(result.filePath);
  rememberDownloadDir(pickedDir);
  return {
    canceled: false,
    path: result.filePath,
    dir: pickedDir,
    name: path.basename(result.filePath)
  };
});
