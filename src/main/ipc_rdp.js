'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { app, BrowserWindow } = require('electron');
const ctx = require('./shared');
const MyLog = require('../../util/my_log');
const rdpProxy = require('../../module/rdp_proxy');
const { resolveSavedWindowState, trackWindowState, captureWindowState, saveUiState } = require('./preferences');

const { wrap, stringArg, ensureUnlocked, AppError } = ctx;

// ==================== 远程桌面 ====================

function rdpSessionForSender(event) {
  if (!event || !event.sender) return null;
  var found = null;
  ctx.rdpSessions.forEach(function (s) {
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
  ctx.rdpSessions.forEach(function (s, id) {
    if (predicate(s)) {
      list.push(s);
      ctx.rdpSessions.delete(id);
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
  ctx.rdpTempFiles.forEach(function (file) {
    try { fs.unlinkSync(file); } catch (e) {}
  });
  ctx.rdpTempFiles.clear();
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
  ctx.rdpTempFiles.add(tempPath);
  var exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'mstsc.exe');
  if (!fs.existsSync(exe)) exe = 'mstsc.exe';
  try {
    var proc = childProcess.spawn(exe, [tempPath], { detached: true, stdio: 'ignore', windowsHide: false });
    proc.on('error', function (err) {
      MyLog.warn('mstsc launch failed', err && err.message);
      try { fs.unlinkSync(tempPath); } catch (e) {}
      ctx.rdpTempFiles.delete(tempPath);
    });
    proc.unref();
  } catch (e) {
    try { fs.unlinkSync(tempPath); } catch (err) {}
    ctx.rdpTempFiles.delete(tempPath);
    throw new AppError('RDP_LAUNCH_FAILED', '启动系统远程桌面（mstsc）失败：' + ((e && e.message) || e));
  }
  setTimeout(function () {
    try { fs.unlinkSync(tempPath); } catch (e) {}
    ctx.rdpTempFiles.delete(tempPath);
  }, 15000).unref();
  MyLog.info('mstsc launched', { host: host, port: port });
  return { launched: true, program: 'mstsc.exe' };
}

wrap('remote:rdp-open', async function (p) {
  ensureUnlocked();
  var connId = stringArg(p.connectionId, '连接 ID');
  var conn = ctx.vault.getConnectionForConnect(connId);
  var profile = conn.profile || {};
  if ((profile.protocol || 'ssh') !== 'rdp') throw new AppError('INVALID_PROFILE', '该连接不是远程桌面连接');
  var existing = null;
  ctx.rdpSessions.forEach(function (s) {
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
  var trust = ctx.rdpTrust.check(host, port, certInfo.fingerprint256);
  if (trust.status === 'unknown' && !p.trustHost) {
    throw new AppError('RDP_CERT_UNKNOWN', '首次连接该远程桌面，需要确认服务器证书指纹', rdpCertDetails(certInfo, ''));
  }
  if (trust.status === 'changed' && !p.replaceCert) {
    throw new AppError('RDP_CERT_CHANGED', '远程桌面服务器证书已变化，可能存在中间人攻击', rdpCertDetails(certInfo, trust.entry.fingerprint256));
  }
  if (trust.status === 'unknown' || (trust.status === 'changed' && p.replaceCert)) {
    ctx.rdpTrust.trust(host, port, certInfo);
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
    backgroundColor: ctx.theme === 'light' ? '#f2f6fb' : '#0a1120',
    icon: ctx.resolveWindowIcon(),
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ctx.ROOT_DIR, 'preload_rdp.js'),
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
  ctx.rdpSessions.set(sessionId, session);
  function cleanup() {
    var current = ctx.rdpSessions.get(sessionId);
    if (!current) return;
    ctx.rdpSessions.delete(sessionId);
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
    await win.loadFile(path.join(ctx.ROOT_DIR, 'res/remote/rdp.html'));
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

ctx.closeRdpSessionsForConnections = closeRdpSessionsForConnections;

module.exports = {
  closeAllRdpSessions: closeAllRdpSessions,
  closeRdpSessionsForConnections: closeRdpSessionsForConnections,
  cleanupRdpTempFiles: cleanupRdpTempFiles
};
