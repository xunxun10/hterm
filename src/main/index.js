'use strict';

const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const ctx = require('./shared');
const MyLog = require('../../util/my_log');
const { AppError, toPublicError } = require('../../util/errors');
const { collectSshLinks } = require('./preferences');

// 加载各 IPC 模块（模块加载时通过 wrap() 注册处理函数）
require('./ipc_vault');
require('./ipc_connections');
require('./ipc_terminal');
require('./ipc_vnc');
require('./ipc_rdp');
require('./ipc_misc');
const windows = require('./windows');
const { closeAllVncWindows } = require('./ipc_vnc');
const { closeAllRdpSessions, cleanupRdpTempFiles } = require('./ipc_rdp');

// 依赖保险库的 IPC 调用会等待保险库初始化 Promise；以下频道不等待
const PRE_VAULT_CHANNELS = {
  'app:info': true, 'local:shortcuts': true, 'ui:get': true,
  'ui:set-minimal': true, 'ui:set-theme': true, 'ui:set-terminal-right-click': true, 'ui:set-collapsed-groups': true, 'ssh:take-pending': true,
  'connections:mark-used': true, 'local:remember-path': true
};

ipcMain.on('hterm:term-write', function (event, msg) {
  if (!msg || typeof msg.termId !== 'string' || typeof msg.data !== 'string' || !ctx.sessions) return;
  try { ctx.sessions.writeTerm(msg.termId, msg.data); } catch (e) {}
});

ipcMain.handle('hterm:invoke', async function (event, msg) {
  try {
    if (!msg || typeof msg.channel !== 'string' || !Object.prototype.hasOwnProperty.call(ctx.handlers, msg.channel)) {
      throw new AppError('UNKNOWN_CHANNEL', '未知的接口调用');
    }
    if (ctx.vaultReady && !PRE_VAULT_CHANNELS[msg.channel]) await ctx.vaultReady;
    var data = await ctx.handlers[msg.channel](msg.payload || {}, event);
    return { ok: true, data: data === undefined ? null : data };
  } catch (e) {
    if (!(e instanceof AppError)) {
      MyLog.error('ipc handler failed', msg && msg.channel, e && e.message, e && e.stack);
    }
    return { ok: false, error: toPublicError(e) };
  }
});

app.whenReady().then(async function () {
  // 保险库初始化与窗口创建并行，缩短首屏时间
  windows.initBackend();
  // 仅在用户点击“注册”时才写入系统协议注册表，启动时不自动注册
  if (ctx.earlySshUrls.length) { collectSshLinks(ctx.earlySshUrls); ctx.earlySshUrls = []; }
  collectSshLinks(ctx.initialArgv);
  await windows.createWindow();
}).catch(function (e) {
  MyLog.error('startup failed', e && e.message, e && e.stack);
  dialog.showErrorBox('HTerm 启动失败', e && e.message ? e.message : String(e));
  app.quit();
});

app.on('second-instance', function (event, commandLine) {
  var mainWindow = ctx.mainWindow;
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
  collectSshLinks(commandLine || []);
});

// macOS 通过 open-url 传递协议链接（Windows/Linux 走命令行参数）
app.on('open-url', function (event, url) {
  event.preventDefault();
  if (!app.isReady()) ctx.earlySshUrls.push(url);
  else collectSshLinks([url]);
});

app.on('activate', function () {
  if (BrowserWindow.getAllWindows().length === 0) windows.createWindow();
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', function (e) {
  if (ctx.isQuitting) return;
  var active = ctx.transfers && ctx.transfers.hasActive();
  if (active && !ctx.confirmedQuit) {
    if (!windows.confirmQuitWithTransfers(ctx.mainWindow)) {
      e.preventDefault();
      return;
    }
    ctx.confirmedQuit = true;
    try { ctx.transfers.cancelAll(); } catch (err) {}
  }
  ctx.isQuitting = true;
  closeAllRdpSessions();
  closeAllVncWindows();
  cleanupRdpTempFiles();
  try { if (ctx.remoteBridges) ctx.remoteBridges.closeAll(); } catch (err) {}
  try { if (ctx.sessions) ctx.sessions.disconnectAll(); } catch (err) {}
  try { if (ctx.xserverManager) ctx.xserverManager.stopAll(); } catch (err) {}
});
