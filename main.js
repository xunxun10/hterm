'use strict';

const { app, BrowserWindow, ipcMain, dialog, Menu, shell, clipboard, safeStorage, nativeImage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vault } = require('./module/vault');
const { KnownHosts } = require('./module/known_hosts');
const { SshSessionManager, defaultAgentPath } = require('./module/ssh_session');
const sftpOps = require('./module/sftp_ops');
const localFs = require('./module/local_fs');
const hostRange = require('./module/host_range');
const { TransferQueue } = require('./module/transfer_queue');
const { AppError, toPublicError } = require('./util/errors');
const MyLog = require('./util/my_log');
const { rjoin, rdirname, rbasename, safeLocalName } = require('./util/path_util');
const { openSystemTerminal } = require('./util/system_terminal');
const { extractSshLinks } = require('./module/ssh_url');

const APP_NAME = 'HTerm';
const GITHUB_URL = 'https://github.com/xunxun10/hterm';

app.setName(APP_NAME);

var lastDownloadDir = '';
var minimalMode = false;
var theme = 'dark';
var sshProtocolEnabled = false;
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
var transfers = null;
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
  if (!vault || vault.status().locked) throw new AppError('VAULT_LOCKED', '保险库已锁定，请先解锁');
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

// ==================== 界面偏好（上次下载目录） ====================

function uiStatePath() {
  return path.join(localDataDir, 'ui-state.json');
}

function loadUiState() {
  lastDownloadDir = '';
  minimalMode = false;
  theme = 'dark';
  sshProtocolEnabled = false;
  try {
    var data = JSON.parse(fs.readFileSync(uiStatePath(), 'utf8'));
    if (data && typeof data.lastDownloadDir === 'string' && data.lastDownloadDir.trim()) {
      lastDownloadDir = path.resolve(data.lastDownloadDir.trim());
    }
    if (data && data.minimalMode === true) minimalMode = true;
    if (data && data.theme === 'light') theme = 'light';
    if (data && data.sshProtocol === true) sshProtocolEnabled = true;
  } catch (e) {}
}

function saveUiState() {
  try {
    fs.writeFileSync(uiStatePath(), JSON.stringify({
      lastDownloadDir: lastDownloadDir,
      minimalMode: !!minimalMode,
      theme: theme,
      sshProtocol: !!sshProtocolEnabled
    }, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    MyLog.warn('save ui state failed', { error: e && e.message });
  }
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

// ==================== 保险库 ====================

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
    arch: process.arch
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
  if (transfers) transfers.cancelAll();
  if (sessions) sessions.disconnectAll();
  return vault.lock();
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
  if (!vault) throw new AppError('NOT_READY', '保险库尚未初始化');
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

async function initBackend() {
  localDataDir = process.env.HTERM_DATA_DIR || path.join(app.getPath('userData'), 'hterm.local');
  logDir = path.join(localDataDir, 'logs');
  fs.mkdirSync(localDataDir, { recursive: true, mode: 0o700 });
  loadUiState();
  MyLog.init(logDir);
  MyLog.info('app starting', { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, arch: process.arch });
  knownHosts = new KnownHosts();
  vault = new Vault({ file: path.join(localDataDir, 'vault.json'), safeStorage: safeStorage, platform: process.platform });
  sessions = new SshSessionManager({ vault: vault, knownHosts: knownHosts, emit: sendEvent });
  transfers = new TransferQueue({ sessions: sessions, emit: sendEvent });
  try {
    await vault.init();
  } catch (e) {
    MyLog.error('vault init failed', e);
    // 保险库损坏时仍启动界面，由解锁窗口提示重置
  }
}

async function createWindow() {
  rendererReady = false;
  var iconPath = process.platform === 'win32' ? path.join(__dirname, 'res/img/hterm.ico') : path.join(__dirname, 'res/img/hterm.png');
  var icon = undefined;
  try {
    if (fs.existsSync(iconPath)) icon = nativeImage.createFromPath(iconPath);
  } catch (e) {}
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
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
  });
  mainWindow.once('ready-to-show', function () { if (mainWindow) mainWindow.show(); });
  mainWindow.on('close', function (e) {
    if (isQuitting || confirmedQuit) return;
    if (transfers && transfers.hasActive()) {
      if (!confirmQuitWithTransfers(mainWindow)) { e.preventDefault(); return; }
      confirmedQuit = true;
      try { transfers.cancelAll(); } catch (err) {}
    }
  });
  mainWindow.on('closed', function () { mainWindow = null; rendererReady = false; });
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
  await initBackend();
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
  try { if (sessions) sessions.disconnectAll(); } catch (err) {}
});
