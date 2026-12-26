'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, safeStorage, nativeImage, screen } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { Vault } = require('./module/vault');
const { KnownHosts } = require('./module/known_hosts');
const { SshSessionManager, defaultAgentPath } = require('./module/ssh_session');
const { XServerManager } = require('./module/xserver');
const sftpOps = require('./module/sftp_ops');
const localFs = require('./module/local_fs');
const hostRange = require('./module/host_range');
const { TransferQueue } = require('./module/transfer_queue');
const { AppError, toPublicError } = require('./util/errors');
const MyLog = require('./util/my_log');
const { rjoin, rdirname, rbasename, safeLocalName } = require('./util/path_util');
const { openSystemTerminal } = require('./util/system_terminal');
const { extractSshLinks } = require('./module/ssh_url');
const { RemoteBridgeManager } = require('./module/remote_bridge');
const rdpProxy = require('./module/rdp_proxy');
const { RdpTrustStore } = require('./module/rdp_trust');
const WindowState = require('./module/window_state');

const APP_NAME = 'HTerm';
const GITHUB_URL = 'https://github.com/xunxun10/hterm';

app.setName(APP_NAME);

var lastDownloadDir = '';
var minimalMode = false;
var theme = 'dark';
var sshProtocolEnabled = false;
var windowStates = {};
var pendingSshLinks = [];
var rendererReady = false;
var earlySshUrls = [];
var initialArgv = process.argv.slice();
var mainWindow = null;
var localDataDir = '';
var logDir = '';
var vault = null;
var knownHosts = null;
var sessions = null;
var xserverManager = null;
var transfers = null;
var remoteBridges = null;
var rdpTrust = null;
var rdpSessions = new Map();
var vncSessions = new Map();
var rdpTempFiles = new Set();
var isQuitting = false;
var confirmedQuit = false;
var handlers = {};
var gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
}

function sendEvent(name, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.webContents.send('hterm:event', { name: name, payload: payload });
  } catch (e) {}
}

function publicVaultStatus() {
  return vault.status();
}

function ensureUnlocked() {
  if (!vault || vault.status().locked) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请先解锁');
}

// 锁定保险箱时仅清理保险箱连接（及共用其密码的连接）对应的会话与传输
function vaultConnectionIdSet() {
  var ids = new Set();
  if (!vault) return ids;
  try {
    vault.listConnections().forEach(function (c) {
      if (c && c.requiresVault) ids.add(c.id);
    });
  } catch (e) {}
  return ids;
}

function cleanupForVaultLock() {
  var ids = vaultConnectionIdSet();
  if (!ids.size) return;
  if (transfers) transfers.cancelByConnectionIds(ids);
  closeRdpSessionsForConnections(ids);
  closeVncWindowsForConnections(ids);
  if (sessions) sessions.disconnectByConnectionIds(ids);
}

function wrap(name, fn) {
  handlers[name] = fn;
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

// ==================== 界面偏好（上次下载目录、窗口大小） ====================

function uiStatePath() {
  return path.join(localDataDir, 'ui-state.json');
}

function loadUiState() {
  lastDownloadDir = '';
  minimalMode = false;
  theme = 'dark';
  sshProtocolEnabled = false;
  windowStates = {};
  try {
    var data = JSON.parse(fs.readFileSync(uiStatePath(), 'utf8'));
    if (data && typeof data.lastDownloadDir === 'string' && data.lastDownloadDir.trim()) {
      lastDownloadDir = path.resolve(data.lastDownloadDir.trim());
    }
    if (data && data.minimalMode === true) minimalMode = true;
    if (data && data.theme === 'light') theme = 'light';
    if (data && data.sshProtocol === true) sshProtocolEnabled = true;
    if (data && data.windowStates && typeof data.windowStates === 'object') {
      ['main', 'vnc', 'rdp'].forEach(function (key) {
        var state = WindowState.normalize(data.windowStates[key]);
        if (state) windowStates[key] = state;
      });
    }
  } catch (e) {}
}

function saveUiState() {
  try {
    fs.writeFileSync(uiStatePath(), JSON.stringify({
      lastDownloadDir: lastDownloadDir,
      minimalMode: !!minimalMode,
      theme: theme,
      sshProtocol: !!sshProtocolEnabled,
      windowStates: windowStates
    }, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    MyLog.warn('save ui state failed', { error: e && e.message });
  }
}

function resolveSavedWindowState(key, minWidth, minHeight) {
  var saved = windowStates[key];
  if (!saved) return null;
  var displays = [];
  try { displays = screen.getAllDisplays(); } catch (e) {}
  var bounds = WindowState.clamp(saved, displays, { minWidth: minWidth, minHeight: minHeight });
  if (!bounds) return null;
  return { bounds: bounds, maximized: saved.maximized === true };
}

function captureWindowState(win, key) {
  if (!win || win.isDestroyed()) return false;
  var bounds;
  try {
    bounds = win.getNormalBounds();
  } catch (e) {
    try { bounds = win.getBounds(); } catch (err) { return false; }
  }
  var state = WindowState.normalize({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized: win.isMaximized()
  });
  if (!state) return false;
  windowStates[key] = state;
  return true;
}

function trackWindowState(win, key) {
  var timer = null;
  function saveNow() {
    if (timer) { clearTimeout(timer); timer = null; }
    captureWindowState(win, key);
    saveUiState();
  }
  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(function () {
      timer = null;
      captureWindowState(win, key);
      saveUiState();
    }, 400);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }
  ['resize', 'move', 'maximize', 'unmaximize'].forEach(function (evt) {
    win.on(evt, schedule);
  });
  win.on('close', saveNow);
  win.on('closed', function () {
    if (timer) { clearTimeout(timer); timer = null; }
  });
}

// ==================== ssh:// 协议唤起 ====================

function sshProtocolClientArgs() {
  // 开发模式（electron .）在 Windows 上必须把应用入口路径写入注册表命令行
  if (process.platform === 'win32' && !app.isPackaged) {
    return [process.argv[1] ? path.resolve(process.argv[1]) : __dirname];
  }
  return [];
}

function setSshProtocolClient(enabled) {
  try {
    var args = sshProtocolClientArgs();
    if (enabled) {
      if (process.platform === 'win32') return app.setAsDefaultProtocolClient('ssh', process.execPath, args);
      return app.setAsDefaultProtocolClient('ssh');
    }
    if (process.platform === 'win32') return app.removeAsDefaultProtocolClient('ssh', process.execPath, args);
    return app.removeAsDefaultProtocolClient('ssh');
  } catch (e) {
    MyLog.warn('ssh protocol register failed', { error: e && e.message });
    return false;
  }
}

function isSshProtocolClient() {
  try {
    if (process.platform === 'win32') return app.isDefaultProtocolClient('ssh', process.execPath, sshProtocolClientArgs());
    return app.isDefaultProtocolClient('ssh');
  } catch (e) { return false; }
}

function collectSshLinks(args) {
  if (!sshProtocolEnabled) return;
  var parsed = extractSshLinks(args);
  if (!parsed.length) return;
  parsed.forEach(function (item) {
    if (item.ok) {
      MyLog.info('ssh url received', { host: item.target.host, port: item.target.port, username: item.target.username });
    } else {
      MyLog.warn('ssh url rejected', { error: item.error });
    }
    if (pendingSshLinks.length < 20) pendingSshLinks.push(item);
  });
  notifySshLinks();
}

function notifySshLinks() {
  if (!pendingSshLinks.length) return;
  if (!rendererReady || !mainWindow || mainWindow.isDestroyed()) return;
  sendEvent('ssh:links-available', { count: pendingSshLinks.length });
}

function getLastDownloadDir() {
  if (lastDownloadDir) {
    try {
      if (fs.statSync(lastDownloadDir).isDirectory()) return lastDownloadDir;
    } catch (e) {}
  }
  try { return app.getPath('downloads'); } catch (e) {}
  return os.homedir();
}

function rememberDownloadDir(dir) {
  if (!dir) return;
  var resolved = path.resolve(String(dir));
  try {
    if (!fs.statSync(resolved).isDirectory()) resolved = path.dirname(resolved);
    if (!fs.statSync(resolved).isDirectory()) return;
  } catch (e) { return; }
  if (lastDownloadDir === resolved) return;
  lastDownloadDir = resolved;
  saveUiState();
}

wrap('ui:get', async function () {
  return {
    lastDownloadDir: getLastDownloadDir(),
    minimalMode: !!minimalMode,
    theme: theme,
    sshProtocol: !!sshProtocolEnabled,
    sshProtocolRegistered: sshProtocolEnabled ? isSshProtocolClient() : false
  };
});

wrap('system:set-ssh-protocol', async function (p) {
  var enabled = !!(p && p.enabled);
  if (enabled) {
    if (!setSshProtocolClient(true)) {
      throw new AppError('PROTOCOL_REGISTER_FAILED', '无法注册 ssh:// 协议，请检查系统权限或手动将 HTerm 设为 ssh 链接的默认程序');
    }
  } else {
    setSshProtocolClient(false);
    pendingSshLinks = [];
  }
  sshProtocolEnabled = enabled;
  saveUiState();
  MyLog.info('ssh protocol toggled', { enabled: enabled });
  return { enabled: sshProtocolEnabled, registered: enabled ? isSshProtocolClient() : false };
});

wrap('ssh:take-pending', async function () {
  var items = pendingSshLinks.slice();
  pendingSshLinks = [];
  return { items: items };
});

wrap('ui:set-minimal', async function (p) {
  minimalMode = !!(p && p.minimal);
  saveUiState();
  return { minimalMode: minimalMode };
});

wrap('ui:set-theme', async function (p) {
  var next = p && p.theme;
  if (next !== 'dark' && next !== 'light') throw new AppError('INVALID_ARGUMENT', '主题皮肤无效');
  theme = next;
  saveUiState();
  return { theme: theme };
});

// ==================== 保险箱 ====================

wrap('app:info', async function () {
  return {
    name: APP_NAME,
    version: app.getVersion(),
    platform: process.platform,
    isWindows: process.platform === 'win32',
    home: os.homedir(),
    agentPath: defaultAgentPath(),
    dataDir: localDataDir,
    logDir: logDir,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    arch: process.arch,
    supportsManagedX11: !!(xserverManager && xserverManager.isAvailable())
  };
});

wrap('vault:status', async function () {
  return publicVaultStatus();
});

wrap('vault:unlock-master', async function (p) {
  ensureVault();
  return await vault.unlockWithMaster(stringArg(p.password, '主密码', 512));
});

wrap('vault:unlock-auto', async function () {
  ensureVault();
  var ok = await vault.unlockAuto();
  return Object.assign({ success: ok }, vault.status());
});

wrap('vault:lock', async function () {
  ensureVault();
  var status = vault.lockVault();
  cleanupForVaultLock();
  return status;
});

wrap('vault:set-master', async function (p) {
  ensureUnlocked();
  return await vault.setMasterPassword(p.currentPassword || '', String(p.newPassword || ''));
});

wrap('vault:remove-master', async function (p) {
  ensureUnlocked();
  return await vault.removeMasterPassword(p.currentPassword || '');
});

function ensureVault() {
  if (!vault) throw new AppError('NOT_READY', '保险箱尚未初始化');
}

// ==================== 连接配置 ====================

wrap('connections:list', async function () {
  ensureUnlocked();
  return vault.listConnections();
});

wrap('connections:save', async function (p) {
  ensureUnlocked();
  if (!p || typeof p !== 'object') throw new AppError('INVALID_ARGUMENT', '参数错误');
  return vault.upsertConnection(p.profile || {}, p.secretUpdate || {});
});

wrap('connections:delete', async function (p) {
  ensureUnlocked();
  return vault.deleteConnection(stringArg(p.id, '连接 ID'));
});

wrap('connections:delete-many', async function (p) {
  ensureUnlocked();
  var ids = requireArray(p.ids, '连接 ID 列表');
  if (!ids.length) throw new AppError('INVALID_ARGUMENT', '请选择要删除的连接');
  if (ids.length > 10000) throw new AppError('INVALID_ARGUMENT', '一次删除的连接数量过多');
  return vault.deleteConnections(ids.map(function (id) { return stringArg(id, '连接 ID'); }));
});

wrap('connections:rename-group', async function (p) {
  ensureUnlocked();
  if (!p || typeof p !== 'object') throw new AppError('INVALID_ARGUMENT', '参数错误');
  return vault.renameGroup(stringArg(p.from, '原分组', 1024), stringArg(p.to, '新分组', 1024));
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
  return { text: vault.exportConnectionsText() };
});

wrap('connections:batch-save', async function (p) {
  ensureUnlocked();
  return vault.applyConnectionBatch(stringArg(p.text, '连接文本', 2 * 1024 * 1024), { deleteMissing: !!p.deleteMissing });
});

wrap('dialog:pick-key', async function () {
  var result = await dialog.showOpenDialog(mainWindow, {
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
  var result = await dialog.showOpenDialog(mainWindow, {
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
  var result = await dialog.showSaveDialog(mainWindow, {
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

// ==================== 终端与 SFTP ====================

wrap('term:open', async function (p) {
  ensureUnlocked();
  return await sessions.openTerm({
    connectionId: p.connectionId || '', sessionId: p.sessionId || '',
    cols: p.cols, rows: p.rows, secret: p.secret || null
  });
});

wrap('term:write', async function (p) {
  return sessions.writeTerm(stringArg(p.termId, '终端 ID'), typeof p.data === 'string' ? p.data : '');
});

wrap('term:resize', async function (p) {
  sessions.resizeTerm(stringArg(p.termId, '终端 ID'), p.cols, p.rows, p.width, p.height);
  return true;
});

wrap('term:close', async function (p) {
  sessions.closeTerm(stringArg(p.termId, '终端 ID'));
  return true;
});

wrap('sftp:open', async function (p) {
  ensureUnlocked();
  return await sessions.openSftp({
    connectionId: p.connectionId || '', sessionId: p.sessionId || '', secret: p.secret || null,
    jump: parseJumpArg(p.jump)
  });
});

wrap('sftp:home', async function (p) {
  ensureUnlocked();
  return await sessions.homeDir(stringArg(p.sessionId, '会话 ID'));
});

wrap('sftp:close', async function (p) {
  sessions.closeSftp(stringArg(p.sftpId, 'SFTP ID'));
  return true;
});

wrap('sftp:realpath', async function (p) {
  var e = sessions.getSftp(stringArg(p.sftpId, 'SFTP ID'));
  return await sftpOps.realpath(e.sftp, stringArg(p.path, '路径') || '.');
});

wrap('sftp:list', async function (p) {
  var e = sessions.getSftp(stringArg(p.sftpId, 'SFTP ID'));
  return await sftpOps.list(e.sftp, stringArg(p.path, '路径') || '.');
});

wrap('sftp:rename', async function (p) {
  var e = sessions.getSftp(stringArg(p.sftpId, 'SFTP ID'));
  var oldPath = stringArg(p.path, '路径');
  var name = stringArg(p.name, '名称').trim();
  if (!name || name === '.' || name === '..' || name.indexOf('/') >= 0 || /[\x00-\x1f]/.test(name)) {
    throw new AppError('INVALID_NAME', '名称不合法');
  }
  if (oldPath === '/' || oldPath === '.') throw new AppError('INVALID_ARGUMENT', '不能重命名该目录');
  var newPath = rjoin(rdirname(oldPath), name);
  if (newPath === oldPath) return { path: newPath };
  var exists = true;
  try { await sftpOps.lstat(e.sftp, newPath); } catch (err) { if (err.code === 'SFTP_NOT_FOUND') exists = false; else throw err; }
  if (exists) throw new AppError('SFTP_EXISTS', '目标名称已存在');
  await sftpOps.rename(e.sftp, oldPath, newPath);
  return { path: newPath };
});

wrap('ssh:probe-state', async function (p) {
  if (!sessions) throw new AppError('NOT_READY', 'SSH 服务尚未就绪');
  return await sessions.probeState(stringArg(p.sessionId, '会话 ID'), {
    mode: p.mode === 'nested' ? 'nested' : 'base',
    startHintMs: Number(p.startHintMs) || 0
  });
});

wrap('ssh:control-open', async function (p) {
  ensureUnlocked();
  return await sessions.openControl(parseJumpArg(p.jump), p.secret || null);
});

wrap('ssh:session-retain', async function (p) {
  return sessions.retainSession(stringArg(p.sessionId, '会话 ID'));
});

wrap('ssh:session-release', async function (p) {
  return sessions.releaseSession(stringArg(p.sessionId, '会话 ID'), stringArg(p.holdId, '持有令牌'));
});

// ==================== VNC / 远程桌面（Linux） ====================

function vncSessionForSender(event) {
  if (!event || !event.sender) return null;
  var found = null;
  vncSessions.forEach(function (s) {
    if (found) return;
    if (s.window && !s.window.isDestroyed() && s.window.webContents === event.sender) found = s;
  });
  return found;
}

function closeVncSessionsMatching(predicate) {
  var list = [];
  vncSessions.forEach(function (s, id) {
    if (predicate(s)) {
      list.push(s);
      vncSessions.delete(id);
    }
  });
  var changed = false;
  list.forEach(function (s) {
    try {
      if (captureWindowState(s.window, 'vnc')) changed = true;
    } catch (e) {}
    try { if (s.bridgeSessionId && remoteBridges) remoteBridges.closeSession(s.bridgeSessionId); } catch (e) {}
    try { if (s.window && !s.window.isDestroyed()) s.window.destroy(); } catch (e) {}
  });
  if (changed) saveUiState();
}

function closeAllVncWindows() {
  closeVncSessionsMatching(function () { return true; });
}

function closeVncWindowsForConnections(ids) {
  if (!ids || !ids.size) return;
  closeVncSessionsMatching(function (s) { return !!(s && s.connectionId && ids.has(s.connectionId)); });
}

function vncWindowConfig(session) {
  var cfg = session.config;
  return {
    wsUrl: cfg.wsUrl,
    password: cfg.password,
    username: cfg.username || '',
    host: cfg.host,
    port: cfg.port,
    name: cfg.name || '',
    destination: rdpProxy.formatHostPort(cfg.host, cfg.port)
  };
}

wrap('remote:vnc-open', async function (p) {
  ensureUnlocked();
  var connId = stringArg(p.connectionId, '连接 ID');
  var conn = vault.getConnectionForConnect(connId);
  var profile = conn.profile || {};
  if ((profile.protocol || 'ssh') !== 'vnc') throw new AppError('INVALID_PROFILE', '该连接不是 VNC 连接');

  var existing = null;
  vncSessions.forEach(function (s) {
    if (!existing && s.connectionId === connId && s.window && !s.window.isDestroyed()) existing = s;
  });
  if (existing) {
    try {
      if (existing.window.isMinimized()) existing.window.restore();
      existing.window.show();
      existing.window.focus();
    } catch (e) {}
    return { reused: true };
  }
  if (p.checkExisting) return { reused: false };

  var host = String(profile.host || '').trim();
  var port = parseInt(profile.port, 10) || 5900;
  if (!host) throw new AppError('INVALID_PROFILE', 'VNC 连接缺少主机地址');
  var password = '';
  if (p.secret && typeof p.secret.password === 'string') password = p.secret.password;
  else if (conn.secret && typeof conn.secret.password === 'string') password = conn.secret.password;
  var opened = await remoteBridges.openVnc({ host: host, port: port });
  var sessionId = crypto.randomUUID();
  var saved = resolveSavedWindowState('vnc', 640, 480);
  var winOptions = {
    width: saved ? saved.bounds.width : 1000,
    height: saved ? saved.bounds.height : 720,
    minWidth: 640,
    minHeight: 480,
    title: 'VNC - ' + (profile.name || ((profile.username ? profile.username + '@' : '') + host)),
    backgroundColor: theme === 'light' ? '#f2f6fb' : '#0a1120',
    icon: resolveWindowIcon(),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload_vnc.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false
    }
  };
  if (saved) {
    winOptions.x = saved.bounds.x;
    winOptions.y = saved.bounds.y;
  }
  var win = new BrowserWindow(winOptions);
  trackWindowState(win, 'vnc');
  var session = {
    id: sessionId,
    connectionId: connId,
    window: win,
    bridgeSessionId: opened.sessionId,
    config: {
      wsUrl: opened.wsUrl,
      password: password,
      username: profile.username || '',
      host: host,
      port: port,
      name: profile.name || ''
    }
  };
  vncSessions.set(sessionId, session);
  function cleanup() {
    var current = vncSessions.get(sessionId);
    if (!current) return;
    vncSessions.delete(sessionId);
    try { if (current.bridgeSessionId && remoteBridges) remoteBridges.closeSession(current.bridgeSessionId); } catch (e) {}
  }
  win.on('closed', cleanup);
  win.once('ready-to-show', function () {
    try {
      if (win.isDestroyed()) return;
      if (saved && saved.maximized) win.maximize();
      win.show();
    } catch (e) {}
  });
  win.webContents.on('will-navigate', function (e) { e.preventDefault(); });
  win.webContents.setWindowOpenHandler(function () { return { action: 'deny' }; });
  win.webContents.on('before-input-event', function (event, input) {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      if (!win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (!app.isPackaged && input.key === 'F12') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  try {
    await win.loadFile(path.join(__dirname, 'res/remote/vnc.html'));
  } catch (e) {
    cleanup();
    try { if (!win.isDestroyed()) win.destroy(); } catch (err) {}
    throw new AppError('VNC_WINDOW_FAILED', '打开 VNC 窗口失败：' + ((e && e.message) || e));
  }
  MyLog.info('vnc window opened', { connectionId: connId, host: host, port: port });
  return { opened: true };
});

wrap('vnc:get-config', async function (p, event) {
  ensureUnlocked();
  var s = vncSessionForSender(event);
  if (!s) throw new AppError('VNC_SESSION_CLOSED', 'VNC 会话已关闭');
  return vncWindowConfig(s);
});

wrap('vnc:reconnect', async function (p, event) {
  ensureUnlocked();
  var s = vncSessionForSender(event);
  if (!s) throw new AppError('VNC_SESSION_CLOSED', 'VNC 会话已关闭');
  if (p && p.secret && typeof p.secret.password === 'string') s.config.password = p.secret.password;
  if (s.bridgeSessionId && remoteBridges) remoteBridges.closeSession(s.bridgeSessionId);
  s.bridgeSessionId = '';
  var opened = await remoteBridges.openVnc({ host: s.config.host, port: s.config.port });
  s.bridgeSessionId = opened.sessionId;
  s.config.wsUrl = opened.wsUrl;
  return vncWindowConfig(s);
});

wrap('vnc:fullscreen', async function (p, event) {
  var s = vncSessionForSender(event);
  if (!s || !s.window || s.window.isDestroyed()) return { fullscreen: false };
  var next = !s.window.isFullScreen();
  s.window.setFullScreen(next);
  return { fullscreen: next };
});

wrap('vnc:close', async function (p, event) {
  var s = vncSessionForSender(event);
  if (s && s.window && !s.window.isDestroyed()) s.window.close();
  return true;
});

function rdpSessionForSender(event) {
  if (!event || !event.sender) return null;
  var found = null;
  rdpSessions.forEach(function (s) {
    if (found) return;
    if (s.window && !s.window.isDestroyed() && s.window.webContents === event.sender) found = s;
  });
  return found;
}

function rdpCertDetails(info, previousFingerprint) {
  return {
    host: info.host,
    port: info.port,
    fingerprint256: info.fingerprint256,
    previousFingerprint256: previousFingerprint || '',
    subject: info.subject || '',
    issuer: info.issuer || '',
    validFrom: info.validFrom || '',
    validTo: info.validTo || ''
  };
}

function closeRdpSessionsMatching(predicate) {
  var list = [];
  rdpSessions.forEach(function (s, id) {
    if (predicate(s)) {
      list.push(s);
      rdpSessions.delete(id);
    }
  });
  var changed = false;
  list.forEach(function (s) {
    try {
      if (captureWindowState(s.window, 'rdp')) changed = true;
    } catch (e) {}
    try { if (s.proxy) s.proxy.close(); } catch (e) {}
    try { if (s.window && !s.window.isDestroyed()) s.window.destroy(); } catch (e) {}
  });
  if (changed) saveUiState();
}

function closeAllRdpSessions() {
  closeRdpSessionsMatching(function () { return true; });
}

function closeRdpSessionsForConnections(ids) {
  if (!ids || !ids.size) return;
  closeRdpSessionsMatching(function (s) { return !!(s && s.connectionId && ids.has(s.connectionId)); });
}

function cleanupRdpTempFiles() {
  rdpTempFiles.forEach(function (file) {
    try { fs.unlinkSync(file); } catch (e) {}
  });
  rdpTempFiles.clear();
}

function launchWindowsMstsc(profile) {
  var host = String(profile.host || '').trim();
  var port = parseInt(profile.port, 10) || 3389;
  if (!host) throw new AppError('INVALID_PROFILE', '远程桌面连接缺少主机地址');
  var username = String(profile.username || '').trim();
  var domain = String(profile.domain || '').trim();
  if (domain && username && username.indexOf('\\') < 0) username = domain + '\\' + username;
  var address = host.indexOf(':') >= 0 && host.charAt(0) !== '[' ? '[' + host + ']:' + port : host + ':' + port;
  var lines = [
    'full address:s:' + address,
    'prompt for credentials:i:1',
    'authentication level:i:2',
    'enablecredsspsupport:i:1',
    'screen mode id:i:1',
    'desktopwidth:i:1280',
    'desktopheight:i:800',
    'smart sizing:i:1',
    'redirectclipboard:i:1'
  ];
  if (username) lines.push('username:s:' + username);
  var tempPath = path.join(os.tmpdir(), 'hterm-rdp-' + crypto.randomUUID() + '.rdp');
  try {
    // mstsc 的 .rdp 文件使用带 BOM 的 UTF-16LE 以兼容非 ASCII 用户名/域名
    var content = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le')]);
    fs.writeFileSync(tempPath, content, { mode: 0o600 });
  } catch (e) {
    throw new AppError('RDP_LAUNCH_FAILED', '创建远程桌面临时配置失败：' + ((e && e.message) || e));
  }
  rdpTempFiles.add(tempPath);
  var exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe');
  if (!fs.existsSync(exe)) exe = 'mstsc.exe';
  try {
    var proc = childProcess.spawn(exe, [tempPath], { detached: true, stdio: 'ignore', windowsHide: false });
    proc.on('error', function (err) {
      MyLog.warn('mstsc launch failed', err && err.message);
      try { fs.unlinkSync(tempPath); } catch (e) {}
      rdpTempFiles.delete(tempPath);
    });
    proc.unref();
  } catch (e) {
    try { fs.unlinkSync(tempPath); } catch (err) {}
    rdpTempFiles.delete(tempPath);
    throw new AppError('RDP_LAUNCH_FAILED', '启动系统远程桌面（mstsc）失败：' + ((e && e.message) || e));
  }
  setTimeout(function () {
    try { fs.unlinkSync(tempPath); } catch (e) {}
    rdpTempFiles.delete(tempPath);
  }, 15000).unref();
  MyLog.info('mstsc launched', { host: host, port: port });
  return { launched: true, program: 'mstsc.exe' };
}

function resolveWindowIcon() {
  var iconPath = process.platform === 'win32' ? path.join(__dirname, 'res/img/hterm.ico') : path.join(__dirname, 'res/img/hterm.png');
  try {
    if (fs.existsSync(iconPath)) return nativeImage.createFromPath(iconPath);
  } catch (e) {}
  return undefined;
}

wrap('remote:rdp-open', async function (p) {
  ensureUnlocked();
  var connId = stringArg(p.connectionId, '连接 ID');
  var conn = vault.getConnectionForConnect(connId);
  var profile = conn.profile || {};
  if ((profile.protocol || 'ssh') !== 'rdp') throw new AppError('INVALID_PROFILE', '该连接不是远程桌面连接');
  var existing = null;
  rdpSessions.forEach(function (s) {
    if (!existing && s.connectionId === connId && s.window && !s.window.isDestroyed()) existing = s;
  });
  if (existing) {
    try {
      if (existing.window.isMinimized()) existing.window.restore();
      existing.window.show();
      existing.window.focus();
    } catch (e) {}
    return { reused: true };
  }
  if (p.checkExisting) return { reused: false };
  if (process.platform === 'win32') {
    return launchWindowsMstsc(profile);
  }
  if (process.platform !== 'linux') {
    throw new AppError('UNSUPPORTED_PLATFORM', '当前系统暂不支持内置远程桌面（仅 Linux 内置，Windows 调用系统 mstsc）');
  }

  var host = String(profile.host || '').trim();
  var port = parseInt(profile.port, 10) || 3389;
  var username = String(profile.username || '').trim();
  var domain = String(profile.domain || '').trim();
  if (!host || !username) throw new AppError('INVALID_PROFILE', '远程桌面连接缺少主机或用户名');
  var password = '';
  if (p.secret && typeof p.secret.password === 'string' && p.secret.password.length > 0) password = p.secret.password;
  else if (conn.secret && typeof conn.secret.password === 'string') password = conn.secret.password;
  if (!password) throw new AppError('AUTH_REQUIRED', '需要输入远程桌面密码', { connectionId: connId, kind: 'password' });

  var certInfo = await rdpProxy.probeRdpCertificate(host, port);
  var trust = rdpTrust.check(host, port, certInfo.fingerprint256);
  if (trust.status === 'unknown' && !p.trustHost) {
    throw new AppError('RDP_CERT_UNKNOWN', '首次连接该远程桌面，需要确认服务器证书指纹', rdpCertDetails(certInfo, ''));
  }
  if (trust.status === 'changed' && !p.replaceCert) {
    throw new AppError('RDP_CERT_CHANGED', '远程桌面服务器证书已变化，可能存在中间人攻击', rdpCertDetails(certInfo, trust.entry.fingerprint256));
  }
  if (trust.status === 'unknown' || (trust.status === 'changed' && p.replaceCert)) {
    rdpTrust.trust(host, port, certInfo);
  }
  var expectedFp = trust.status === 'match' ? trust.entry.fingerprint256 : certInfo.fingerprint256;

  var proxyToken = crypto.randomBytes(24).toString('hex');
  var proxy = new rdpProxy.RdpProxyServer({
    host: host, port: port, token: proxyToken, expectedFingerprint: expectedFp
  });
  var started = await proxy.start();
  var sessionId = crypto.randomUUID();
  var config = {
    destination: rdpProxy.formatHostPort(host, port),
    proxyAddress: started.url,
    authToken: proxyToken,
    username: username,
    password: password,
    domain: domain,
    host: host,
    port: port
  };
  var saved = resolveSavedWindowState('rdp', 800, 600);
  var winOptions = {
    width: saved ? saved.bounds.width : 1280,
    height: saved ? saved.bounds.height : 820,
    minWidth: 800,
    minHeight: 600,
    title: '远程桌面 - ' + (profile.name || (username + '@' + host)),
    backgroundColor: theme === 'light' ? '#f2f6fb' : '#0a1120',
    icon: resolveWindowIcon(),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload_rdp.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false
    }
  };
  if (saved) {
    winOptions.x = saved.bounds.x;
    winOptions.y = saved.bounds.y;
  }
  var win = new BrowserWindow(winOptions);
  trackWindowState(win, 'rdp');
  var session = { id: sessionId, connectionId: connId, window: win, proxy: proxy, config: config };
  rdpSessions.set(sessionId, session);
  function cleanup() {
    var current = rdpSessions.get(sessionId);
    if (!current) return;
    rdpSessions.delete(sessionId);
    try { current.proxy.close(); } catch (e) {}
  }
  win.on('closed', cleanup);
  win.once('ready-to-show', function () {
    try {
      if (win.isDestroyed()) return;
      if (saved && saved.maximized) win.maximize();
      win.show();
    } catch (e) {}
  });
  win.webContents.on('will-navigate', function (e) { e.preventDefault(); });
  win.webContents.setWindowOpenHandler(function () { return { action: 'deny' }; });
  win.webContents.on('before-input-event', function (event, input) {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      if (!win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
    } else if (!app.isPackaged && input.key === 'F12') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  try {
    await win.loadFile(path.join(__dirname, 'res/remote/rdp.html'));
  } catch (e) {
    cleanup();
    try { if (!win.isDestroyed()) win.destroy(); } catch (err) {}
    throw new AppError('RDP_WINDOW_FAILED', '打开远程桌面窗口失败：' + ((e && e.message) || e));
  }
  MyLog.info('rdp window opened', { connectionId: connId, host: host, port: port });
  return { opened: true };
});

wrap('rdp:get-config', async function (p, event) {
  ensureUnlocked();
  var s = rdpSessionForSender(event);
  if (!s) throw new AppError('RDP_SESSION_CLOSED', '远程桌面会话已关闭');
  var cfg = s.config;
  return {
    destination: cfg.destination,
    proxyAddress: cfg.proxyAddress,
    authToken: cfg.authToken,
    username: cfg.username,
    password: cfg.password,
    domain: cfg.domain || '',
    host: cfg.host,
    port: cfg.port
  };
});

wrap('rdp:fullscreen', async function (p, event) {
  var s = rdpSessionForSender(event);
  if (!s || !s.window || s.window.isDestroyed()) return { fullscreen: false };
  var next = !s.window.isFullScreen();
  s.window.setFullScreen(next);
  return { fullscreen: next };
});

wrap('rdp:close', async function (p, event) {
  var s = rdpSessionForSender(event);
  if (s && s.window && !s.window.isDestroyed()) s.window.close();
  return true;
});

wrap('ssh:trust-host', async function (p) {
  var host = stringArg(p.host, '主机').trim();
  var port = parseInt(p.port, 10) || 22;
  if (!host || /[\s\u0000-\u001f]/.test(host)) throw new AppError('INVALID_ARGUMENT', '缺少或非法的主机名');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AppError('INVALID_ARGUMENT', '端口不合法');
  var info = { keyType: stringArg(p.keyType, '密钥类型'), blob: stringArg(p.blob, '主机密钥') };
  if (!info.keyType || !info.blob) throw new AppError('INVALID_ARGUMENT', '缺少主机密钥信息');
  var result = knownHosts.trust(host, port, info, !!p.replace);
  MyLog.info('host key trusted', { host: host, port: port, keyType: result.keyType, fingerprint: result.fingerprint, replace: !!p.replace });
  return result;
});

// ==================== 传输队列 ====================

wrap('transfer:add', async function (p) {
  ensureUnlocked();
  var params = Object.assign({}, p || {});
  if (params.jump) params.jump = parseJumpArg(params.jump);
  return transfers.addJob(params);
});

wrap('transfer:list', async function () {
  return transfers.list();
});

wrap('transfer:cancel', async function (p) {
  return transfers.cancel(stringArg(p.id, '任务 ID'));
});

wrap('transfer:retry', async function (p) {
  ensureUnlocked();
  return transfers.retryJob(stringArg(p.id, '任务 ID'));
});

wrap('transfer:resolve', async function (p) {
  return transfers.resolveConflict(stringArg(p.id, '任务 ID'), stringArg(p.conflictId, '冲突 ID'), stringArg(p.action, '操作'), !!p.applyAll);
});

wrap('transfer:clear-finished', async function () {
  transfers.clearFinished();
  return true;
});

// ==================== 本地文件 ====================

wrap('local:shortcuts', async function () {
  return localFs.getShortcuts();
});

wrap('local:list', async function (p) {
  return await localFs.listLocal(p.path, !!p.showHidden);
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
  var conn = vault.getConnectionForConnect(stringArg(p.connectionId, '连接 ID'));
  return await openSystemTerminal(conn.profile);
});

wrap('system:open-url', async function (p) {
  var url = stringArg(p.url, '链接', 500);
  if (url !== GITHUB_URL) throw new AppError('INVALID_ARGUMENT', '不支持的链接');
  await shell.openExternal(url);
  return true;
});

wrap('system:open-log-dir', async function () {
  var err = await shell.openPath(logDir);
  if (err) throw new AppError('OPEN_FAILED', '无法打开日志目录: ' + err);
  return true;
});

wrap('system:open-data-dir', async function () {
  var err = await shell.openPath(localDataDir);
  if (err) throw new AppError('OPEN_FAILED', '无法打开数据目录: ' + err);
  return true;
});

wrap('system:open-devtools', async function (p, event) {
  var win = (event && event.sender && BrowserWindow.fromWebContents(event.sender)) || mainWindow;
  if (!win || win.isDestroyed()) throw new AppError('OPEN_FAILED', '当前窗口不可用');
  var wc = win.webContents;
  if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: 'detach' });
  else if (wc.devToolsWebContents) wc.devToolsWebContents.focus();
  return true;
});

// ==================== 初始化 ====================

function createMenu() {
  var template = [
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载界面', role: 'reload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' }
      ]
    }
  ];
  // 仅在开发模式（未打包）显示开发者工具
  if (app.isPackaged) {
    template[1].submenu = template[1].submenu.filter(function (item) { return item.role !== 'toggleDevTools' && item.role !== 'reload'; });
    template[1].submenu = template[1].submenu.filter(function (item) { return item.type !== 'separator'; });
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// 保险库初始化与窗口创建并行；依赖保险库的 IPC 调用会等待该 Promise
var vaultReady = null;
var PRE_VAULT_CHANNELS = {
  'app:info': true, 'local:shortcuts': true, 'ui:get': true,
  'ui:set-minimal': true, 'ui:set-theme': true, 'ssh:take-pending': true
};

function initBackend() {
  localDataDir = process.env.HTERM_DATA_DIR || path.join(app.getPath('userData'), 'hterm.local');
  logDir = path.join(localDataDir, 'logs');
  fs.mkdirSync(localDataDir, { recursive: true, mode: 0o700 });
  loadUiState();
  MyLog.init(logDir);
  MyLog.info('app starting', { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, arch: process.arch });
  knownHosts = new KnownHosts();
  remoteBridges = new RemoteBridgeManager();
  xserverManager = new XServerManager({
    platform: process.platform,
    resourcesPath: process.resourcesPath,
    appRoot: __dirname,
    tempRoot: path.join(localDataDir, 'x11-tmp')
  });
  try { xserverManager.cleanStale(); } catch (e) {}
  process.on('exit', function () {
    try { if (xserverManager) xserverManager.stopAll(); } catch (err) {}
  });
  rdpTrust = new RdpTrustStore(path.join(localDataDir, 'rdp_known_hosts.json'));
  vault = new Vault({
    file: path.join(localDataDir, 'vault.json'),
    safeStorage: safeStorage,
    platform: process.platform,
    // 主密码模式解锁 12 小时后自动锁定：断开终端/远程桌面/传输并通知渲染进程
    onAutoLock: function (status) {
      cleanupForVaultLock();
      MyLog.info('vault auto locked: master password session timeout');
      sendEvent('vault:auto-locked', status);
    }
  });
  sessions = new SshSessionManager({
    vault: vault,
    knownHosts: knownHosts,
    emit: sendEvent,
    x11: { xserver: xserverManager }
  });
  transfers = new TransferQueue({ sessions: sessions, emit: sendEvent });
  // 延后到下一微任务开始初始化，让窗口创建与页面加载先启动
  vaultReady = Promise.resolve().then(function () {
    return vault.init();
  }).catch(function (e) {
    MyLog.error('vault init failed', e);
    // 保险箱损坏时仍启动界面，由解锁窗口提示重置
  });
  return vaultReady;
}

async function createWindow() {
  rendererReady = false;
  var icon = resolveWindowIcon();
  var saved = resolveSavedWindowState('main', 1040, 660);
  var winOptions = {
    width: saved ? saved.bounds.width : 1360,
    height: saved ? saved.bounds.height : 860,
    minWidth: 1040,
    minHeight: 660,
    backgroundColor: theme === 'light' ? '#f2f6fb' : '#0b1220',
    icon: icon,
    title: 'HTerm',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false
    }
  };
  if (saved) {
    winOptions.x = saved.bounds.x;
    winOptions.y = saved.bounds.y;
  }
  mainWindow = new BrowserWindow(winOptions);
  trackWindowState(mainWindow, 'main');
  mainWindow.once('ready-to-show', function () {
    if (!mainWindow) return;
    if (saved && saved.maximized) { try { mainWindow.maximize(); } catch (e) {} }
    mainWindow.show();
  });
  mainWindow.on('close', function (e) {
    if (isQuitting || confirmedQuit) return;
    if (transfers && transfers.hasActive()) {
      if (!confirmQuitWithTransfers(mainWindow)) { e.preventDefault(); return; }
      confirmedQuit = true;
      try { transfers.cancelAll(); } catch (err) {}
    }
  });
  mainWindow.on('closed', function () {
    mainWindow = null;
    rendererReady = false;
    closeAllRdpSessions();
    closeAllVncWindows();
    if (remoteBridges) remoteBridges.closeAll();
  });
  mainWindow.webContents.on('did-finish-load', function () {
    rendererReady = true;
    notifySshLinks();
  });
  mainWindow.webContents.on('will-navigate', function (e) { e.preventDefault(); });
  mainWindow.webContents.setWindowOpenHandler(function () { return { action: 'deny' }; });
  mainWindow.webContents.on('before-input-event', function (event, input) {
    // 开发模式 F12 打开开发者工具
    if (!app.isPackaged && input.type === 'keyDown' && input.key === 'F12') {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
  createMenu();
  await mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

ipcMain.on('hterm:term-write', function (event, msg) {
  if (!msg || typeof msg.termId !== 'string' || typeof msg.data !== 'string' || !sessions) return;
  try { sessions.writeTerm(msg.termId, msg.data); } catch (e) {}
});

ipcMain.handle('hterm:invoke', async function (event, msg) {
  try {
    if (!msg || typeof msg.channel !== 'string' || !Object.prototype.hasOwnProperty.call(handlers, msg.channel)) {
      throw new AppError('UNKNOWN_CHANNEL', '未知的接口调用');
    }
    if (vaultReady && !PRE_VAULT_CHANNELS[msg.channel]) await vaultReady;
    var data = await handlers[msg.channel](msg.payload || {}, event);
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
  initBackend();
  // 仅在用户点击“注册”时才写入系统协议注册表，启动时不自动注册
  if (earlySshUrls.length) { collectSshLinks(earlySshUrls); earlySshUrls = []; }
  collectSshLinks(initialArgv);
  await createWindow();
}).catch(function (e) {
  MyLog.error('startup failed', e && e.message, e && e.stack);
  dialog.showErrorBox('HTerm 启动失败', e && e.message ? e.message : String(e));
  app.quit();
});

app.on('second-instance', function (event, commandLine) {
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
  if (!app.isReady()) earlySshUrls.push(url);
  else collectSshLinks([url]);
});

app.on('activate', function () {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

function confirmQuitWithTransfers(parent) {
  var opts = {
    type: 'warning',
    title: '传输进行中',
    message: '仍有文件正在传输，退出将中断这些传输。',
    detail: '确定要取消这些传输并退出 HTerm 吗？',
    buttons: ['取消', '仍然退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  };
  var choice;
  try {
    choice = (parent && !parent.isDestroyed()) ? dialog.showMessageBoxSync(parent, opts) : dialog.showMessageBoxSync(opts);
  } catch (e) {
    return false;
  }
  return choice === 1;
}

app.on('before-quit', function (e) {
  if (isQuitting) return;
  var active = transfers && transfers.hasActive();
  if (active && !confirmedQuit) {
    if (!confirmQuitWithTransfers(mainWindow)) {
      e.preventDefault();
      return;
    }
    confirmedQuit = true;
    try { transfers.cancelAll(); } catch (err) {}
  }
  isQuitting = true;
  closeAllRdpSessions();
  closeAllVncWindows();
  cleanupRdpTempFiles();
  try { if (remoteBridges) remoteBridges.closeAll(); } catch (err) {}
  try { if (sessions) sessions.disconnectAll(); } catch (err) {}
  try { if (xserverManager) xserverManager.stopAll(); } catch (err) {}
});
