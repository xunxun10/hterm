'use strict';

const path = require('path');
const crypto = require('crypto');
const { app, BrowserWindow } = require('electron');
const ctx = require('./shared');
const MyLog = require('../../util/my_log');
const rdpProxy = require('../../module/rdp_proxy');
const { resolveSavedWindowState, trackWindowState, captureWindowState, saveUiState } = require('./preferences');

const { wrap, stringArg, ensureUnlocked, AppError } = ctx;

// ==================== VNC ====================

function vncSessionForSender(event) {
  if (!event || !event.sender) return null;
  var found = null;
  ctx.vncSessions.forEach(function (s) {
    if (found) return;
    if (s.window && !s.window.isDestroyed() && s.window.webContents === event.sender) found = s;
  });
  return found;
}

function closeVncSessionsMatching(predicate) {
  var list = [];
  ctx.vncSessions.forEach(function (s, id) {
    if (predicate(s)) {
      list.push(s);
      ctx.vncSessions.delete(id);
    }
  });
  var changed = false;
  list.forEach(function (s) {
    try {
      if (captureWindowState(s.window, 'vnc')) changed = true;
    } catch (e) {}
    try { if (s.bridgeSessionId && ctx.remoteBridges) ctx.remoteBridges.closeSession(s.bridgeSessionId); } catch (e) {}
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
  var conn = ctx.vault.getConnectionForConnect(connId);
  var profile = conn.profile || {};
  if ((profile.protocol || 'ssh') !== 'vnc') throw new AppError('INVALID_PROFILE', '该连接不是 VNC 连接');

  var existing = null;
  ctx.vncSessions.forEach(function (s) {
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
  var opened = await ctx.remoteBridges.openVnc({ host: host, port: port });
  var sessionId = crypto.randomUUID();
  var saved = resolveSavedWindowState('vnc', 640, 480);
  var winOptions = {
    width: saved ? saved.bounds.width : 1000,
    height: saved ? saved.bounds.height : 720,
    minWidth: 640,
    minHeight: 480,
    title: 'VNC - ' + (profile.name || ((profile.username ? profile.username + '@' : '') + host)),
    backgroundColor: ctx.theme === 'light' ? '#f2f6fb' : '#0a1120',
    icon: ctx.resolveWindowIcon(),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ctx.ROOT_DIR, 'preload_vnc.js'),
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
  ctx.vncSessions.set(sessionId, session);
  function cleanup() {
    var current = ctx.vncSessions.get(sessionId);
    if (!current) return;
    ctx.vncSessions.delete(sessionId);
    try { if (current.bridgeSessionId && ctx.remoteBridges) ctx.remoteBridges.closeSession(current.bridgeSessionId); } catch (e) {}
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
    await win.loadFile(path.join(ctx.ROOT_DIR, 'res/remote/vnc.html'));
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
  if (s.bridgeSessionId && ctx.remoteBridges) ctx.remoteBridges.closeSession(s.bridgeSessionId);
  s.bridgeSessionId = '';
  var opened = await ctx.remoteBridges.openVnc({ host: s.config.host, port: s.config.port });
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

ctx.closeVncWindowsForConnections = closeVncWindowsForConnections;

module.exports = {
  closeAllVncWindows: closeAllVncWindows,
  closeVncWindowsForConnections: closeVncWindowsForConnections
};
