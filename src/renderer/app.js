'use strict';

(function () {
  var api = window.hterm;
  var UI = window.UI;
  var uidCounter = 0;
  var THEME_KEY = 'hterm-theme';

  function uid(prefix) {
    uidCounter++;
    return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + uidCounter + '-' + Math.random().toString(36).slice(2, 7);
  }

  async function call(channel, payload) {
    try {
      var res = await api.invoke(channel, payload || {});
      if (!res || typeof res.ok !== 'boolean') return { ok: false, error: { code: 'BAD_RESPONSE', message: '后台返回格式错误' } };
      return res;
    } catch (e) {
      return { ok: false, error: { code: 'IPC_ERROR', message: (e && e.message) || String(e), details: {} } };
    }
  }

  function el(tag, attrs, children) { return UI.el(tag, attrs, children); }

  var LOCK_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg>';
  var HOME_ICON_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>';
  function lockIcon(extraClass, title) {
    var span = el('span', { className: 'lock-icon-wrap' + (extraClass ? ' ' + extraClass : ''), title: title || '' });
    span.innerHTML = LOCK_ICON_SVG;
    return span;
  }

  function connectionNeedsVault(c) {
    return !!(c && (c.inVault || c.requiresVault));
  }

  function debounce(fn, ms) {
    var timer = null;
    return function () {
      var args = arguments, self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  var App = {
    appInfo: null,
    shortcuts: [],
    recentLocalPaths: [],
    lastDownloadDir: '',
    lastUploadDir: '',
    connections: [],
    connectionLastUsed: {},
    tabs: [{ id: 'welcome', type: 'welcome', title: '欢迎', icon: '◆', closable: false, status: '' }],
    activeTabId: 'welcome',
    transferJobs: new Map(),
    vaultStatus: null,
    minimalMode: false,
    theme: 'dark',
    terminalRightClick: 'menu',
    sshProtocol: false,
    sshProtocolRegistered: false,
    pendingSshLinks: [],
    sshLinkBusy: false,
    transferModal: null,
    conflictModalJobId: null,
    terminalTabs: null,
    sftpTabs: null,
    els: {},
    selectMode: false,
    selectedConnIds: {},
    collapsedGroups: {},
    _searchText: ''
  };
  window.App = App;
  App.connectionNeedsVault = connectionNeedsVault;
  App.connectionNeedsVaultById = function (id) {
    if (!id) return false;
    var found = (App.connections || []).find(function (c) { return c && c.id === id; });
    return connectionNeedsVault(found);
  };
  App.isVaultLocked = function () {
    return !!(App.vaultStatus && App.vaultStatus.vaultLocked);
  };
  App.refreshVaultLockUi = function () {
    if (App.terminalTabs && typeof App.terminalTabs.refreshVaultLockState === 'function') App.terminalTabs.refreshVaultLockState();
    if (App.sftpTabs && typeof App.sftpTabs.refreshVaultLockState === 'function') App.sftpTabs.refreshVaultLockState();
  };

  // 跨拆分文件共享的上下文；app_xxx.js 在加载时注册功能定义
  var ctx = {
    App: App, UI: UI, api: api,
    uid: uid, call: call, el: el, lockIcon: lockIcon,
    connectionNeedsVault: connectionNeedsVault, debounce: debounce,
    normalizeTheme: normalizeTheme, applyTheme: applyTheme,
    openConnection: openConnection, openTerminal: openTerminal,
    renderTabs: renderTabs, updateViews: updateViews,
    openActionMenu: openActionMenu, closeActionMenu: closeActionMenu,
    processNextSshLink: processNextSshLink
  };

  // 启动时先用本地镜像避免主题闪烁，随后以主进程 ui-state.json 为准
  try {
    if (window.localStorage.getItem(THEME_KEY) === 'light') App.theme = 'light';
  } catch (e) {}
  applyTheme();

  // ==================== 初始化 ====================

  App.init = async function () {
    var ids = ['conn-search', 'conn-list', 'btn-new-conn', 'btn-new-conn-top', 'btn-batch-conn', 'btn-select-conn', 'conn-select-bar',
      'conn-select-count', 'btn-select-all', 'btn-delete-selected', 'tabbar', 'tabbar-actions', 'tabbar-conn-filter',
      'tabbar-transfer-btn', 'tabbar-minimal-btn', 'tabbar-more-btn', 'view-container', 'view-welcome',
      'welcome-body', 'vault-pill', 'btn-vault-pill', 'btn-minimal', 'btn-data-vault', 'btn-settings', 'btn-security', 'btn-lock', 'btn-open-logs', 'transfer-drawer',
      'transfer-toggle', 'transfer-summary', 'transfer-badge'];
    ids.forEach(function (id) { App.els[id] = document.getElementById(id); });

    App.terminalTabs = new window.TerminalTabs(App);
    App.sftpTabs = new window.SftpTabs(App);

    bindStaticEvents();
    api.onEvent(handleEvent);

    // 并行获取启动所需信息，减少串行 IPC 等待
    var initResults = await Promise.all([
      call('app:info'),
      call('local:shortcuts'),
      call('ui:get'),
      call('vault:status')
    ]);
    var infoRes = initResults[0];
    if (infoRes.ok) App.appInfo = infoRes.data;
    else App.appInfo = { home: '', platform: '', isWindows: false, agentPath: '', shortcuts: [], version: '', electron: '', chrome: '', node: '', arch: '', dataDir: '', logDir: '', supportsManagedX11: false };
    var sc = initResults[1];
    if (sc.ok) App.shortcuts = sc.data || [];

    var pref = initResults[2];
    if (pref.ok && pref.data) {
      App.minimalMode = !!pref.data.minimalMode;
      App.theme = normalizeTheme(pref.data.theme);
      App.terminalRightClick = normalizeTerminalRightClick(pref.data.terminalRightClick);
      App.sshProtocol = !!pref.data.sshProtocol;
      App.sshProtocolRegistered = !!pref.data.sshProtocolRegistered;
      App.collapsedGroups = {};
      (pref.data.collapsedGroups || []).forEach(function (group) {
        if (typeof group === 'string') App.collapsedGroups[group] = true;
      });
      App.connectionLastUsed = (pref.data.connectionLastUsed && typeof pref.data.connectionLastUsed === 'object') ? pref.data.connectionLastUsed : {};
      App.recentLocalPaths = Array.isArray(pref.data.recentLocalPaths) ? pref.data.recentLocalPaths.slice(0, 5) : [];
      App.lastDownloadDir = typeof pref.data.lastDownloadDir === 'string' ? pref.data.lastDownloadDir : '';
      App.lastUploadDir = typeof pref.data.lastUploadDir === 'string' ? pref.data.lastUploadDir : '';
    }
    applyTheme();
    applyMinimalMode();

    var st = initResults[3];
    if (!st.ok) {
      UI.toast('读取保险箱状态失败：' + (st.error && st.error.message), 'error');
      return;
    }
    App.vaultStatus = st.data;
    updateVaultPill(st.data);
    renderTabs();
    updateViews();
    renderTransferDrawer();
    if (st.data.locked) {
      renderSidebar();
      renderWelcome();
      showUnlockModal(st.data);
    } else {
      await onUnlocked(st.data);
      if (window.location.hash === '#devtools') { /* noop */ }
    }
    await drainSshLinks();
  };

  function bindStaticEvents() {
    App.els['btn-new-conn'].addEventListener('click', function () { openConnectionDialog(null); });
    if (App.els['btn-new-conn-top']) App.els['btn-new-conn-top'].addEventListener('click', function () { openConnectionDialog(null); });
    if (App.els['btn-batch-conn']) App.els['btn-batch-conn'].addEventListener('click', openBatchConnectionsModal);
    if (App.els['btn-select-conn']) App.els['btn-select-conn'].addEventListener('click', function () {
      if (!App.vaultStatus || App.vaultStatus.locked) { UI.toast('请先解锁保险箱', 'info'); return; }
      App.selectMode = !App.selectMode;
      App.selectedConnIds = {};
      renderSidebar();
    });
    if (App.els['btn-select-all']) App.els['btn-select-all'].addEventListener('click', toggleSelectAllVisible);
    if (App.els['btn-delete-selected']) App.els['btn-delete-selected'].addEventListener('click', deleteSelectedConnections);
    App.els['conn-search'].addEventListener('input', function (e) {
      App._searchText = String(e.target.value || '').trim().toLowerCase();
      if (App.selectMode) App.selectedConnIds = {};
      renderSidebar();
    });
    if (App.els['btn-data-vault']) App.els['btn-data-vault'].addEventListener('click', function () {
      if (typeof ctx.openDataVault === 'function') ctx.openDataVault();
    });
    App.els['btn-settings'].addEventListener('click', function () { openSettingsModal('general'); });
    App.els['btn-security'].addEventListener('click', openSecurityModal);
    if (App.els['btn-minimal']) App.els['btn-minimal'].addEventListener('click', function () { App.setMinimalMode(true); });
    if (App.els['tabbar-minimal-btn']) App.els['tabbar-minimal-btn'].addEventListener('click', function () { App.setMinimalMode(false); });
    if (App.els['tabbar-more-btn']) App.els['tabbar-more-btn'].addEventListener('click', openTabbarMoreMenu);
    if (App.els['tabbar-conn-filter']) {
      var cf = App.els['tabbar-conn-filter'];
      cf.addEventListener('click', function () { openConnFilter(); try { cf.focus(); } catch (e) {} });
      cf.addEventListener('focus', function () { openConnFilter(); });
      cf.addEventListener('input', onConnFilterInput);
      cf.addEventListener('keydown', onConnFilterKeydown);
    }
    if (App.els['tabbar-transfer-btn']) App.els['tabbar-transfer-btn'].addEventListener('click', openTransferForActiveTab);
    if (App.els.tabbar) {
      // 标签栏溢出时，鼠标滚轮直接横向滚动标签（隐藏滚动条时仍可浏览）
      App.els.tabbar.addEventListener('wheel', function (e) {
        var bar = App.els.tabbar;
        if (!bar || bar.scrollWidth <= bar.clientWidth) return;
        var delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        if (!delta) return;
        if (e.deltaMode === 1) delta *= 16;
        else if (e.deltaMode === 2) delta *= bar.clientWidth;
        e.preventDefault();
        bar.scrollLeft += delta;
      }, { passive: false });
    }
    App.els['btn-vault-pill'].addEventListener('click', function () {
      if (App.vaultStatus && App.vaultStatus.locked) showUnlockModal(App.vaultStatus);
      else if (App.vaultStatus && App.vaultStatus.hasMaster && App.vaultStatus.vaultLocked) {
        ensureVaultUnlocked().then(function (ok) { if (ok) openSecurityModal(); });
      } else openSecurityModal();
    });
    App.els['btn-lock'].addEventListener('click', lockVault);
    App.els['btn-open-logs'].addEventListener('click', async function () {
      var r = await call('system:open-log-dir');
      if (!r.ok) UI.toast(r.error.message, 'error');
    });
    App.els['transfer-toggle'].addEventListener('click', openTransferModal);
    window.addEventListener('resize', debounce(function () {
      var t = App.activeTab();
      if (t && t.type === 'term') App.terminalTabs.fitActive(t.id);
      ensureActiveTabVisible();
    }, 80));
  }

  function handleEvent(name, payload) {
    switch (name) {
      case 'term:data': App.terminalTabs.handleData(payload); break;
      case 'term:exit': App.terminalTabs.handleExit(payload); break;
      case 'ssh:status':
        App.terminalTabs.handleSessionStatus(payload.sessionId, payload.state);
        App.sftpTabs.handleSessionClosed(payload.sessionId, payload.state);
        break;
      case 'ssh:banner': App.terminalTabs.onBanner(payload.sessionId, payload.message); break;
      case 'ssh:x11':
        if (payload && payload.message) UI.toast(payload.message, payload.level === 'error' ? 'error' : 'info', payload.level === 'error' ? 5600 : 3600);
        break;
      case 'sftp:closed': App.sftpTabs.handleClosed(payload); break;
      case 'transfer:update': onTransferUpdate(payload); break;
      case 'ssh:links-available': drainSshLinks(); break;
      case 'vault:auto-locked': onVaultAutoLocked(payload); break;
      default: break;
    }
  }

  // ==================== 浏览器 ssh:// 唤起 ====================

  async function drainSshLinks() {
    var res = await call('ssh:take-pending');
    if (!res.ok || !res.data || !Array.isArray(res.data.items) || !res.data.items.length) return;
    res.data.items.forEach(function (item) { App.pendingSshLinks.push(item); });
    processNextSshLink();
  }

  // 只做“预填对话框 / 确认后打开已有连接”，绝不自动连接、绝不执行链接中的路径或命令
  function processNextSshLink() {
    if (App.sshLinkBusy || !App.pendingSshLinks.length) return;
    if (!App.vaultStatus || App.vaultStatus.locked) return;
    var item = App.pendingSshLinks.shift();
    if (!item || !item.ok || !item.target) {
      UI.toast('无法打开 ssh:// 链接：' + ((item && item.error) || '链接格式无效'), 'error');
      processNextSshLink();
      return;
    }
    var t = item.target;
    if (item.ignoredPassword) UI.toast('已忽略 ssh:// 链接中的密码，请在连接时手动输入', 'info');
    App.sshLinkBusy = true;
    var finished = false;
    function done() {
      if (finished) return;
      finished = true;
      App.sshLinkBusy = false;
      processNextSshLink();
    }
    var match = (App.connections || []).find(function (c) {
      if ((c.protocol || 'ssh') !== 'ssh') return false;
      return String(c.host) === t.host && Number(c.port) === t.port && (!t.username || c.username === t.username);
    });
    var targetText = (t.username ? t.username + '@' : '') + t.host + ':' + t.port;
    if (match) {
      UI.confirmDialog({
        title: '打开 ssh:// 链接',
        message: '使用已保存的连接“' + (match.name || match.host) + '”打开终端？',
        detail: '目标：' + targetText + '\nHTerm 只会打开 SSH 终端，不会执行链接中的任何命令。',
        confirmText: '打开终端'
      }).then(function (ok) {
        if (ok) openTerminal(match);
        done();
      });
    } else {
      openConnectionDialog(null, null, t, done);
    }
  }

  // ==================== 主题皮肤 ====================

  function normalizeTheme(name) {
    return name === 'light' ? 'light' : 'dark';
  }

  function normalizeTerminalRightClick(mode) {
    return mode === 'copy' ? 'copy' : 'menu';
  }

  function applyTheme() {
    var name = normalizeTheme(App.theme);
    App.theme = name;
    var light = name === 'light';
    document.documentElement.classList.toggle('theme-light', light);
    document.body.classList.toggle('theme-light', light);
    document.documentElement.setAttribute('data-theme', name);
    document.body.setAttribute('data-theme', name);
    try { window.localStorage.setItem(THEME_KEY, name); } catch (e) {}
    if (App.terminalTabs && typeof App.terminalTabs.applyTheme === 'function') App.terminalTabs.applyTheme();
  }

  function syncThemeOptions(name) {
    Array.prototype.forEach.call(document.querySelectorAll('.theme-option'), function (b) {
      var on = b.dataset.theme === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  App.setTheme = function (name) {
    var next = normalizeTheme(name);
    syncThemeOptions(next);
    if (App.theme === next) return;
    App.theme = next;
    applyTheme();
    call('ui:set-theme', { theme: next }).then(function (res) {
      if (!res.ok) UI.toast('保存主题皮肤失败：' + ((res.error && res.error.message) || '未知错误'), 'error');
    });
  };

  function syncTerminalRightClickOptions(mode) {
    var next = normalizeTerminalRightClick(mode);
    Array.prototype.forEach.call(document.querySelectorAll('.choice-option[data-terminal-right-click]'), function (b) {
      var on = b.dataset.terminalRightClick === next;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  App.setTerminalRightClick = function (mode) {
    var next = normalizeTerminalRightClick(mode);
    syncTerminalRightClickOptions(next);
    if (App.terminalRightClick === next) return;
    App.terminalRightClick = next;
    call('ui:set-terminal-right-click', { mode: next }).then(function (res) {
      if (!res.ok) UI.toast('保存终端右键设置失败：' + ((res.error && res.error.message) || '未知错误'), 'error');
    });
  };

  // ==================== 极简模式 / 标签栏动作 ====================

  function applyMinimalMode() {
    var on = !!App.minimalMode;
    var appEl = document.getElementById('app');
    if (appEl) appEl.classList.toggle('minimal-mode', on);
    document.body.classList.toggle('minimal-mode', on);
    var exitBtn = App.els['tabbar-minimal-btn'];
    if (exitBtn) exitBtn.classList.toggle('hidden', !on);
    var moreBtn = App.els['tabbar-more-btn'];
    if (moreBtn) moreBtn.classList.toggle('hidden', !on);
    var headerBtn = App.els['btn-minimal'];
    if (headerBtn) headerBtn.title = '极简模式：只保留标签页与内容区域';
    requestAnimationFrame(function () {
      var t = App.activeTab();
      if (t && t.type === 'term') App.terminalTabs.fitActive(t.id);
      ensureActiveTabVisible();
    });
  }

  App.setMinimalMode = function (on) {
    var next = !!on;
    if (App.minimalMode === next) return;
    App.minimalMode = next;
    applyMinimalMode();
    closeConnFilter();
    closeActionMenu();
    call('ui:set-minimal', { minimal: next }).then(function (res) {
      if (!res.ok) UI.toast('保存极简模式状态失败：' + ((res.error && res.error.message) || '未知错误'), 'error');
    });
  };

  App.updateTabbarTransfer = function () {
    var btn = App.els['tabbar-transfer-btn'];
    if (!btn) return;
    var tab = App.activeTab();
    var ttab = tab && tab.type === 'term' ? App.terminalTabs.tabs.get(tab.id) : null;
    var connected = !!(ttab && !ttab.disposed && ttab.sessionId && ttab.status === 'connected');
    var open = !!(connected && ttab._sftp && !ttab._sftp.disposed && ttab._sftp.online && ttab.transferPaneEl && !ttab.transferPaneEl.classList.contains('hidden'));
    btn.disabled = !connected;
    btn.classList.toggle('active', open);
    var cur = ttab ? (ttab.cwd || ttab.remoteHome || '') : '';
    var viaInfo = '';
    if (ttab && ttab.sshStack && ttab.sshStack.length) {
      var baseLabel = (ttab.connection && (ttab.connection.name || ttab.connection.username + '@' + ttab.connection.host)) || '原 SSH 会话';
      var chain = [baseLabel].concat(ttab.sshStack.map(function (t) { return t.name; }));
      viaInfo = '，当前 SSH 层次：' + chain.join(' → ') + '（文件传输跟随最内层目标）';
    }
    btn.title = connected
      ? ('文件传输：在终端下方打开并同步当前目录' + (cur ? '（' + cur + '）' : '') + viaInfo)
      : (tab && tab.type === 'term' ? '连接成功后可使用文件传输' : '打开 SSH 终端后可使用文件传输');
  };

  function openTransferForActiveTab() {
    var tab = App.activeTab();
    if (!tab || tab.type !== 'term') return;
    var ttab = App.terminalTabs.tabs.get(tab.id);
    if (!ttab) return;
    App.terminalTabs._openSftpAt(ttab, '');
  }

  var actionMenu = null;

  function closeActionMenu() {
    if (!actionMenu) return;
    var m = actionMenu;
    actionMenu = null;
    document.removeEventListener('mousedown', m.onDocDown, true);
    document.removeEventListener('keydown', m.onDocKey, true);
    window.removeEventListener('blur', closeActionMenu);
    window.removeEventListener('resize', closeActionMenu);
    if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
  }

  function openActionMenu(items, pos) {
    closeActionMenu();
    closeConnFilter();
    var menuEl = el('div', { className: 'conn-menu', role: 'menu' });
    menuEl.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
    items.forEach(function (it) {
      if (it.separator) { menuEl.appendChild(el('div', { className: 'conn-menu-sep' })); return; }
      var btn = el('button', { className: 'conn-menu-item', type: 'button', role: 'menuitem', disabled: !!it.disabled }, [
        el('span', { className: 'conn-menu-icon', text: it.icon || '' }),
        el('span', { text: it.label })
      ]);
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closeActionMenu();
        if (it.action) it.action();
      });
      menuEl.appendChild(btn);
    });
    document.body.appendChild(menuEl);
    var mr = menuEl.getBoundingClientRect();
    var vw = window.innerWidth, vh = window.innerHeight;
    var left = pos && typeof pos.x === 'number' ? pos.x : 8;
    var top = pos && typeof pos.y === 'number' ? pos.y : 8;
    if (left + mr.width > vw - 8) left = left - mr.width;
    if (top + mr.height > vh - 8) top = top - mr.height;
    left = Math.max(8, Math.min(left, vw - mr.width - 8));
    top = Math.max(8, Math.min(top, vh - mr.height - 8));
    menuEl.style.left = Math.round(left) + 'px';
    menuEl.style.top = Math.round(top) + 'px';
    actionMenu = {
      el: menuEl,
      onDocDown: function (ev) {
        if (menuEl.contains(ev.target)) return;
        closeActionMenu();
      },
      onDocKey: function (ev) {
        if (ev.key === 'Escape') { ev.stopPropagation(); closeActionMenu(); }
      }
    };
    setTimeout(function () {
      if (!actionMenu || actionMenu.el !== menuEl) return;
      document.addEventListener('mousedown', actionMenu.onDocDown, true);
      document.addEventListener('keydown', actionMenu.onDocKey, true);
      window.addEventListener('blur', closeActionMenu);
      window.addEventListener('resize', closeActionMenu);
      var first = menuEl.querySelector('.conn-menu-item:not(:disabled)');
      if (first) { try { first.focus(); } catch (e) {} }
    }, 0);
  }

  function openTabbarMoreMenu() {
    var btn = App.els['tabbar-more-btn'];
    var r = btn ? btn.getBoundingClientRect() : { right: 40, bottom: 40 };
    var locked = !App.vaultStatus || App.vaultStatus.locked;
    openActionMenu([
      { icon: '数', label: '数据保险箱', disabled: !App.vaultStatus || !!App.vaultStatus.locked, action: function () { if (typeof ctx.openDataVault === 'function') ctx.openDataVault(); } },
      { icon: '设', label: '设置', action: function () { openSettingsModal('general'); } },
      { icon: '安', label: '安全设置', action: openSecurityModal },
      { icon: '锁', label: '锁定保险箱', disabled: locked || !App.vaultStatus || !App.vaultStatus.hasMaster || !!App.vaultStatus.vaultLocked, action: function () { lockVault(); } },
      { icon: '志', label: '打开日志目录', action: function () { openSystemDir('system:open-log-dir'); } },
      { separator: true },
      { icon: '退', label: '退出极简模式', action: function () { App.setMinimalMode(false); } }
    ], { x: r.right, y: r.bottom + 4 });
  }

  function openTabContextMenu(tab, pos) {
    if (!tab || tab.type === 'welcome') return;
    var items = [];
    if (tab.type === 'term') {
      var ttab = App.terminalTabs.tabs.get(tab.id);
      var alive = !!(ttab && !ttab.disposed);
      var connected = !!(alive && ttab.sessionId && ttab.status === 'connected');
      items.push({
        icon: '复', label: '复制', disabled: !alive,
        action: function () {
          if (!ttab || ttab.disposed) return;
          var src = ttab.connection || {};
          // 复制标签新开独立 SSH 会话：取当前最新连接配置，避免沿用旧配置或共享原会话状态
          var c = src.id ? (App.connections || []).find(function (x) { return x && x.id === src.id; }) : null;
          if (!c) { UI.toast('该连接已不存在，无法复制标签', 'error'); return; }
          openTerminal(c);
        }
      });
      items.push({ icon: '清', label: '清屏', disabled: !alive || !ttab.term, action: function () { if (ttab && ttab.term) { try { ttab.term.clear(); } catch (e) {} } } });
      items.push({ icon: '连', label: '重连', disabled: !alive || !!ttab.connecting, action: function () { if (ttab) App.terminalTabs.reconnect(ttab); } });
      items.push({ icon: '传', label: '文件传输', disabled: !connected, action: function () { if (ttab) App.terminalTabs._openSftpAt(ttab, ''); } });
    } else if (tab.type === 'sftp') {
      var stab = App.sftpTabs.tabs.get(tab.id);
      items.push({ icon: '终', label: '打开终端', action: function () { App.openTerminalById(tab.connectionId); } });
      items.push({ icon: '连', label: '重连', disabled: !stab || !!stab.connecting, action: function () { if (stab) App.sftpTabs.reconnect(stab); } });
    }
    if (tab.closable !== false) {
      if (items.length) items.push({ separator: true });
      items.push({ icon: '关', label: '关闭标签', action: function () { App.closeTab(tab); } });
    }
    if (!items.length) return;
    openActionMenu(items, pos);
  }

  // ==================== 标签与工作区 ====================

  App.addTab = function (meta) {
    var tab = Object.assign({ id: uid('tab'), closable: true, status: 'connecting' }, meta);
    App.tabs.push(tab);
    renderTabs();
    return tab;
  };

  App.removeTab = function (tab) {
    var idx = App.tabs.findIndex(function (t) { return t.id === tab.id; });
    if (idx < 0) return;
    App.tabs.splice(idx, 1);
    if (App.activeTabId === tab.id) {
      var next = App.tabs[Math.min(idx, App.tabs.length - 1)] || App.tabs[0];
      App.activeTabId = next ? next.id : 'welcome';
    }
    renderTabs();
    updateViews();
    App.onActiveTabChanged();
  };

  App.activateTab = function (id) {
    if (!App.tabs.some(function (t) { return t.id === id; })) return;
    App.activeTabId = id;
    renderTabs();
    updateViews();
    App.onActiveTabChanged();
  };

  App.closeTab = function (tab) {
    if (!tab || tab.closable === false) return;
    if (tab.type === 'term') App.terminalTabs.close(tab);
    else if (tab.type === 'sftp') App.sftpTabs.close(tab);
    else if (tab.type === 'datavault') {
      if (typeof ctx.closeDataVaultTab === 'function') ctx.closeDataVaultTab(tab);
      else App.removeTab(tab);
    }
  };

  App.activeTab = function () {
    return App.tabs.find(function (t) { return t.id === App.activeTabId; }) || null;
  };

  App.onActiveTabChanged = function () {
    var t = App.activeTab();
    if (t && t.type === 'term') {
      App.terminalTabs.fitActive(t.id);
    } else if (t && t.type === 'sftp') App.sftpTabs.onActivated(t);
    App.updateTabbarTransfer();
  };

  App.refreshTabStatus = function (tab) {
    var btn = App.els.tabbar.querySelector('.tab[data-tab-id="' + tab.id + '"]');
    if (!btn) return;
    var dot = btn.querySelector('.tab-dot');
    if (dot) dot.className = 'tab-dot status-' + (tab.status || 'idle');
  };

  // 刷新标签标题/主机末尾/提示（例如触发文件传输并识别到嵌套目标和层次后显示 A → B）
  App.refreshTabDisplay = function (tab) {
    if (!tab || !App.els.tabbar) return;
    var btn = App.els.tabbar.querySelector('.tab[data-tab-id="' + tab.id + '"]');
    if (!btn) return;
    var btnTitle = tab.tooltip || tab.title;
    btn.title = btnTitle;
    var titleEl = btn.querySelector('.tab-title');
    if (titleEl) titleEl.textContent = tab.title || '';
    var hostEl = btn.querySelector('.tab-host');
    if (hostEl) {
      hostEl.textContent = tab.hostTail || '';
      hostEl.title = btnTitle;
      hostEl.classList.toggle('hidden', !tab.hostTail);
    }
    if (tab.id === App.activeTabId) ensureActiveTabVisible();
  };

  // 标签过多导致标签栏溢出时，保证当前激活标签始终保持在可视区域内
  function ensureActiveTabVisible() {
    var bar = App.els.tabbar;
    if (!bar) return;
    var active = bar.querySelector('.tab.active');
    if (!active) return;
    var barRect = bar.getBoundingClientRect();
    var tabRect = active.getBoundingClientRect();
    if (!barRect.width || !tabRect.width) return;
    var cs = window.getComputedStyle(bar);
    var padLeft = parseFloat(cs.paddingLeft) || 0;
    var padRight = parseFloat(cs.paddingRight) || 0;
    var viewLeft = barRect.left + padLeft;
    var viewRight = barRect.right - padRight;
    if (tabRect.left < viewLeft) {
      bar.scrollLeft = Math.max(0, bar.scrollLeft - (viewLeft - tabRect.left));
    } else if (tabRect.right > viewRight) {
      bar.scrollLeft += tabRect.right - viewRight;
    }
  }

  function renderTabs() {
    var bar = App.els.tabbar;
    if (!bar) return;
    var prevScrollLeft = bar.scrollLeft;
    bar.innerHTML = '';
    App.tabs.forEach(function (tab) {
      var active = tab.id === App.activeTabId;
      var btnTitle = tab.tooltip || tab.title;
      var iconEl;
      if (tab.type === 'welcome') {
        iconEl = el('span', { className: 'tab-icon' });
        iconEl.innerHTML = HOME_ICON_SVG;
      } else {
        iconEl = el('span', { className: 'tab-icon', text: tab.icon || '•' });
      }
      var btn = el('div', { className: 'tab' + (active ? ' active' : '') + (tab.type === 'welcome' ? ' tab-welcome' : ''), role: 'tab', tabindex: '-1', title: btnTitle, dataset: { tabId: tab.id } }, [
        iconEl,
        el('span', { className: 'tab-title', text: tab.title }),
        tab.hostTail ? el('span', { className: 'tab-host mono', text: tab.hostTail, title: btnTitle }) : null,
        tab.type !== 'welcome' ? el('span', { className: 'tab-dot status-' + (tab.status || 'idle'), title: tab.status || '' }) : null,
        tab.closable !== false ? el('button', { className: 'tab-close', type: 'button', title: '关闭标签', text: '×' }) : null
      ]);
      btn.addEventListener('click', function (e) {
        if (e.target.closest && e.target.closest('.tab-close')) return;
        App.activateTab(tab.id);
      });
      btn.addEventListener('auxclick', function (e) {
        if (e.button === 1 && tab.closable !== false) { e.preventDefault(); App.closeTab(tab); }
      });
      btn.addEventListener('contextmenu', function (e) {
        if (tab.type === 'welcome') return;
        e.preventDefault();
        e.stopPropagation();
        openTabContextMenu(tab, { x: e.clientX, y: e.clientY });
      });
      var cb = btn.querySelector('.tab-close');
      if (cb) cb.addEventListener('click', function (e) { e.stopPropagation(); App.closeTab(tab); });
      bar.appendChild(btn);
    });
    bar.appendChild(el('button', { className: 'tab-new', type: 'button', title: '新建连接', text: '+', onclick: function () { openConnectionDialog(null); } }));
    bar.scrollLeft = prevScrollLeft;
    ensureActiveTabVisible();
    App.updateTabbarTransfer();
  }

  function updateViews() {
    var views = App.els['view-container'].querySelectorAll('.view');
    for (var i = 0; i < views.length; i++) {
      views[i].classList.toggle('hidden', views[i].dataset.tabId !== App.activeTabId);
    }
  }

  async function openConnection(c) {
    if (!c) return;
    var proto = connProtocol(c);
    if (proto === 'vnc') await App.openVncConnection(c);
    else if (proto === 'rdp') await App.openRdpConnection(c);
    else await openTerminal(c);
  }

  App.openConnection = openConnection;

  App.openTerminalById = function (id) {
    var c = App.connections.find(function (x) { return x.id === id; });
    if (!c) { UI.toast('连接不存在', 'error'); return; }
    openConnection(c);
  };

  // 记录最近使用时间，欢迎页“最近连接”按此时间排序并持久化到 ui-state.json
  function markConnectionUsed(c) {
    if (!c || !c.id) return;
    if (!App.connectionLastUsed || typeof App.connectionLastUsed !== 'object') App.connectionLastUsed = {};
    App.connectionLastUsed[c.id] = new Date().toISOString();
    if (typeof ctx.renderWelcome === 'function') ctx.renderWelcome();
    call('connections:mark-used', { id: c.id }).then(function (res) {
      if (res && res.ok && res.data && res.data.id && res.data.at) {
        // 若期间没有更新的使用记录，用主进程时间校准
        if (App.connectionLastUsed[res.data.id] <= res.data.at) App.connectionLastUsed[res.data.id] = res.data.at;
      }
    });
  }

  async function openTerminal(c) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    markConnectionUsed(ready);
    App.terminalTabs.open(ready);
  }

  App.openVncConnection = async function (c) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    c = ready;
    if (!c || connProtocol(c) !== 'vnc') { UI.toast('该连接不是 VNC 连接', 'error'); return; }
    markConnectionUsed(c);
    var secret = null;
    if (!c.hasPassword) {
      var activeRes = await call('remote:vnc-open', { connectionId: c.id, checkExisting: true });
      if (activeRes.ok && activeRes.data && activeRes.data.reused) return;
      if (!activeRes.ok) { UI.toast((activeRes.error && activeRes.error.message) || '打开 VNC 窗口失败', 'error'); return; }
      var val = await UI.secretDialog({
        title: '输入 VNC 密码',
        label: '密码',
        placeholder: connTarget(c),
        hint: '如 VNC 服务器无需密码可留空；密码仅用于本次连接，如需保存请在“编辑连接”中设置。'
      });
      if (val === null) return;
      secret = { password: val };
    }
    var res = await call('remote:vnc-open', { connectionId: c.id, secret: secret });
    if (res.ok) return;
    UI.toast((res.error && res.error.message) || '打开 VNC 窗口失败', 'error');
  };

  App.openRdpConnection = async function (c, secret) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    c = ready;
    if (!c || connProtocol(c) !== 'rdp') { UI.toast('该连接不是远程桌面连接', 'error'); return; }
    if (!supportsRdp()) {
      UI.toast('当前系统暂不支持内置远程桌面（Linux 内置，Windows 调用系统 mstsc）', 'info', 3600);
      return;
    }
    markConnectionUsed(c);
    if (isWindowsPlatform()) {
      var winRes = await call('remote:rdp-open', { connectionId: c.id });
      if (winRes.ok) {
        UI.toast('已调用系统远程桌面（mstsc）打开 ' + connTarget(c), 'success', 3200);
        return;
      }
      UI.toast((winRes.error && winRes.error.message) || '启动系统远程桌面失败', 'error');
      return;
    }
    var pwdSecret = secret || null;
    if (!pwdSecret && !c.hasPassword) {
      var activeRes = await call('remote:rdp-open', { connectionId: c.id, checkExisting: true });
      if (activeRes.ok && activeRes.data && activeRes.data.reused) return;
      if (!activeRes.ok) { UI.toast((activeRes.error && activeRes.error.message) || '打开远程桌面失败', 'error'); return; }
      var val = await UI.secretDialog({
        title: '输入远程桌面密码',
        label: '密码',
        placeholder: (c.domain ? c.domain + '\\' : '') + (c.username || '') + '@' + c.host + ':' + c.port,
        hint: '密码仅用于本次远程桌面连接；如需保存请在“编辑连接”中设置。'
      });
      if (val === null) return;
      pwdSecret = { password: val };
    }
    var res = await call('remote:rdp-open', { connectionId: c.id, secret: pwdSecret });
    if (res.ok) return;
    var err = res.error || {};
    if (err.code === 'AUTH_REQUIRED') {
      var val2 = await UI.secretDialog({
        title: '输入远程桌面密码',
        label: '密码',
        placeholder: (c.domain ? c.domain + '\\' : '') + (c.username || '') + '@' + c.host + ':' + c.port
      });
      if (val2 === null) return;
      pwdSecret = { password: val2 };
      res = await call('remote:rdp-open', { connectionId: c.id, secret: pwdSecret });
      if (res.ok) return;
      err = res.error || {};
    }
    if (err.code === 'RDP_CERT_UNKNOWN' || err.code === 'RDP_CERT_CHANGED') {
      var d = err.details || {};
      var changed = err.code === 'RDP_CERT_CHANGED';
      var detailLines = [
        'SHA-256: ' + (d.fingerprint256 || '—'),
        changed && d.previousFingerprint256 ? '之前信任: ' + d.previousFingerprint256 : '',
        '主题: ' + (d.subject || '—'),
        '颁发者: ' + (d.issuer || '—'),
        '有效期: ' + (d.validFrom || '—') + ' 至 ' + (d.validTo || '—')
      ].filter(Boolean);
      if (changed) detailLines.push('', '证书变化可能是服务器重装或更换证书，也可能存在中间人攻击；请核对指纹后再决定是否信任。');
      var ok = await UI.confirmDialog({
        title: changed ? '远程桌面证书已变化' : '确认远程桌面证书',
        message: (changed ? '远程桌面服务器 ' : '首次连接远程桌面 ') + (d.host || c.host) + ':' + (d.port || c.port) + (changed ? ' 的证书与之前信任的不一致' : '，请核对服务器证书指纹'),
        detail: detailLines.join('\n'),
        confirmText: changed ? '替换信任并连接' : '信任并连接',
        danger: changed
      });
      if (!ok) return;
      var retryRes = await call('remote:rdp-open', {
        connectionId: c.id, secret: pwdSecret,
        trustHost: !changed, replaceCert: changed
      });
      if (retryRes.ok) return;
      UI.toast((retryRes.error && retryRes.error.message) || '打开远程桌面失败', 'error');
      return;
    }
    UI.toast(err.message || '打开远程桌面失败', 'error');
  };

  App.openSftpTab = async function (c, sessionId, remotePath) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    c = ready;
    markConnectionUsed(c);
    var owner = sessionId ? App.terminalTabs.findBySession(sessionId) : null;
    if (owner) {
      App.terminalTabs.openEmbeddedTransfer(owner, remotePath || '');
      return;
    }
    // 没有现成的终端会话时，先打开 SSH 标签，连接成功后在终端下方展开文件传输
    App.terminalTabs.open(c, { openTransfer: true, remotePath: remotePath || '' });
  };

  // 标签页显示的地址末尾：IPv4 取最后两段，域名取最后两段，IPv6 取最后一段
  App.hostTail = function (host) {
    var h = String(host || '').trim().replace(/^\[|\]$/g, '');
    if (!h) return '';
    var v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (v4) return v4[3] + '.' + v4[4];
    if (h.indexOf(':') >= 0) {
      var segs = h.split(':').filter(function (s) { return !!s; });
      return segs.length ? segs[segs.length - 1] : '';
    }
    var parts = h.split('.').filter(function (s) { return !!s; });
    if (parts.length >= 2) return parts.slice(-2).join('.');
    return h;
  };

  // ==================== 连接失败交互（主机密钥 / 临时凭据） ====================

  // 合并重试凭据：byConnection 按连接 ID 逐跳保留，避免跳板机密码被目标主机密码覆盖
  App.mergeSecretPatch = function (base, patch) {
    var next = Object.assign({}, base || {});
    if (patch && patch.byConnection && typeof patch.byConnection === 'object') {
      next.byConnection = Object.assign({}, next.byConnection || {}, patch.byConnection);
    } else if (patch && typeof patch === 'object') {
      Object.assign(next, patch);
    }
    return next;
  };

  // 按跳板机链深度计算连接重试上限：每跳可能需要确认主机密钥并输入一次密码
  App.maxConnectAttempts = function (connection) {
    var depth = 0;
    var seen = {};
    var byId = {};
    (App.connections || []).forEach(function (c) { if (c && c.id) byId[c.id] = c; });
    var current = connection || null;
    if (current && current.id && byId[current.id]) current = byId[current.id];
    while (current && current.jumpConnectionId) {
      var jumpId = String(current.jumpConnectionId).trim();
      if (!jumpId || seen[jumpId]) break;
      seen[jumpId] = true;
      var jump = byId[jumpId];
      if (!jump) break;
      depth++;
      current = jump;
    }
    return 5 + depth * 2;
  };

  App.handleConnectFailure = async function (err, connection) {
    if (!err) return null;
    if (err.code === 'VAULT_LOCKED') {
      var unlocked = await ensureVaultUnlocked();
      return unlocked ? { retry: true } : null;
    }
    if (err.code === 'HOST_KEY_UNKNOWN' || err.code === 'HOST_KEY_CHANGED' || err.code === 'HOST_KEY_REVOKED') {
      var ok = await UI.hostKeyDialog(err);
      if (!ok) return null;
      var d = err.details || {};
      var tr = await call('ssh:trust-host', {
        host: d.host, port: d.port, keyType: d.keyType, blob: d.blob,
        replace: err.code === 'HOST_KEY_CHANGED' || err.code === 'HOST_KEY_REVOKED'
      });
      if (!tr.ok) { UI.toast('保存主机密钥失败：' + tr.error.message, 'error'); return null; }
      UI.toast('已更新 known_hosts，继续连接', 'success', 2200);
      return { retry: true };
    }

    var details = err.details || {};
    var hasDetailConn = Object.prototype.hasOwnProperty.call(details, 'connectionId');
    var authId = hasDetailConn ? String(details.connectionId === undefined || details.connectionId === null ? '' : details.connectionId) : '';
    var authConn = (authId && (App.connections || []).find(function (x) { return x.id === authId; })) || connection || {};
    var secretKey = hasDetailConn ? authId : String((connection && connection.id) || '');
    var isOtherConn = !!(hasDetailConn && connection && authId && authId !== String(connection.id || ''));
    var promptUser = details.username || authConn.username || '';
    var promptHost = details.host || authConn.host || '';
    var targetLabel = promptUser + '@' + promptHost;
    function secretPatch(secret) {
      var by = {};
      by[secretKey] = secret;
      return { secret: { byConnection: by } };
    }

    if (err.code === 'AUTH_REQUIRED') {
      var kind = details.kind || 'password';
      var isPass = kind === 'passphrase';
      var title = isPass
        ? (isOtherConn ? '输入跳板机私钥口令' : '输入私钥口令')
        : (isOtherConn ? '输入跳板机密码' : '输入 SSH 密码');
      var val = await UI.secretDialog({
        title: title,
        label: isPass ? '私钥口令' : '密码',
        placeholder: isPass ? '该私钥已加密，请输入口令' : targetLabel,
        hint: isOtherConn ? ('跳板机：' + ((authConn && authConn.name) || targetLabel) + '；仅用于本次连接，不会保存。') : undefined
      });
      if (val === null) return null;
      if (isPass) return secretPatch({ passphrase: val });
      return secretPatch({ password: val });
    }
    var canRetryPassword = isOtherConn
      ? authConn.authType === 'password'
      : !!(connection && (connection.authType === 'password' || connection.nested));
    if (err.code === 'AUTH_FAILED' && canRetryPassword) {
      var val2 = await UI.secretDialog({
        title: isOtherConn ? '跳板机认证失败' : '认证失败',
        label: '重新输入密码',
        placeholder: isOtherConn
          ? ('跳板机 ' + ((authConn && authConn.name) || targetLabel) + ' 用户名或密码不正确，请重试')
          : '用户名或密码不正确，请重试',
        hint: '密码仅用于本次连接尝试；如需保存请在“编辑连接”中设置。'
      });
      if (val2 === null) return null;
      return secretPatch({ password: val2 });
    }
    return null;
  };

  // ==================== 装配拆分模块 ====================

  (window.HtermAppModules || []).forEach(function (install) { install(ctx); });

  var updateVaultPill = ctx.updateVaultPill;
  var onUnlocked = ctx.onUnlocked;
  var showUnlockModal = ctx.showUnlockModal;
  var ensureVaultUnlocked = ctx.ensureVaultUnlocked;
  var ensureConnectionUnlocked = ctx.ensureConnectionUnlocked;
  var openSecurityModal = ctx.openSecurityModal;
  var openBatchConnectionsModal = ctx.openBatchConnectionsModal;
  var lockVault = ctx.lockVault;
  var onVaultAutoLocked = ctx.onVaultAutoLocked;
  App.ensureVaultUnlocked = ensureVaultUnlocked;
  var openConnFilter = ctx.openConnFilter;
  var onConnFilterInput = ctx.onConnFilterInput;
  var onConnFilterKeydown = ctx.onConnFilterKeydown;
  var closeConnFilter = ctx.closeConnFilter;
  var loadConnections = ctx.loadConnections;
  var renderSidebar = ctx.renderSidebar;
  var deleteSelectedConnections = ctx.deleteSelectedConnections;
  var toggleSelectAllVisible = ctx.toggleSelectAllVisible;
  var connProtocol = ctx.connProtocol;
  var connTarget = ctx.connTarget;
  var supportsRdp = ctx.supportsRdp;
  var isWindowsPlatform = ctx.isWindowsPlatform;
  var openConnectionDialog = ctx.openConnectionDialog;
  var openSettingsModal = ctx.openSettingsModal;
  var openSystemDir = ctx.openSystemDir;
  var renderWelcome = ctx.renderWelcome;
  var loadTransfers = ctx.loadTransfers;
  var onTransferUpdate = ctx.onTransferUpdate;
  var renderTransferDrawer = ctx.renderTransferDrawer;
  var openTransferModal = ctx.openTransferModal;

  // ==================== 启动 ====================

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { App.init(); });
  } else {
    App.init();
  }
})();
