'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, screen } = require('electron');
const ctx = require('./shared');
const MyLog = require('../../util/my_log');
const WindowState = require('../../module/window_state');
const GroupCollapse = require('../../module/group_collapse');
const RecentPaths = require('../../module/recent_paths');
const { extractSshLinks } = require('../../module/ssh_url');

const { wrap, stringArg, AppError } = ctx;

// ==================== 界面偏好（上次下载目录、窗口大小） ====================

function uiStatePath() {
  return path.join(ctx.localDataDir, 'ui-state.json');
}

/** 只保留最近 200 条连接使用时间，值为 ISO 时间字符串 */
function normalizeConnectionLastUsed(input) {
  var out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  var rows = [];
  Object.keys(input).forEach(function (id) {
    if (!id || id.length > 200) return;
    var raw = input[id];
    var ms = typeof raw === 'number' ? raw : Date.parse(String(raw || ''));
    if (!isFinite(ms) || ms <= 0) return;
    rows.push({ id: id, ms: ms });
  });
  rows.sort(function (a, b) { return b.ms - a.ms; });
  rows.slice(0, 200).forEach(function (row) { out[row.id] = new Date(row.ms).toISOString(); });
  return out;
}

function loadUiState() {
  ctx.lastDownloadDir = '';
  ctx.lastUploadDir = '';
  ctx.recentLocalPaths = [];
  ctx.minimalMode = false;
  ctx.theme = 'dark';
  ctx.terminalRightClick = 'menu';
  ctx.sshProtocolEnabled = false;
  ctx.collapsedGroups = [];
  ctx.connectionLastUsed = {};
  ctx.windowStates = {};
  try {
    var data = JSON.parse(fs.readFileSync(uiStatePath(), 'utf8'));
    if (data && typeof data.lastDownloadDir === 'string' && data.lastDownloadDir.trim()) {
      ctx.lastDownloadDir = path.resolve(data.lastDownloadDir.trim());
    }
    if (data && typeof data.lastUploadDir === 'string' && data.lastUploadDir.trim()) {
      ctx.lastUploadDir = path.resolve(data.lastUploadDir.trim());
    }
    if (data) ctx.recentLocalPaths = RecentPaths.normalize(data.recentLocalPaths);
    if (data && data.minimalMode === true) ctx.minimalMode = true;
    if (data && data.theme === 'light') ctx.theme = 'light';
    if (data && data.terminalRightClick === 'copy') ctx.terminalRightClick = 'copy';
    if (data && data.sshProtocol === true) ctx.sshProtocolEnabled = true;
    if (data && data.collapsedGroups) ctx.collapsedGroups = GroupCollapse.normalize(data.collapsedGroups);
    if (data) ctx.connectionLastUsed = normalizeConnectionLastUsed(data.connectionLastUsed);
    if (data && data.windowStates && typeof data.windowStates === 'object') {
      ['main', 'vnc', 'rdp'].forEach(function (key) {
        var state = WindowState.normalize(data.windowStates[key]);
        if (state) ctx.windowStates[key] = state;
      });
    }
  } catch (e) {}
}

function saveUiState() {
  try {
    fs.writeFileSync(uiStatePath(), JSON.stringify({
      lastDownloadDir: ctx.lastDownloadDir,
      lastUploadDir: ctx.lastUploadDir,
      recentLocalPaths: RecentPaths.normalize(ctx.recentLocalPaths),
      minimalMode: !!ctx.minimalMode,
      theme: ctx.theme,
      terminalRightClick: ctx.terminalRightClick === 'copy' ? 'copy' : 'menu',
      sshProtocol: !!ctx.sshProtocolEnabled,
      collapsedGroups: ctx.collapsedGroups,
      connectionLastUsed: normalizeConnectionLastUsed(ctx.connectionLastUsed),
      windowStates: ctx.windowStates
    }, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    MyLog.warn('save ui state failed', { error: e && e.message });
  }
}

function resolveSavedWindowState(key, minWidth, minHeight) {
  var saved = ctx.windowStates[key];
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
  ctx.windowStates[key] = state;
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
    return [process.argv[1] ? path.resolve(process.argv[1]) : ctx.ROOT_DIR];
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
  if (!ctx.sshProtocolEnabled) return;
  var parsed = extractSshLinks(args);
  if (!parsed.length) return;
  parsed.forEach(function (item) {
    if (item.ok) {
      MyLog.info('ssh url received', { host: item.target.host, port: item.target.port, username: item.target.username });
    } else {
      MyLog.warn('ssh url rejected', { error: item.error });
    }
    if (ctx.pendingSshLinks.length < 20) ctx.pendingSshLinks.push(item);
  });
  notifySshLinks();
}

function notifySshLinks() {
  if (!ctx.pendingSshLinks.length) return;
  if (!ctx.rendererReady || !ctx.mainWindow || ctx.mainWindow.isDestroyed()) return;
  ctx.sendEvent('ssh:links-available', { count: ctx.pendingSshLinks.length });
}

function getLastDownloadDir() {
  if (ctx.lastDownloadDir) {
    try {
      if (fs.statSync(ctx.lastDownloadDir).isDirectory()) return ctx.lastDownloadDir;
    } catch (e) {}
  }
  try { return app.getPath('downloads'); } catch (e) {}
  return os.homedir();
}

function getLastUploadDir() {
  if (ctx.lastUploadDir) {
    try {
      if (fs.statSync(ctx.lastUploadDir).isDirectory()) return ctx.lastUploadDir;
    } catch (e) {}
  }
  return '';
}

function rememberLocalPath(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return ctx.recentLocalPaths.slice();
  var resolved;
  try {
    resolved = path.resolve(dir.trim());
    if (!fs.statSync(resolved).isDirectory()) return ctx.recentLocalPaths.slice();
  } catch (e) {
    return ctx.recentLocalPaths.slice();
  }
  var next = RecentPaths.add(ctx.recentLocalPaths, resolved);
  if (JSON.stringify(next) !== JSON.stringify(ctx.recentLocalPaths)) {
    ctx.recentLocalPaths = next;
    saveUiState();
  }
  return ctx.recentLocalPaths.slice();
}

function rememberDownloadDir(dir) {
  if (!dir) return;
  var resolved = path.resolve(String(dir));
  try {
    if (!fs.statSync(resolved).isDirectory()) resolved = path.dirname(resolved);
    if (!fs.statSync(resolved).isDirectory()) return;
  } catch (e) { return; }
  if (ctx.lastDownloadDir === resolved) return;
  ctx.lastDownloadDir = resolved;
  saveUiState();
}

function rememberUploadDir(dir) {
  if (!dir) return;
  var resolved = path.resolve(String(dir));
  try {
    if (!fs.statSync(resolved).isDirectory()) resolved = path.dirname(resolved);
    if (!fs.statSync(resolved).isDirectory()) return;
  } catch (e) { return; }
  if (ctx.lastUploadDir === resolved) return;
  ctx.lastUploadDir = resolved;
  saveUiState();
}

wrap('ui:get', async function () {
  return {
    lastDownloadDir: getLastDownloadDir(),
    lastUploadDir: getLastUploadDir(),
    recentLocalPaths: ctx.recentLocalPaths.slice(),
    minimalMode: !!ctx.minimalMode,
    theme: ctx.theme,
    terminalRightClick: ctx.terminalRightClick === 'copy' ? 'copy' : 'menu',
    sshProtocol: !!ctx.sshProtocolEnabled,
    sshProtocolRegistered: ctx.sshProtocolEnabled ? isSshProtocolClient() : false,
    collapsedGroups: ctx.collapsedGroups.slice(),
    connectionLastUsed: normalizeConnectionLastUsed(ctx.connectionLastUsed)
  };
});

wrap('ui:set-collapsed-groups', async function (p) {
  ctx.collapsedGroups = GroupCollapse.normalize(p && p.groups);
  saveUiState();
  return { collapsedGroups: ctx.collapsedGroups.slice() };
});

wrap('system:set-ssh-protocol', async function (p) {
  var enabled = !!(p && p.enabled);
  if (enabled) {
    if (!setSshProtocolClient(true)) {
      throw new AppError('PROTOCOL_REGISTER_FAILED', '无法注册 ssh:// 协议，请检查系统权限或手动将 HTerm 设为 ssh 链接的默认程序');
    }
  } else {
    setSshProtocolClient(false);
    ctx.pendingSshLinks = [];
  }
  ctx.sshProtocolEnabled = enabled;
  saveUiState();
  MyLog.info('ssh protocol toggled', { enabled: enabled });
  return { enabled: ctx.sshProtocolEnabled, registered: enabled ? isSshProtocolClient() : false };
});

wrap('ssh:take-pending', async function () {
  var items = ctx.pendingSshLinks.slice();
  ctx.pendingSshLinks = [];
  return { items: items };
});

wrap('ui:set-minimal', async function (p) {
  ctx.minimalMode = !!(p && p.minimal);
  saveUiState();
  return { minimalMode: ctx.minimalMode };
});

wrap('ui:set-theme', async function (p) {
  var next = p && p.theme;
  if (next !== 'dark' && next !== 'light') throw new AppError('INVALID_ARGUMENT', '主题皮肤无效');
  ctx.theme = next;
  saveUiState();
  return { theme: ctx.theme };
});

wrap('ui:set-terminal-right-click', async function (p) {
  var next = p && p.mode;
  if (next !== 'menu' && next !== 'copy') throw new AppError('INVALID_ARGUMENT', '终端右键行为无效');
  ctx.terminalRightClick = next;
  saveUiState();
  return { terminalRightClick: ctx.terminalRightClick };
});

module.exports = {
  loadUiState: loadUiState,
  saveUiState: saveUiState,
  resolveSavedWindowState: resolveSavedWindowState,
  captureWindowState: captureWindowState,
  trackWindowState: trackWindowState,
  collectSshLinks: collectSshLinks,
  notifySshLinks: notifySshLinks,
  getLastDownloadDir: getLastDownloadDir,
  getLastUploadDir: getLastUploadDir,
  rememberDownloadDir: rememberDownloadDir,
  rememberUploadDir: rememberUploadDir,
  rememberLocalPath: rememberLocalPath,
  setSshProtocolClient: setSshProtocolClient,
  isSshProtocolClient: isSshProtocolClient,
  sshProtocolClientArgs: sshProtocolClientArgs
};
