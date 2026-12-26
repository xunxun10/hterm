'use strict';

const fs = require('fs');
const path = require('path');
const { app, nativeImage } = require('electron');
const { AppError } = require('../../util/errors');

const ROOT_DIR = path.join(__dirname, '..', '..');
const APP_NAME = 'HTerm';
const GITHUB_URL = 'https://github.com/xunxun10/hterm';

/** 主进程共享状态与基础工具；拆分后的主进程模块统一读写此上下文 */
const ctx = {
  ROOT_DIR: ROOT_DIR,
  APP_NAME: APP_NAME,
  GITHUB_URL: GITHUB_URL,
  lastDownloadDir: '',
  minimalMode: false,
  theme: 'dark',
  sshProtocolEnabled: false,
  collapsedGroups: [],
  windowStates: {},
  pendingSshLinks: [],
  rendererReady: false,
  earlySshUrls: [],
  initialArgv: process.argv.slice(),
  mainWindow: null,
  localDataDir: '',
  logDir: '',
  vault: null,
  knownHosts: null,
  sessions: null,
  xserverManager: null,
  transfers: null,
  remoteBridges: null,
  rdpTrust: null,
  rdpSessions: new Map(),
  vncSessions: new Map(),
  rdpTempFiles: new Set(),
  isQuitting: false,
  confirmedQuit: false,
  handlers: {},
  vaultReady: null,
  gotLock: app.requestSingleInstanceLock()
};

app.setName(APP_NAME);

if (!ctx.gotLock) {
  app.quit();
}

function sendEvent(name, payload) {
  var win = ctx.mainWindow;
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send('hterm:event', { name: name, payload: payload });
  } catch (e) {}
}

function publicVaultStatus() {
  return ctx.vault.status();
}

function ensureVault() {
  if (!ctx.vault) throw new AppError('NOT_READY', '保险箱尚未初始化');
}

function ensureUnlocked() {
  if (!ctx.vault || ctx.vault.status().locked) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请先解锁');
}

// 锁定保险箱时仅清理保险箱连接（及共用其密码的连接）对应的会话与传输
function vaultConnectionIdSet() {
  var ids = new Set();
  if (!ctx.vault) return ids;
  try {
    ctx.vault.listConnections().forEach(function (c) {
      if (c && c.requiresVault) ids.add(c.id);
    });
  } catch (e) {}
  return ids;
}

function cleanupForVaultLock() {
  var ids = vaultConnectionIdSet();
  if (!ids.size) return;
  if (ctx.transfers) ctx.transfers.cancelByConnectionIds(ids);
  if (typeof ctx.closeRdpSessionsForConnections === 'function') ctx.closeRdpSessionsForConnections(ids);
  if (typeof ctx.closeVncWindowsForConnections === 'function') ctx.closeVncWindowsForConnections(ids);
  if (ctx.sessions) ctx.sessions.disconnectByConnectionIds(ids);
}

function wrap(name, fn) {
  ctx.handlers[name] = fn;
}

function stringArg(v, field, maxLen) {
  if (v === undefined || v === null) return '';
  var s = String(v);
  if (maxLen && s.length > maxLen) throw new AppError('INVALID_ARGUMENT', (field || '参数') + '过长');
  return s;
}

function requireArray(v, field) {
  if (!Array.isArray(v)) throw new AppError('INVALID_ARGUMENT', (field || '参数') + '格式错误');
  return v;
}

/** 嵌套 SSH 目标：在已有会话上通过 direct-tcpip 转发到下一台主机 */
function parseJumpArg(v) {
  if (!v || typeof v !== 'object') return null;
  var sessionId = stringArg(v.sessionId, '原 SSH 会话 ID', 128).trim();
  var host = stringArg(v.host, '目标主机', 512).trim();
  var username = stringArg(v.username, '目标用户名', 256).trim();
  var port = parseInt(v.port, 10) || 22;
  var connectionId = stringArg(v.connectionId, '连接 ID', 128).trim();
  if (!sessionId || !host || !username) throw new AppError('INVALID_ARGUMENT', 'SSH 目标参数不完整');
  if (port < 1 || port > 65535) throw new AppError('INVALID_ARGUMENT', 'SSH 目标端口无效');
  return { sessionId: sessionId, connectionId: connectionId, host: host, port: port, username: username };
}

function resolveWindowIcon() {
  var iconPath = process.platform === 'win32'
    ? path.join(ROOT_DIR, 'res/img/hterm.ico')
    : path.join(ROOT_DIR, 'res/img/hterm.png');
  try {
    if (fs.existsSync(iconPath)) return nativeImage.createFromPath(iconPath);
  } catch (e) {}
  return undefined;
}

Object.assign(ctx, {
  AppError: AppError,
  sendEvent: sendEvent,
  publicVaultStatus: publicVaultStatus,
  ensureVault: ensureVault,
  ensureUnlocked: ensureUnlocked,
  vaultConnectionIdSet: vaultConnectionIdSet,
  cleanupForVaultLock: cleanupForVaultLock,
  wrap: wrap,
  stringArg: stringArg,
  requireArray: requireArray,
  parseJumpArg: parseJumpArg,
  resolveWindowIcon: resolveWindowIcon
});

module.exports = ctx;
