'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, dialog, Menu, safeStorage } = require('electron');
const ctx = require('./shared');
const MyLog = require('../../util/my_log');
const { Vault } = require('../../module/vault');
const { KnownHosts } = require('../../module/known_hosts');
const { SshSessionManager } = require('../../module/ssh_session');
const { XServerManager } = require('../../module/xserver');
const { TransferQueue } = require('../../module/transfer_queue');
const { RemoteBridgeManager } = require('../../module/remote_bridge');
const { RdpTrustStore } = require('../../module/rdp_trust');
const {
  loadUiState,
  resolveSavedWindowState,
  trackWindowState,
  notifySshLinks
} = require('./preferences');
const { closeAllVncWindows } = require('./ipc_vnc');
const { closeAllRdpSessions } = require('./ipc_rdp');

const { cleanupForVaultLock, resolveWindowIcon } = ctx;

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
function initBackend() {
  ctx.localDataDir = process.env.HTERM_DATA_DIR || path.join(app.getPath('userData'), 'hterm.local');
  ctx.logDir = path.join(ctx.localDataDir, 'logs');
  fs.mkdirSync(ctx.localDataDir, { recursive: true, mode: 0o700 });
  loadUiState();
  MyLog.init(ctx.logDir);
  MyLog.info('app starting', { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, arch: process.arch });
  ctx.knownHosts = new KnownHosts();
  ctx.remoteBridges = new RemoteBridgeManager();
  ctx.xserverManager = new XServerManager({
    platform: process.platform,
    resourcesPath: process.resourcesPath,
    appRoot: ctx.ROOT_DIR,
    tempRoot: path.join(ctx.localDataDir, 'x11-tmp')
  });
  try { ctx.xserverManager.cleanStale(); } catch (e) {}
  process.on('exit', function () {
    try { if (ctx.xserverManager) ctx.xserverManager.stopAll(); } catch (err) {}
  });
  ctx.rdpTrust = new RdpTrustStore(path.join(ctx.localDataDir, 'rdp_known_hosts.json'));
  ctx.vault = new Vault({
    file: path.join(ctx.localDataDir, 'vault.json'),
    safeStorage: safeStorage,
    platform: process.platform,
    // 主密码模式解锁 12 小时后自动锁定：保留已建立的 SSH/SFTP 会话与在途传输，冻结输入并通知渲染进程
    onAutoLock: function (status) {
      cleanupForVaultLock();
      MyLog.info('vault auto locked: master password session timeout');
      ctx.sendEvent('vault:auto-locked', status);
    }
  });
  ctx.sessions = new SshSessionManager({
    vault: ctx.vault,
    knownHosts: ctx.knownHosts,
    emit: ctx.sendEvent,
    x11: { xserver: ctx.xserverManager }
  });
  ctx.transfers = new TransferQueue({ sessions: ctx.sessions, emit: ctx.sendEvent });
  // 延后到下一微任务开始初始化，让窗口创建与页面加载先启动
  ctx.vaultReady = Promise.resolve().then(function () {
    return ctx.vault.init();
  }).catch(function (e) {
    MyLog.error('vault init failed', e);
    // 保险箱损坏时仍启动界面，由解锁窗口提示重置
  });
  return ctx.vaultReady;
}

async function createWindow() {
  ctx.rendererReady = false;
  var icon = resolveWindowIcon();
  var saved = resolveSavedWindowState('main', 1040, 660);
  var winOptions = {
    width: saved ? saved.bounds.width : 1360,
    height: saved ? saved.bounds.height : 860,
    minWidth: 1040,
    minHeight: 660,
    backgroundColor: ctx.theme === 'light' ? '#f2f6fb' : '#0b1220',
    icon: icon,
    title: 'HTerm',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(ctx.ROOT_DIR, 'preload.js'),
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
  var mainWindow = new BrowserWindow(winOptions);
  ctx.mainWindow = mainWindow;
  trackWindowState(mainWindow, 'main');
  mainWindow.once('ready-to-show', function () {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (saved && saved.maximized) { try { mainWindow.maximize(); } catch (e) {} }
    mainWindow.show();
  });
  mainWindow.on('close', function (e) {
    if (ctx.isQuitting || ctx.confirmedQuit) return;
    if (ctx.transfers && ctx.transfers.hasActive()) {
      if (!confirmQuitWithTransfers(mainWindow)) { e.preventDefault(); return; }
      ctx.confirmedQuit = true;
      try { ctx.transfers.cancelAll(); } catch (err) {}
    }
  });
  mainWindow.on('closed', function () {
    ctx.mainWindow = null;
    ctx.rendererReady = false;
    closeAllRdpSessions();
    closeAllVncWindows();
    if (ctx.remoteBridges) ctx.remoteBridges.closeAll();
  });
  mainWindow.webContents.on('did-finish-load', function () {
    ctx.rendererReady = true;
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
  await mainWindow.loadFile(path.join(ctx.ROOT_DIR, 'index.html'));
}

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

module.exports = {
  initBackend: initBackend,
  createWindow: createWindow,
  createMenu: createMenu,
  confirmQuitWithTransfers: confirmQuitWithTransfers
};
