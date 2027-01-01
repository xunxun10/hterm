'use strict';

const { shell, clipboard, BrowserWindow } = require('electron');
const ctx = require('./shared');
const MyLog = require('../../util/my_log');
const localFs = require('../../module/local_fs');
const { rememberLocalPath, rememberDownloadDir, rememberUploadDir } = require('./preferences');
const { openSystemTerminal } = require('../../util/system_terminal');

const { wrap, stringArg, parseJumpArg, ensureUnlocked, AppError } = ctx;

wrap('ssh:trust-host', async function (p) {
  var host = stringArg(p.host, '主机').trim();
  var port = parseInt(p.port, 10) || 22;
  if (!host || /[\s\u0000-\u001f]/.test(host)) throw new AppError('INVALID_ARGUMENT', '缺少或非法的主机名');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AppError('INVALID_ARGUMENT', '端口不合法');
  var info = { keyType: stringArg(p.keyType, '密钥类型'), blob: stringArg(p.blob, '主机密钥') };
  if (!info.keyType || !info.blob) throw new AppError('INVALID_ARGUMENT', '缺少主机密钥信息');
  var result = ctx.knownHosts.trust(host, port, info, !!p.replace);
  MyLog.info('host key trusted', { host: host, port: port, keyType: result.keyType, fingerprint: result.fingerprint, replace: !!p.replace });
  return result;
});

// ==================== 传输队列 ====================

function ensureTransferVaultUnlocked(target) {
  if (!ctx.sessions || typeof ctx.sessions.isVaultLocked !== 'function' || !ctx.sessions.isVaultLocked()) return;
  target = target || {};
  var requiresVault = false;
  if (target.connectionId && ctx.vault && typeof ctx.vault.connectionRequiresVault === 'function' &&
      ctx.vault.connectionRequiresVault(target.connectionId)) {
    requiresVault = true;
  }
  if (!requiresVault && target.sessionId && typeof ctx.sessions.isSessionVaultLockedById === 'function' &&
      ctx.sessions.isSessionVaultLockedById(target.sessionId)) {
    requiresVault = true;
  }
  if (!requiresVault && target.jump) {
    if (target.jump.connectionId && ctx.vault && typeof ctx.vault.connectionRequiresVault === 'function' &&
        ctx.vault.connectionRequiresVault(target.jump.connectionId)) {
      requiresVault = true;
    }
    if (!requiresVault && target.jump.sessionId && typeof ctx.sessions.isSessionVaultLockedById === 'function' &&
        ctx.sessions.isSessionVaultLockedById(target.jump.sessionId)) {
      requiresVault = true;
    }
  }
  if (requiresVault) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请解锁后再创建传输任务');
}

wrap('transfer:add', async function (p) {
  ensureUnlocked();
  var params = Object.assign({}, p || {});
  if (params.jump) params.jump = parseJumpArg(params.jump);
  ensureTransferVaultUnlocked(params);
  return ctx.transfers.addJob(params);
});

wrap('transfer:list', async function () {
  return ctx.transfers.list();
});

wrap('transfer:cancel', async function (p) {
  return ctx.transfers.cancel(stringArg(p.id, '任务 ID'));
});

wrap('transfer:retry', async function (p) {
  ensureUnlocked();
  var jobId = stringArg(p.id, '任务 ID');
  ensureTransferVaultUnlocked(ctx.transfers.jobTarget(jobId));
  return ctx.transfers.retryJob(jobId);
});

wrap('transfer:resolve', async function (p) {
  return ctx.transfers.resolveConflict(stringArg(p.id, '任务 ID'), stringArg(p.conflictId, '冲突 ID'), stringArg(p.action, '操作'), !!p.applyAll);
});

wrap('transfer:clear-finished', async function () {
  ctx.transfers.clearFinished();
  return true;
});

// ==================== 本地文件 ====================

wrap('local:shortcuts', async function () {
  return localFs.getShortcuts();
});

wrap('local:list', async function (p) {
  return await localFs.listLocal(p.path, !!p.showHidden);
});

wrap('local:remember-path', async function (p) {
  var dir = stringArg(p.path, '路径', 4096);
  var list = rememberLocalPath(dir);
  if (p.downloadDir) rememberDownloadDir(dir);
  if (p.uploadDir) rememberUploadDir(dir);
  return list;
});

wrap('local:mkdir', async function (p) {
  return { path: await localFs.mkdirLocal(stringArg(p.path, '路径'), stringArg(p.name, '名称', 255)) };
});

wrap('local:rename', async function (p) {
  return { path: await localFs.renameLocal(stringArg(p.path, '路径'), stringArg(p.name, '名称', 255)) };
});

// ==================== 剪贴板与系统 ====================

wrap('clipboard:read', async function () {
  return clipboard.readText();
});

wrap('clipboard:write', async function (p) {
  var text = typeof p.text === 'string' ? p.text : '';
  if (text.length > 1024 * 1024) throw new AppError('INVALID_ARGUMENT', '剪贴板文本过长');
  clipboard.writeText(text);
  return true;
});

wrap('system:open-terminal', async function (p) {
  ensureUnlocked();
  var conn = ctx.vault.getConnectionForConnect(stringArg(p.connectionId, '连接 ID'));
  return await openSystemTerminal(conn.profile);
});

wrap('system:open-url', async function (p) {
  var url = stringArg(p.url, '链接', 500);
  if (url !== ctx.GITHUB_URL) throw new AppError('INVALID_ARGUMENT', '不支持的链接');
  await shell.openExternal(url);
  return true;
});

wrap('system:open-log-dir', async function () {
  var err = await shell.openPath(ctx.logDir);
  if (err) throw new AppError('OPEN_FAILED', '无法打开日志目录: ' + err);
  return true;
});

wrap('system:open-data-dir', async function () {
  var err = await shell.openPath(ctx.localDataDir);
  if (err) throw new AppError('OPEN_FAILED', '无法打开数据目录: ' + err);
  return true;
});

wrap('system:open-devtools', async function (p, event) {
  var win = (event && event.sender && BrowserWindow.fromWebContents(event.sender)) || ctx.mainWindow;
  if (!win || win.isDestroyed()) throw new AppError('OPEN_FAILED', '当前窗口不可用');
  var wc = win.webContents;
  if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: 'detach' });
  else if (wc.devToolsWebContents) wc.devToolsWebContents.focus();
  return true;
});
