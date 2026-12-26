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
  function lockIcon(extraClass, title) {
    var span = el('span', { className: 'lock-icon-wrap' + (extraClass ? ' ' + extraClass : ''), title: title || '' });
    span.innerHTML = LOCK_ICON_SVG;
    return span;
  }

  var vaultUnlockPrompt = null;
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
    connections: [],
    tabs: [{ id: 'welcome', type: 'welcome', title: '欢迎', icon: '◆', closable: false, status: '' }],
    activeTabId: 'welcome',
    transferJobs: new Map(),
    vaultStatus: null,
    minimalMode: false,
    theme: 'dark',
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
    _searchText: ''
  };
  window.App = App;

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
      'welcome-body', 'vault-pill', 'btn-vault-pill', 'btn-minimal', 'btn-settings', 'btn-security', 'btn-lock', 'btn-open-logs', 'transfer-drawer',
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
      App.sshProtocol = !!pref.data.sshProtocol;
      App.sshProtocolRegistered = !!pref.data.sshProtocolRegistered;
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
    App.terminalTabs._openSftpAt(ttab, ttab.cwd || ttab.remoteHome || '');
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
      items.push({ icon: '清', label: '清屏', disabled: !alive || !ttab.term, action: function () { if (ttab && ttab.term) { try { ttab.term.clear(); } catch (e) {} } } });
      items.push({ icon: '连', label: '重连', disabled: !alive || !!ttab.connecting, action: function () { if (ttab) App.terminalTabs.reconnect(ttab); } });
      items.push({ icon: '传', label: '文件传输', disabled: !connected, action: function () { if (ttab) App.terminalTabs._openSftpAt(ttab, ttab.cwd || ttab.remoteHome || ''); } });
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

  // ==================== 连接信息搜索过滤下拉 ====================

  var connFilter = null;

  function connHasOpenTab(c) {
    var found = false;
    App.tabs.forEach(function (t) { if (t.type === 'term' && t.connectionId === c.id) found = true; });
    return found;
  }

  function hostLastSegment(host) {
    var h = String(host || '').trim().toLowerCase();
    var idx = h.lastIndexOf('.');
    return idx >= 0 ? h.slice(idx + 1) : h;
  }

  function numericTokenRank(c, tok) {
    var last = hostLastSegment(c.host);
    if (last === tok) return 0;
    if (last.indexOf(tok) === 0) return 1;
    if (last.indexOf(tok) >= 0) return 2;
    return 3;
  }

  function connSearchText(c) {
    return [c.name, c.host, c.username, c.group, c.domain, c.port, protocolLabel(c), connTarget(c), hostLastSegment(c.host)].join(' ').toLowerCase();
  }

  function filterConnectionsByQuery(query) {
    var raw = String(query || '').trim().toLowerCase();
    var tokens = raw ? raw.split(/\s+/).filter(Boolean) : [];
    var list = (App.connections || []).slice().sort(function (a, b) {
      return String(a.name || a.host || '').localeCompare(String(b.name || b.host || ''), 'zh-CN');
    });
    if (!tokens.length) return list;
    var matched = [];
    list.forEach(function (c) {
      var hay = connSearchText(c);
      if (!tokens.every(function (tok) { return hay.indexOf(tok) >= 0; })) return;
      var rank = 0;
      tokens.forEach(function (tok) {
        if (/^\d+$/.test(tok)) rank += numericTokenRank(c, tok);
      });
      matched.push({ c: c, rank: rank });
    });
    matched.sort(function (a, b) {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return String(a.c.name || a.c.host || '').localeCompare(String(b.c.name || b.c.host || ''), 'zh-CN');
    });
    return matched.map(function (m) { return m.c; });
  }

  function closeConnFilter(opts) {
    opts = opts || {};
    var f = connFilter;
    if (f) {
      connFilter = null;
      document.removeEventListener('mousedown', f.onDocDown, true);
      window.removeEventListener('resize', f.onResize);
      if (f.el && f.el.parentNode) f.el.parentNode.removeChild(f.el);
    }
    var input = App.els['tabbar-conn-filter'];
    if (input) {
      input.classList.remove('active');
      input.setAttribute('aria-expanded', 'false');
      if (opts.clear && input.value) input.value = '';
    }
  }

  function syncConnFilterActive() {
    if (!connFilter) return;
    var nodes = connFilter.list.querySelectorAll('.conn-filter-item');
    for (var i = 0; i < nodes.length; i++) {
      var on = i === connFilter.activeIndex;
      nodes[i].classList.toggle('active', on);
      if (on) { try { nodes[i].scrollIntoView({ block: 'nearest' }); } catch (e) {} }
    }
  }

  function renderConnFilterList() {
    if (!connFilter) return;
    var f = connFilter;
    var items = filterConnectionsByQuery(f.input.value);
    f.items = items;
    f.activeIndex = items.length ? Math.min(Math.max(f.activeIndex, 0), items.length - 1) : -1;
    var locked = !App.vaultStatus || App.vaultStatus.locked;
    var list = f.list;
    list.innerHTML = '';
    if (locked) {
      list.appendChild(el('div', { className: 'conn-filter-empty', text: '保险箱已锁定，解锁后可搜索并打开连接。' }));
      return;
    }
    if (!App.connections.length) {
      list.appendChild(el('div', { className: 'conn-filter-empty', text: '还没有保存的连接。可以点击左侧“+ 新建”添加连接。' }));
      return;
    }
    if (!items.length) {
      list.appendChild(el('div', { className: 'conn-filter-empty', text: '没有匹配的连接，试试名称、主机、用户名或分组关键词。' }));
      return;
    }
    items.forEach(function (c, idx) {
      var open = connHasOpenTab(c);
      var proto = connProtocol(c);
      var item = el('button', {
        className: 'conn-filter-item' + (idx === f.activeIndex ? ' active' : ''),
        type: 'button', role: 'option', dataset: { connId: c.id }
      }, [
        el('span', { className: 'conn-filter-main' }, [
          el('span', { className: 'conn-filter-name' }, [
            el('span', { className: 'proto-chip proto-' + proto, text: protocolLabel(c) }),
            el('span', { text: c.name || c.host }),
            connectionNeedsVault(c) ? lockIcon('conn-lock', c.inVault ? '已放入保险箱，打开时需解锁保险箱' : '共用保险箱中的密码，打开时需解锁保险箱') : null
          ]),
          el('span', { className: 'conn-filter-sub mono', text: connTarget(c) })
        ]),
        el('span', { className: 'conn-filter-meta' }, [
          connectionNeedsVault(c) ? el('span', { className: 'mini-chip', text: '保险箱' }) : null,
          c.group ? el('span', { className: 'mini-chip', text: c.group }) : null,
          open ? el('span', { className: 'mini-chip saved', text: '已打开' }) : null
        ])
      ]);
      item.addEventListener('mouseenter', function () {
        if (!connFilter || connFilter !== f || f.activeIndex === idx) return;
        f.activeIndex = idx;
        syncConnFilterActive();
      });
      item.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
      item.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openFilterConnection(c);
      });
      list.appendChild(item);
    });
  }

  function openFilterConnection(c) {
    closeConnFilter({ clear: true });
    if (!App.vaultStatus || App.vaultStatus.locked) { showUnlockModal(App.vaultStatus); return; }
    var existing = null;
    App.tabs.forEach(function (t) { if (t.type === 'term' && t.connectionId === c.id) existing = t; });
    if (existing) {
      if (connectionNeedsVault(c) && App.vaultStatus.vaultLocked) {
        ensureConnectionUnlocked(c).then(function (ready) { if (ready) App.activateTab(existing.id); });
        return;
      }
      App.activateTab(existing.id);
      return;
    }
    openConnection(c);
  }

  function positionConnFilter() {
    if (!connFilter) return;
    var input = App.els['tabbar-conn-filter'];
    if (!input) return;
    var pop = connFilter.el;
    var rect = input.getBoundingClientRect();
    var pr = pop.getBoundingClientRect();
    var left = Math.min(Math.max(8, rect.right - pr.width), window.innerWidth - pr.width - 8);
    var top = rect.bottom + 6;
    if (top + pr.height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - pr.height - 8);
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
    pop.style.minWidth = Math.max(260, Math.round(rect.width)) + 'px';
  }

  function openConnFilter() {
    var input = App.els['tabbar-conn-filter'];
    if (!input) return;
    if (connFilter) {
      connFilter.activeIndex = 0;
      renderConnFilterList();
      positionConnFilter();
      return;
    }
    closeActionMenu();
    var list = el('div', { className: 'conn-filter-list', role: 'listbox' });
    var pop = el('div', { className: 'conn-filter-pop', id: 'conn-filter-pop', role: 'listbox' }, [
      list,
      el('div', { className: 'conn-filter-foot' }, [
        el('span', { text: '↑↓ 选择 · Enter 打开 · Esc 关闭' }),
        el('span', { text: '按名称 / 主机 / 用户 / 分组过滤' })
      ])
    ]);
    document.body.appendChild(pop);
    input.classList.add('active');
    input.setAttribute('aria-expanded', 'true');
    var f = { el: pop, list: list, input: input, items: [], activeIndex: 0 };
    f.onDocDown = function (ev) {
      if (pop.contains(ev.target) || input.contains(ev.target) || input === ev.target) return;
      closeConnFilter({ clear: true });
    };
    f.onResize = function () { closeConnFilter(); };
    connFilter = f;
    renderConnFilterList();
    positionConnFilter();
    document.addEventListener('mousedown', f.onDocDown, true);
    window.addEventListener('resize', f.onResize);
  }

  function onConnFilterInput() {
    if (!connFilter) { openConnFilter(); return; }
    connFilter.activeIndex = 0;
    renderConnFilterList();
    positionConnFilter();
  }

  function onConnFilterKeydown(ev) {
    if (!connFilter) {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); openConnFilter(); }
      return;
    }
    var f = connFilter;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!f.items.length) return;
      var delta = ev.key === 'ArrowDown' ? 1 : -1;
      f.activeIndex = (f.activeIndex + delta + f.items.length) % f.items.length;
      syncConnFilterActive();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      var c = f.items[f.activeIndex];
      if (c) openFilterConnection(c);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeConnFilter({ clear: true });
      try { f.input.blur(); } catch (e) {}
    }
  }

  // ==================== 保险箱状态 / UI ====================

  function isSecureLevel(status) {
    return !!(status && (status.hasMaster || status.unlockMode === 'master'));
  }

  function securityLevelLabel(status) {
    if (!status) return '';
    return isSecureLevel(status) ? '安全模式' : '需加固';
  }

  function modeDetail(status) {
    if (!status) return '';
    if (status.locked) return '保险箱已锁定，内存中的凭据已清除。';
    if (isSecureLevel(status)) {
      if (status.vaultLocked) {
        return '安全级别为安全模式：主密码用于保护保险箱中的连接。普通连接可直接打开；打开保险箱连接时才需要输入主密码解密，解锁 12 小时后自动锁定。';
      }
      return '安全级别为安全模式：保险箱已解锁，12 小时后自动锁定。普通连接无需主密码；打开其他保险箱连接时会复用本次解锁。';
    }
    if (status.normalUnlockMode === 'safe_storage' || status.unlockMode === 'safe_storage') return '安全级别为“需加固”：未设置主密码，普通连接与保险箱均使用操作系统安全存储自动解密（' + (status.safeBackend || 'system') + '）。它只能防止凭据明文落盘，不能防御本机恶意程序；设置主密码可保护放入保险箱的连接。';
    return '安全级别为“需加固”：未设置主密码，普通连接与保险箱均使用设备绑定的 AES-256-GCM 自动解密。设备绑定只能防止凭据以明文落盘，不能替代主密码；设置主密码可保护放入保险箱的连接。';
  }

  function updateVaultPill(status) {
    App.vaultStatus = status;
    var pill = App.els['vault-pill'];
    var btn = App.els['btn-vault-pill'];
    var lockBtn = App.els['btn-lock'];
    if (!pill) return;
    var normalLocked = !!status.locked;
    var vaultLocked = !normalLocked && !!status.vaultLocked;
    var vaultUnlocked = !normalLocked && !status.vaultLocked;
    pill.classList.toggle('locked', !vaultUnlocked);
    pill.classList.toggle('unlocked', vaultUnlocked);
    pill.classList.toggle('general', false);
    pill.querySelector('.pill-text').textContent = vaultUnlocked ? '保险箱已解锁' : '保险箱已锁定';
    if (normalLocked) btn.title = '保险箱已锁定，请先解锁';
    else if (vaultLocked) btn.title = status.hasMaster ? '保险箱已锁定，打开保险箱连接时输入主密码解锁' : '保险箱已锁定，点击自动解锁';
    else btn.title = '保险箱已解锁' + (status.hasMaster ? '，12 小时后自动锁定' : '');
    lockBtn.disabled = normalLocked || vaultLocked || !status.hasMaster;
    lockBtn.title = !status.hasMaster ? '未设置主密码，保险箱使用自动解锁' : (vaultLocked ? '保险箱已锁定' : '锁定保险箱');
    var newBtn = App.els['btn-new-conn'];
    var newTop = App.els['btn-new-conn-top'];
    if (newBtn) newBtn.disabled = normalLocked;
    if (newTop) newTop.disabled = normalLocked;
    var selectBtn = App.els['btn-select-conn'];
    if (selectBtn) selectBtn.disabled = normalLocked;
    if (normalLocked) { App.selectMode = false; App.selectedConnIds = {}; }
  }

  async function onUnlocked(status, opts) {
    opts = opts || {};
    if (status) updateVaultPill(status);
    if (!opts.workspaceAlreadyClean) {
      // 正常解锁时如果工作区是空的，确保欢迎页处于激活
      if (!App.tabs.length) {
        App.tabs = [{ id: 'welcome', type: 'welcome', title: '欢迎', icon: '◆', closable: false, status: '' }];
        App.activeTabId = 'welcome';
      }
    }
    await loadConnections();
    await loadTransfers();
    renderTabs();
    updateViews();
    processNextSshLink();
  }

  function resetWorkspace() {
    App.terminalTabs.disposeAll();
    App.sftpTabs.disposeAll();
    App.tabs = [{ id: 'welcome', type: 'welcome', title: '欢迎', icon: '◆', closable: false, status: '' }];
    App.activeTabId = 'welcome';
    App.transferJobs.clear();
    App.connections = [];
    App.selectMode = false;
    App.selectedConnIds = {};
    App.conflictModalJobId = null;
    renderTabs();
    updateViews();
    renderSidebar();
    renderWelcome();
    renderTransferDrawer();
  }

  async function lockVault() {
    if (!App.vaultStatus || App.vaultStatus.locked) return;
    if (!App.vaultStatus.hasMaster) { UI.toast('未设置主密码，保险箱使用自动解锁', 'info'); return; }
    if (App.vaultStatus.vaultLocked) { UI.toast('保险箱已锁定', 'info'); return; }
    var ok = await UI.confirmDialog({
      title: '锁定保险箱',
      message: '锁定后将关闭保险箱连接对应的会话、取消相关传输，并清除内存中的保险箱密码；普通连接不受影响。',
      confirmText: '锁定'
    });
    if (!ok) return;
    var res = await call('vault:lock');
    if (!res.ok) { UI.toast(res.error.message, 'error'); return; }
    updateVaultPill(res.data);
    await loadConnections();
    renderWelcome();
    UI.toast('保险箱已锁定，普通连接不受影响', 'success');
  }

  // 保险箱主密码解锁满 12 小时后由主进程自动锁定
  function onVaultAutoLocked(status) {
    if (status) updateVaultPill(status);
    UI.toast('保险箱已自动锁定，打开保险箱连接时需重新输入主密码', 'info');
    loadConnections();
    renderWelcome();
  }

  function ensureVaultUnlocked() {
    if (!App.vaultStatus || App.vaultStatus.locked) return Promise.resolve(false);
    if (!App.vaultStatus.vaultLocked) return Promise.resolve(true);
    if (vaultUnlockPrompt) return vaultUnlockPrompt;
    if (!App.vaultStatus.hasMaster) {
      vaultUnlockPrompt = (async function () {
        var res = await call('vault:unlock-auto');
        vaultUnlockPrompt = null;
        if (!res.ok || !res.data || res.data.locked || res.data.vaultLocked) {
          UI.toast((res.error && res.error.message) || (res.data && res.data.lastAutoError) || '无法自动解锁保险箱', 'error');
          return false;
        }
        updateVaultPill(res.data);
        await loadConnections();
        return true;
      })();
      return vaultUnlockPrompt;
    }
    vaultUnlockPrompt = new Promise(function (resolve) {
      var modal = null;
      var settled = false;
      var busy = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        vaultUnlockPrompt = null;
        if (modal && !modal.closed) modal.close();
        resolve(ok);
      }
      var input = el('input', { className: 'input', id: 'vault-unlock-input', type: 'password', placeholder: '请输入主密码', autocomplete: 'off', 'data-autofocus': '' });
      var errEl = el('div', { className: 'form-error' });
      var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消' });
      var submitBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '解锁' });
      async function submit() {
        if (busy) return;
        var pwd = input.value;
        if (!pwd) { errEl.textContent = '请输入主密码'; input.focus(); return; }
        busy = true;
        submitBtn.disabled = true;
        var res = await call('vault:unlock-master', { password: pwd });
        busy = false;
        submitBtn.disabled = false;
        if (!res.ok) {
          errEl.textContent = res.error.message || '解锁失败';
          input.value = '';
          input.focus();
          return;
        }
        updateVaultPill(res.data);
        await loadConnections();
        UI.toast('保险箱已解锁，12 小时后自动锁定', 'success', 2200);
        finish(true);
      }
      submitBtn.addEventListener('click', function () { submit(); });
      cancelBtn.addEventListener('click', function () { finish(false); });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      var content = el('div', { className: 'vault-unlock-box' }, [
        el('div', { className: 'alert alert-info', text: '该连接已放入保险箱，需要输入主密码解密后才能打开。' }),
        el('label', { className: 'field' }, [el('span', { className: 'field-label', text: '主密码' }), input]),
        errEl
      ]);
      modal = UI.showModal({
        title: '解锁保险箱', content: content,
        footer: [cancelBtn, submitBtn],
        dismissible: true, className: 'modal-narrow',
        onClose: function () { if (!settled) { settled = true; vaultUnlockPrompt = null; resolve(false); } }
      });
    });
    return vaultUnlockPrompt;
  }

  async function ensureConnectionUnlocked(c) {
    if (!App.vaultStatus || App.vaultStatus.locked) { UI.toast('请先解锁保险箱', 'info'); return null; }
    if (!connectionNeedsVault(c)) return c;
    if (!App.vaultStatus.vaultLocked) {
      return (App.connections || []).find(function (x) { return x.id === c.id; }) || c;
    }
    var ok = await ensureVaultUnlocked();
    if (!ok) return null;
    return (App.connections || []).find(function (x) { return x.id === c.id; }) || c;
  }

  function showUnlockModal(status) {
    var modal = null;
    var current = status;
    var busy = false;

    async function tryAuto() {
      if (busy) return;
      busy = true;
      var res = await call('vault:unlock-auto');
      busy = false;
      if (res.ok && res.data && res.data.success && res.data.locked === false) {
        modal.close();
        await onUnlocked(res.data);
        return;
      }
      if (res.ok && res.data) current = res.data;
      render((res.ok && res.data && res.data.lastAutoError) || (res.error && res.error.message) || '自动解锁失败');
    }

    function render(errMsg) {
      modal.setTitle(current.canAutoUnlock ? '解锁保险箱' : '无法解锁保险箱');
      modal.body.innerHTML = '';
      var box = el('div', { className: 'unlock-box' });
      box.appendChild(el('div', { className: 'unlock-hero' }, [
        el('div', { className: 'unlock-icon', text: '🔒' }),
        el('div', {}, [
          el('div', { className: 'unlock-title', text: current.canAutoUnlock ? '保险箱已锁定' : (current.hasMaster ? '普通连接区无法自动解锁' : '保险箱已锁定') }),
          el('div', { className: 'unlock-desc', text: modeDetail(current) })
        ])
      ]));
      if (errMsg) box.appendChild(el('div', { className: 'alert alert-danger', text: errMsg }));
      if (current.canAutoUnlock) {
        var row = el('div', { className: 'modal-actions' });
        row.appendChild(el('button', { className: 'btn btn-primary', type: 'button', text: '自动解锁', onclick: tryAuto }));
        box.appendChild(row);
      } else {
        var warningText = current.hasMaster
          ? '普通连接区自动解锁失败。主密码仅保护保险箱区，无法恢复普通连接区数据。请先恢复系统安全存储或设备环境后重启；也可以恢复数据目录中可用的 vault.json 备份，或退出后手动移除该文件以重新开始。'
          : '无法自动解锁且未设置主密码，无法进入保险箱。请恢复数据目录中可用的 vault.json 备份，或退出后手动移除该文件以重新开始。';
        box.appendChild(el('div', { className: 'alert alert-warning', text: warningText }));
      }
      modal.body.appendChild(box);
      setTimeout(function () {
        var f = modal.body.querySelector('.btn-primary');
        if (f) { try { f.focus(); } catch (e) {} }
      }, 30);
    }

    modal = UI.showModal({ title: '解锁保险箱', content: '', dismissible: false, footer: false, className: 'modal-narrow' });
    render('');
  }

  function openSecurityModal() {
    var modal = null;
    var current = App.vaultStatus;

    async function refresh() {
      var res = await call('vault:status');
      if (res.ok) { current = res.data; updateVaultPill(current); }
    }

    function render(msg, isError) {
      modal.body.innerHTML = '';
      var wrap = el('div', { className: 'security-box' });
      var secure = isSecureLevel(current);
      var mode = el('div', { className: 'mode-card ' + (secure ? 'secure' : 'general') }, [
        el('div', { className: 'mode-badge ' + (secure ? 'secure' : 'general'), text: (secure ? '' : '⚠ ') + '安全级别：' + securityLevelLabel(current) }),
        el('div', { className: 'mode-desc', text: modeDetail(current) }),
        secure ? null : el('div', { className: 'mode-warning', text: '⚠ 建议设置主密码：自动解锁无法防御已控制当前用户会话的恶意程序（例如调用系统解密接口、读取进程内存或记录键盘输入）。' }),
        el('div', { className: 'mode-foot', text: '解锁方式：' + (secure
          ? (current.vaultLocked ? '主密码（保险箱当前已锁定，打开保险箱连接时输入主密码解密）' : '主密码（保险箱已解锁，12 小时后自动锁定）')
          : ((current.normalUnlockMode || current.unlockMode) === 'safe_storage' ? '系统安全存储自动解锁' : '设备绑定自动解锁')) })
      ]);
      wrap.appendChild(mode);
      if (msg) wrap.appendChild(el('div', { className: 'alert ' + (isError ? 'alert-danger' : 'alert-info'), text: msg }));

      if (!current.hasMaster) {
        wrap.appendChild(el('div', { className: 'section-label', text: '设置主密码' }));
        wrap.appendChild(el('p', { className: 'muted', text: '设置主密码后，只有放入保险箱的连接在打开时才需要输入主密码解密，解锁 12 小时后自动锁定；普通连接无需主密码。主密码本身不会被保存，至少 8 个字符。' }));
        var p1 = el('input', { className: 'input', type: 'password', placeholder: '新主密码（至少 8 个字符）', autocomplete: 'new-password' });
        var p2 = el('input', { className: 'input', type: 'password', placeholder: '再次输入新主密码', autocomplete: 'new-password' });
        var err1 = el('div', { className: 'form-error' });
        wrap.appendChild(el('div', { className: 'form-grid two' }, [
          el('label', { className: 'field' }, [el('span', { className: 'field-label', text: '新主密码' }), p1]),
          el('label', { className: 'field' }, [el('span', { className: 'field-label', text: '确认主密码' }), p2])
        ]));
        wrap.appendChild(err1);
        var setBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '设置主密码' });
        setBtn.addEventListener('click', async function () {
          err1.textContent = '';
          var a = p1.value, b = p2.value;
          if (a.length < 8) { err1.textContent = '主密码至少需要 8 个字符'; p1.focus(); return; }
          if (a !== b) { err1.textContent = '两次输入的主密码不一致'; p2.focus(); return; }
          setBtn.disabled = true;
          var res = await call('vault:set-master', { newPassword: a });
          setBtn.disabled = false;
          if (!res.ok) { err1.textContent = res.error.message; return; }
          current = res.data; updateVaultPill(current);
          UI.toast('主密码已设置，打开保险箱连接时需要输入主密码', 'success');
          render('主密码已设置。放入保险箱的连接在打开时才需要输入主密码解密；普通连接不受影响。', false);
        });
        wrap.appendChild(el('div', { className: 'modal-actions' }, [setBtn]));
      } else {
        wrap.appendChild(el('div', { className: 'section-label', text: '修改主密码' }));
        if (current.vaultLocked) {
          wrap.appendChild(el('p', { className: 'muted', text: '保险箱当前已锁定，修改或移除主密码时会先校验当前主密码并解锁保险箱。' }));
        }
        var c1 = el('input', { className: 'input', type: 'password', placeholder: '当前主密码', autocomplete: 'off' });
        var n1 = el('input', { className: 'input', type: 'password', placeholder: '新主密码（至少 8 个字符）', autocomplete: 'new-password' });
        var n2 = el('input', { className: 'input', type: 'password', placeholder: '再次输入新主密码', autocomplete: 'new-password' });
        var err2 = el('div', { className: 'form-error' });
        wrap.appendChild(el('label', { className: 'field' }, [el('span', { className: 'field-label', text: '当前主密码' }), c1]));
        wrap.appendChild(el('div', { className: 'form-grid two' }, [
          el('label', { className: 'field' }, [el('span', { className: 'field-label', text: '新主密码' }), n1]),
          el('label', { className: 'field' }, [el('span', { className: 'field-label', text: '确认新主密码' }), n2])
        ]));
        wrap.appendChild(err2);
        var changeBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '修改主密码' });
        var removeBtn = el('button', { className: 'btn', type: 'button', text: '移除', title: '移除主密码，恢复自动解锁' });
        changeBtn.addEventListener('click', async function () {
          err2.textContent = '';
          if (!c1.value) { err2.textContent = '请输入当前主密码'; c1.focus(); return; }
          if (n1.value.length < 8) { err2.textContent = '新主密码至少需要 8 个字符'; n1.focus(); return; }
          if (n1.value !== n2.value) { err2.textContent = '两次输入的新主密码不一致'; n2.focus(); return; }
          changeBtn.disabled = true;
          var res = await call('vault:set-master', { currentPassword: c1.value, newPassword: n1.value });
          changeBtn.disabled = false;
          if (!res.ok) { err2.textContent = res.error.message; return; }
          current = res.data; updateVaultPill(current);
          UI.toast('主密码已修改，打开保险箱连接时请使用新主密码', 'success');
          render('主密码已修改。', false);
        });
        removeBtn.addEventListener('click', async function () {
          err2.textContent = '';
          if (!c1.value) { err2.textContent = '移除主密码需要先输入当前主密码'; c1.focus(); return; }
          var ok = await UI.confirmDialog({
            title: '移除主密码', message: '移除后保险箱将恢复自动解锁。',
            detail: '移除后不再需要主密码，原保险箱中的连接与凭据会继续使用系统安全存储或设备绑定自动加密保存。',
            confirmText: '移除主密码', danger: true
          });
          if (!ok) return;
          removeBtn.disabled = true;
          var res = await call('vault:remove-master', { currentPassword: c1.value });
          removeBtn.disabled = false;
          if (!res.ok) { err2.textContent = res.error.message; return; }
          current = res.data; updateVaultPill(current);
          UI.toast('已移除主密码，保险箱恢复自动解锁', 'success');
          render('主密码已移除，保险箱恢复自动解锁，不再需要输入主密码。', false);
        });
        wrap.appendChild(el('div', { className: 'modal-actions' }, [removeBtn, changeBtn]));
      }

      modal.body.appendChild(wrap);
    }

    modal = UI.showModal({ title: '保险箱与安全设置', content: '', dismissible: true, footer: false, className: 'modal-wide' });
    render('', false);
  }

  // ==================== 批量设置连接 ====================

  async function openBatchConnectionsModal() {
    if (!App.vaultStatus || App.vaultStatus.locked) { UI.toast('请先解锁保险箱', 'info'); return; }
    var exp = await call('connections:batch-export');
    if (!exp.ok) { UI.toast('读取连接失败：' + ((exp.error && exp.error.message) || '未知错误'), 'error'); return; }
    var initialText = (exp.data && exp.data.text) || '';
    var modal = null;
    var textarea = el('textarea', {
      className: 'input batch-textarea mono', rows: '16', spellcheck: 'false', wrap: 'off',
      placeholder: '每行一个连接，列之间用 | 或 Tab 分隔；也可以直接粘贴 Excel 表格内容'
    });
    textarea.value = initialText;
    var deleteCheck = el('input', { type: 'checkbox' });
    var errBox = el('div', { className: 'form-error batch-error' });
    var saveBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '保存更改' });
    var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消' });
    var reloadBtn = el('button', { className: 'btn btn-ghost btn-sm', type: 'button', text: '重新载入当前连接', title: '放弃当前编辑，重新读取已保存的连接' });

    var content = el('div', { className: 'batch-box' }, [
      el('div', { className: 'alert alert-info' }, [
        el('p', { text: '每行一个连接，列之间用 | 或 Tab 分隔（可从 Excel 直接粘贴），# 开头为注释。列顺序：' }),
        el('div', { className: 'batch-cols mono', text: 'id | 名称 | 分组 | 主机 | 端口 | 用户名 | 认证方式 | 私钥路径 | Agent路径 | 密码 | 密码同 | 保险箱' }),
        el('p', { text: '认证方式：password / key / agent。密码列留空表示不修改（新连接则不保存），填 - 清除已保存密码，其他内容设为新密码。' }),
        el('p', { text: '保险箱：填 Y 放入保险箱（打开时需输入主密码解密），填 N 为普通连接；留空保持不变（新连接默认 N）。' }),
        el('p', { text: '密码同：只接受 用户名@主机（例如 root@10.0.0.1），多个主机即可共用同一密码；来源连接修改密码后，共用主机自动同步。id 留空表示新建连接，已有连接请保留 id。' })
      ]),
      textarea,
      el('label', { className: 'checkline batch-delete' }, [deleteCheck, ' 删除文本中被移除的已有连接（不勾选时，移除行不会删除已有连接）']),
      errBox
    ]);

    reloadBtn.addEventListener('click', function () {
      textarea.value = initialText;
      deleteCheck.checked = false;
      errBox.textContent = '';
    });
    cancelBtn.addEventListener('click', function () { modal.close(); });
    textarea.addEventListener('input', function () { if (errBox.textContent) errBox.textContent = ''; });
    saveBtn.addEventListener('click', async function () {
      errBox.textContent = '';
      if (!textarea.value.trim() && !deleteCheck.checked) {
        errBox.textContent = '连接文本为空；如确需删除全部连接，请勾选“删除文本中被移除的已有连接”后再保存。';
        textarea.focus();
        return;
      }
      saveBtn.disabled = true;
      var res = await call('connections:batch-save', { text: textarea.value, deleteMissing: deleteCheck.checked });
      if (!res.ok && res.error && res.error.code === 'VAULT_LOCKED') {
        var unlocked = await ensureVaultUnlocked();
        if (unlocked) res = await call('connections:batch-save', { text: textarea.value, deleteMissing: deleteCheck.checked });
      }
      saveBtn.disabled = false;
      if (!res.ok) {
        var err = res.error || {};
        var list = err.details && Array.isArray(err.details.errors) ? err.details.errors : null;
        errBox.textContent = list && list.length ? list.join('\n') : (err.message || '保存失败');
        return;
      }
      var d = res.data || {};
      modal.close();
      UI.toast('连接已保存：新增 ' + (d.created || 0) + ' 个，更新 ' + (d.updated || 0) + ' 个' + (d.deleted ? '，删除 ' + d.deleted + ' 个' : ''), 'success');
      await loadConnections();
    });
    modal = UI.showModal({
      title: '批量设置连接',
      content: content,
      footer: [reloadBtn, cancelBtn, saveBtn],
      dismissible: true,
      className: 'modal-wide modal-batch'
    });
  }

  // ==================== 设置 / 帮助 / 关于 ====================

  var MIT_LICENSE = [
    'MIT License',
    '',
    'Copyright (c) 2026 xunxun10',
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.'
  ].join('\n');

  async function openSystemDir(channel) {
    var r = await call(channel);
    if (!r.ok) UI.toast((r.error && r.error.message) || '无法打开目录', 'error');
  }

  function settingsKvRow(label, value, monoWrap) {
    return el('div', { className: 'kv' }, [
      el('span', { className: 'kv-k', text: label }),
      el('span', { className: 'kv-v' + (monoWrap ? ' mono wrap' : ''), text: value === undefined || value === null || value === '' ? '—' : String(value) })
    ]);
  }

  function themeOption(key, title, desc) {
    var active = App.theme === key;
    var btn = el('button', {
      className: 'theme-option' + (active ? ' active' : ''), type: 'button', role: 'radio',
      'aria-checked': active ? 'true' : 'false', dataset: { theme: key }, title: title + '主题'
    }, [
      el('span', { className: 'theme-preview' }, [
        el('span', { className: 'theme-preview-bar' }),
        el('span', { className: 'theme-preview-body' }, [
          el('span', { className: 'theme-preview-dot' }),
          el('span', { className: 'theme-preview-line' })
        ])
      ]),
      el('span', { className: 'theme-option-text' }, [
        el('span', { className: 'theme-option-title', text: title }),
        el('span', { className: 'theme-option-desc', text: desc })
      ]),
      el('span', { className: 'theme-option-check', text: '✓', 'aria-hidden': 'true' })
    ]);
    btn.addEventListener('click', function () { App.setTheme(key); });
    return btn;
  }

  function buildSshProtocolCard() {
    function statusText() {
      if (!App.sshProtocol) return '未注册：系统不会把 ssh:// 链接交给 HTerm。';
      return App.sshProtocolRegistered ? '已注册为系统 ssh:// 链接处理程序。' : '已开启但当前未检测到系统注册，可点击“重新注册”。';
    }
    var statusEl = el('div', { className: 'field-hint', text: statusText() });
    var registerBtn = el('button', { className: 'btn btn-sm btn-primary-ghost', type: 'button', text: App.sshProtocol ? '重新注册' : '注册为 ssh:// 处理程序' });
    var unregisterBtn = el('button', { className: 'btn btn-sm', type: 'button', text: '取消注册' });
    function refresh() {
      statusEl.textContent = statusText();
      registerBtn.textContent = App.sshProtocol ? '重新注册' : '注册为 ssh:// 处理程序';
      unregisterBtn.classList.toggle('hidden', !App.sshProtocol);
    }
    async function setProtocol(enabled) {
      registerBtn.disabled = true;
      unregisterBtn.disabled = true;
      var r = await call('system:set-ssh-protocol', { enabled: enabled });
      registerBtn.disabled = false;
      unregisterBtn.disabled = false;
      if (!r.ok) {
        UI.toast((r.error && r.error.message) || '设置失败', 'error');
        return;
      }
      App.sshProtocol = !!r.data.enabled;
      App.sshProtocolRegistered = !!r.data.registered;
      if (!App.sshProtocol) App.pendingSshLinks = [];
      refresh();
      UI.toast(App.sshProtocol ? '已注册为 ssh:// 处理程序' : '已取消 ssh:// 注册', 'success');
    }
    registerBtn.addEventListener('click', function () { setProtocol(true); });
    unregisterBtn.addEventListener('click', function () { setProtocol(false); });
    refresh();
    return el('div', { className: 'settings-card' }, [
      el('p', { className: 'muted small', text: '点击“注册”后，HTerm 才会成为系统处理 ssh:// 链接的程序；启动和安装时都不会自动注册。点击网页或聊天软件中的 ssh://user@host:port 链接会打开 HTerm，只预填主机、端口和用户名，需要手动确认并输入凭据。链接中的路径、查询参数和命令会被拒绝，不会自动连接或执行任何命令；链接中携带的密码会被忽略。' }),
      el('div', { className: 'settings-actions' }, [registerBtn, unregisterBtn]),
      statusEl
    ]);
  }

  function buildSettingsGeneral(goSecurity) {
    var info = App.appInfo || {};
    var st = App.vaultStatus || {};
    var locked = !!st.locked;
    var vaultLocked = !locked && !!st.vaultLocked;
    var statusText = locked ? '已锁定' : (st.hasMaster && vaultLocked ? '保险箱已锁定' : '已解锁');
    return el('div', { className: 'settings-content' }, [
      el('div', { className: 'settings-heading', text: '通用' }),
      el('p', { className: 'settings-lead', text: '切换主题皮肤，查看保险箱状态，以及应用数据和日志的保存位置。' }),

      el('div', { className: 'settings-block-title', text: '外观' }),
      el('div', { className: 'settings-card' }, [
        el('div', { className: 'theme-options', role: 'radiogroup', 'aria-label': '主题皮肤' }, [
          themeOption('dark', '深色', '默认 · 深邃蓝黑'),
          themeOption('light', '淡色', '清爽浅色，柔和护眼')
        ])
      ]),

      el('div', { className: 'settings-block-title', text: '浏览器唤起' }),
      buildSshProtocolCard(),

      el('div', { className: 'settings-block-title', text: '保险箱' }),
      el('div', { className: 'settings-card' }, [
        el('div', { className: 'settings-status-row' }, [
          el('span', { className: 'status-dot ' + (locked ? 'status-closed' : 'status-connected') }),
          el('strong', { text: statusText }),
          el('span', { className: 'mini-chip' + (locked ? '' : (isSecureLevel(st) && !vaultLocked ? ' saved' : ' warn')), text: locked ? '需要解锁' : (st.hasMaster && vaultLocked ? '安全模式 · 待解锁' : securityLevelLabel(st)) })
        ]),
        el('p', { className: 'muted small', text: modeDetail(st) }),
        el('div', { className: 'settings-actions' }, [
          el('button', { className: 'btn btn-sm', type: 'button', text: '安全设置', onclick: goSecurity })
        ])
      ]),

      el('div', { className: 'settings-block-title', text: '数据与日志' }),
      el('div', { className: 'settings-card' }, [
        el('div', { className: 'kv-list' }, [
          settingsKvRow('数据目录', info.dataDir, true),
          settingsKvRow('日志目录', info.logDir, true)
        ]),
        el('div', { className: 'settings-actions' }, [
          el('button', { className: 'btn btn-sm', type: 'button', text: '打开数据目录', onclick: function () { openSystemDir('system:open-data-dir'); } }),
          el('button', { className: 'btn btn-sm', type: 'button', text: '打开日志目录', onclick: function () { openSystemDir('system:open-log-dir'); } })
        ])
      ]),

      el('div', { className: 'settings-block-title', text: '开发者工具' }),
      el('div', { className: 'settings-card' }, [
        el('p', { className: 'muted small', text: '打开 Chromium 开发者工具（DevTools）窗口，用于排查界面渲染、脚本错误与 IPC 调用。' }),
        el('div', { className: 'settings-actions' }, [
          el('button', { className: 'btn btn-sm', type: 'button', text: '打开开发者工具', onclick: async function () {
            var r = await call('system:open-devtools');
            if (!r.ok) UI.toast((r.error && r.error.message) || '无法打开开发者工具', 'error');
          } })
        ])
      ])
    ]);
  }

  function helpStep(no, title, desc) {
    return el('div', { className: 'help-step' }, [
      el('span', { className: 'help-step-no mono', text: no }),
      el('div', {}, [
        el('div', { className: 'help-step-title', text: title }),
        el('div', { className: 'help-step-desc', text: desc })
      ])
    ]);
  }

  function helpFaq(q, a) {
    return el('details', { className: 'help-faq' }, [
      el('summary', { text: q }),
      el('p', { text: a })
    ]);
  }

  function buildSettingsHelp() {
    return el('div', { className: 'settings-content' }, [
      el('div', { className: 'settings-heading', text: '帮助' }),
      el('p', { className: 'settings-lead', text: '快速了解 HTerm 的常用功能，遇到问题时可以参考下面的说明。' }),

      el('div', { className: 'settings-block-title', text: '快速上手' }),
      el('div', { className: 'settings-card help-steps' }, [
        helpStep('1', '新建连接', '点击左上角“+ 新建”，在“连接类型”中选择 SSH、VNC 或远程桌面，填写主机、端口、用户名并按需填写密码。SSH 可选择密码、使用其他主机密码、私钥文件或 ssh-agent 认证方式；VNC 与远程桌面使用密码认证。'),
        helpStep('2', '打开连接', '点击侧栏中的连接即可打开：SSH 打开终端标签，VNC 打开独立 VNC 窗口，远程桌面在 Windows 调用系统 mstsc.exe、在 Linux 打开内置远程桌面窗口。标签栏右侧的搜索过滤框可按名称、主机、用户名、分组或连接类型快速过滤并打开连接；SSH 连接右键菜单还提供文件传输与系统终端入口。'),
        helpStep('3', '传输文件', '点击标签栏右侧的 ⇅ 文件传输图标（或右键标签选择“文件传输”），面板会展开在终端下方并同步当前目录；勾选文件或文件夹（可全选）后点击“下载所选”批量下载，或右键文件/目录选择“下载”；右键任一位置的“上传…”会打开本地选择器，可同时勾选多个文件和文件夹后上传。'),
        helpStep('4', '管理传输', '底部“传输队列”一行会直接显示当前进度与最新信息，点击该行可弹出详情弹框，查看全部任务、取消或重试并处理同名文件冲突。'),
        helpStep('5', '极简模式', '点击顶部最右侧的极简模式图标按钮后隐藏顶部栏与左侧连接列表，只保留标签栏及以下区域；可用标签栏右侧的搜索过滤框、⇅ 文件传输图标、“⋯”菜单（设置、安全设置、锁定、日志）以及标签栏最右侧的极简模式图标按钮（退出极简）继续操作。极简状态重启后仍会保留。')
      ]),

      el('div', { className: 'settings-block-title', text: '常见问题' }),
      el('div', { className: 'help-faq-list' }, [
        helpFaq('首次连接时为什么要确认主机指纹？', 'HTerm 使用 ~/.ssh/known_hosts 校验主机身份。首次连接会显示 SHA-256 指纹，核对无误后点击“信任并继续”；如果之后指纹发生变化，会中止连接并给出警告，防止中间人攻击。'),
        helpFaq('密码和私钥口令保存在哪里？', '输入的密码和私钥口令默认自动加密写入主进程管理的保险箱，界面中不会回显明文；留空则不保存，每次连接时再询问。普通连接使用系统安全存储或设备绑定自动解锁；勾选“放入保险箱”的连接由主密码保护，启动时不要求输入主密码，打开这些连接时才按需输入主密码解锁，解锁 12 小时后自动锁定。'),
        helpFaq('跳板机与 X11 转发怎么用？', '编辑 SSH 连接时可在“跳板机”中选择另一个已保存的 SSH 连接作为跳板，跳板机自身也可继续选择形成多级链式跳板；终端、SFTP 与传输任务会共用该链路，首次连接需逐跳确认主机密钥并按需输入密码。勾选“启用 X11 转发”后，Windows 版默认在“本地 X 显示”留空时，为每个 SSH 会话按需启动内置的独立隔离 X 服务器（随机认证 cookie、仅会话内可用、禁用剪贴板共享），会话结束自动关闭；Linux 版留空则使用系统 DISPLAY，常见 Linux 桌面（X11 或带 Xwayland 的 Wayland）通常已自带 X 服务器，无需额外安装；无图形界面的服务器或未启用 Xwayland 的环境需自行准备。填写 :0 等地址会改用本机已有 X 服务器，隔离较弱。X11 协议本身隔离能力有限，仅建议对可信服务器启用。'),
        helpFaq('传输时遇到同名文件怎么办？', '传输队列会弹出冲突处理窗口，可以逐项选择跳过、自动重命名或覆盖，也可以勾选“对本任务后续所有冲突使用相同处理方式”。'),
        helpFaq('标签栏右侧的搜索框和 ⇅ 图标有什么用？', '直接在搜索框输入名称、主机、用户名、分组或端口，下方实时列出匹配的连接（点击后列出全部，不弹出额外输入框），输入数字时优先显示主机末段数字完全匹配的连接，点击或按 Enter 即可打开连接（已有终端标签时直接切换）；⇅ 图标为当前 SSH 标签在终端下方打开并同步当前目录的文件传输面板。原标签下方的信息条已省略，右键标签可以清屏、重连或关闭标签。'),
        helpFaq('如何切换主题皮肤？', '打开“设置 → 通用”，在“外观”中选择“深色”或“淡色”即可立即切换；选择会保存到数据目录的 ui-state.json，重启后自动恢复，终端配色也会同步切换。'),
        helpFaq('终端里的命令和目录为什么有颜色？', '终端内置了本地语法高亮，会为提示符、命令名、ls/ll 目录列表（目录、可执行文件、链接、数字与日期）、路径和常见关键字着色；远端自身输出的 ANSI 颜色会原样保留，vim、less、htop 等全屏程序不受影响。'),
        helpFaq('如何从浏览器用 ssh:// 链接打开 HTerm？', '打开“设置 → 通用”，在“浏览器唤起”中点击“注册为 ssh:// 处理程序”，系统才会把 ssh:// 链接交给 HTerm（启动和安装时不会自动注册；点击“取消注册”可恢复）。链接格式仅支持 ssh://user@host:port（可省略用户名或端口），打开后只会预填新建连接对话框，或在匹配到已保存连接时请你确认后打开终端，不会自动连接。链接中的路径、查询参数和命令会被拒绝，避免执行任意命令；链接中携带的密码会被忽略并提示手动输入。'),
        helpFaq('如何排查连接或传输错误？', '点击顶部的“日志”，或在“通用”页打开日志目录，查看 hterm.log 中记录的应用启动、连接和传输信息。')
      ]),

      el('div', { className: 'settings-actions' }, [
        el('button', { className: 'btn btn-sm', type: 'button', text: '打开日志目录', onclick: function () { openSystemDir('system:open-log-dir'); } })
      ])
    ]);
  }

  function buildSettingsAbout() {
    var info = App.appInfo || {};
    var version = info.version || '0.1.0';
    var envBits = [];
    if (info.electron) envBits.push('Electron ' + info.electron);
    if (info.chrome) envBits.push('Chromium ' + info.chrome);
    if (info.node) envBits.push('Node.js ' + info.node);
    var platform = info.platform || (api && api.platform) || '';
    var platformText = platform ? (platform + (info.arch ? ' · ' + info.arch : '')) : '';

    var repoUrl = 'https://github.com/xunxun10/hterm';
    var repoLink = el('a', { className: 'about-link', href: repoUrl, text: repoUrl, title: '在浏览器中打开 GitHub 仓库' });
    repoLink.addEventListener('click', async function (ev) {
      ev.preventDefault();
      var r = await call('system:open-url', { url: repoUrl });
      if (!r.ok) UI.toast((r.error && r.error.message) || '无法打开 GitHub 地址', 'error');
    });
    var licensePre = el('pre', { className: 'license-text hidden', text: MIT_LICENSE });
    var licenseBtn = el('button', { className: 'btn btn-sm', type: 'button', text: '查看许可证' });
    licenseBtn.addEventListener('click', function () {
      var hidden = licensePre.classList.toggle('hidden');
      licenseBtn.textContent = hidden ? '查看许可证' : '收起许可证';
    });
    var copyBtn = el('button', { className: 'btn btn-sm btn-primary-ghost', type: 'button', text: '复制版本信息' });
    copyBtn.addEventListener('click', async function () {
      var lines = ['HTerm v' + version, '作者：xunxun10', 'GitHub：https://github.com/xunxun10/hterm', '许可：MIT License'];
      if (envBits.length) lines.push('运行环境：' + envBits.join(' / '));
      if (platformText) lines.push('平台：' + platformText);
      var r = await call('clipboard:write', { text: lines.join('\n') });
      if (r.ok) UI.toast('版本信息已复制到剪贴板', 'success');
      else UI.toast((r.error && r.error.message) || '复制失败', 'error');
    });

    return el('div', { className: 'settings-content' }, [
      el('div', { className: 'about-hero' }, [
        el('img', { className: 'about-logo', src: 'res/img/icon-128.png', alt: 'HTerm' }),
        el('div', { className: 'about-hero-text' }, [
          el('div', { className: 'about-name' }, [
            'HTerm',
            el('span', { className: 'about-ver mono', text: 'v' + version })
          ]),
          el('div', { className: 'about-tagline', text: '简洁的 SSH 终端与文件传输工具' })
        ])
      ]),
      el('p', { className: 'about-desc', text: 'HTerm 将多标签 SSH 终端、远端 SFTP 文件传输、VNC 与远程桌面整合在同一个应用中。连接配置与密码由主进程加密保存，支持系统安全存储、设备绑定自动解锁和主密码。' }),
      el('div', { className: 'settings-card' }, [
        el('div', { className: 'kv-list' }, [
          settingsKvRow('版本', 'v' + version, false),
          settingsKvRow('作者', 'xunxun10', false),
          el('div', { className: 'kv' }, [
            el('span', { className: 'kv-k', text: 'GitHub' }),
            el('span', { className: 'kv-v' }, [repoLink])
          ]),
          settingsKvRow('许可', 'MIT License', false),
          settingsKvRow('运行环境', envBits.join(' · '), false),
          settingsKvRow('平台', platformText, false)
        ])
      ]),
      el('div', { className: 'settings-actions' }, [copyBtn, licenseBtn]),
      licensePre
    ]);
  }

  function openSettingsModal(initialTab) {
    var activeTab = initialTab || 'general';
    var nav = el('div', { className: 'settings-nav', role: 'tablist' });
    var panel = el('div', { className: 'settings-panel', role: 'tabpanel' });
    var tabs = [
      { key: 'general', label: '通用', icon: '\u2699\uFE0E' },
      { key: 'help', label: '帮助', icon: '?' },
      { key: 'about', label: '关于', icon: 'i' }
    ];
    var tabBtns = {};
    tabs.forEach(function (t) {
      var b = el('button', { className: 'settings-tab', type: 'button', role: 'tab', dataset: { tab: t.key } }, [
        el('span', { className: 'settings-tab-icon', text: t.icon }),
        el('span', { text: t.label })
      ]);
      b.addEventListener('click', function () { setTab(t.key); });
      tabBtns[t.key] = b;
      nav.appendChild(b);
    });

    var modal = null;
    function goSecurity() {
      modal.close();
      openSecurityModal();
    }
    function setTab(key) {
      activeTab = key;
      tabs.forEach(function (t) {
        var on = t.key === key;
        tabBtns[t.key].classList.toggle('active', on);
        tabBtns[t.key].setAttribute('aria-selected', on ? 'true' : 'false');
      });
      panel.innerHTML = '';
      if (key === 'help') panel.appendChild(buildSettingsHelp());
      else if (key === 'about') panel.appendChild(buildSettingsAbout());
      else panel.appendChild(buildSettingsGeneral(goSecurity));
      if (modal && modal.body) modal.body.scrollTop = 0;
    }

    var doneBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '完成' });
    doneBtn.addEventListener('click', function () { modal.close(); });
    modal = UI.showModal({
      title: '设置',
      content: el('div', { className: 'settings-layout' }, [nav, panel]),
      footer: [doneBtn],
      dismissible: true,
      className: 'modal-wide modal-settings'
    });
    setTab(activeTab);
  }

  // ==================== 连接管理 ====================

  async function loadConnections() {
    var res = await call('connections:list');
    if (res.ok) App.connections = res.data || [];
    else if (res.error && res.error.code !== 'VAULT_LOCKED') UI.toast('读取连接列表失败：' + res.error.message, 'error');
    renderSidebar();
    renderWelcome();
  }

  function connProtocol(c) {
    var p = c && c.protocol;
    return p === 'vnc' || p === 'rdp' ? p : 'ssh';
  }

  function protocolLabel(c) {
    var p = connProtocol(c);
    if (p === 'vnc') return 'VNC';
    if (p === 'rdp') return 'RDP';
    return 'SSH';
  }

  function connTarget(c) {
    if (!c) return '';
    var user = c.username ? (c.domain ? c.domain + '\\' + c.username : c.username) + '@' : '';
    return user + (c.host || '') + ':' + (c.port || 22);
  }

  function connDisplayName(c) {
    return (c && (c.name || c.host)) || '';
  }

  function supportsRdp() {
    var p = App.appInfo && App.appInfo.platform;
    return p === 'linux' || p === 'win32';
  }

  function isWindowsPlatform() {
    return !!(App.appInfo && App.appInfo.platform === 'win32');
  }

  function authLabel(c) {
    if (connProtocol(c) !== 'ssh') return c && c.passwordFrom ? '共用密码' : '密码';
    var authType = c && c.authType;
    if (authType === 'key') return '密钥';
    if (authType === 'agent') return 'Agent';
    return c && c.passwordFrom ? '共用密码' : '密码';
  }

  function visibleConnections() {
    var q = App._searchText;
    return App.connections.filter(function (c) {
      if (!q) return true;
      var hay = [c.name, c.host, c.username, c.group || '', c.domain || '', protocolLabel(c), connTarget(c)].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function updateSelectBar() {
    var bar = App.els['conn-select-bar'];
    var toggleBtn = App.els['btn-select-conn'];
    var locked = !App.vaultStatus || App.vaultStatus.locked;
    if (toggleBtn) {
      toggleBtn.textContent = App.selectMode ? '完成' : '多选';
      toggleBtn.classList.toggle('active', !!App.selectMode);
      toggleBtn.disabled = locked || !App.connections.length;
      toggleBtn.title = App.selectMode ? '退出多选' : '多选并批量删除连接';
    }
    if (!bar) return;
    bar.classList.toggle('hidden', !App.selectMode || locked);
    var count = Object.keys(App.selectedConnIds || {}).length;
    var countEl = App.els['conn-select-count'];
    if (countEl) countEl.textContent = '已选 ' + count + ' 个';
    var visible = visibleConnections();
    var allBtn = App.els['btn-select-all'];
    if (allBtn) {
      var allSelected = visible.length > 0 && visible.every(function (c) { return !!App.selectedConnIds[c.id]; });
      allBtn.textContent = allSelected ? '取消全选' : '全选';
      allBtn.disabled = !visible.length;
    }
    var delBtn = App.els['btn-delete-selected'];
    if (delBtn) delBtn.disabled = count === 0;
    var list = App.els['conn-list'];
    if (list) list.classList.toggle('select-mode', !!App.selectMode);
  }

  function toggleConnSelected(id) {
    if (App.selectedConnIds[id]) delete App.selectedConnIds[id];
    else App.selectedConnIds[id] = true;
    renderSidebar();
  }

  function toggleSelectAllVisible() {
    var visible = visibleConnections();
    if (!visible.length) return;
    var allSelected = visible.every(function (c) { return !!App.selectedConnIds[c.id]; });
    if (allSelected) {
      App.selectedConnIds = {};
    } else {
      visible.forEach(function (c) { App.selectedConnIds[c.id] = true; });
    }
    renderSidebar();
  }

  async function deleteSelectedConnections() {
    var ids = Object.keys(App.selectedConnIds || {}).filter(function (id) {
      return App.connections.some(function (c) { return c.id === id; });
    });
    if (!ids.length) return;
    if (App.vaultStatus && App.vaultStatus.vaultLocked && ids.some(function (id) {
      var c = App.connections.find(function (x) { return x.id === id; });
      return connectionNeedsVault(c);
    })) {
      var unlocked = await ensureVaultUnlocked();
      if (!unlocked) return;
      ids = ids.filter(function (id) {
        return App.connections.some(function (c) { return c.id === id; });
      });
      if (!ids.length) return;
    }
    var names = ids.map(function (id) {
      var c = App.connections.find(function (x) { return x.id === id; });
      return c ? (c.name || c.host) : '';
    }).filter(function (n) { return !!n; });
    var preview = names.slice(0, 8).join('、') + (names.length > 8 ? ' 等 ' + names.length + ' 个' : '');
    var ok = await UI.confirmDialog({
      title: '批量删除连接',
      message: '确定删除选中的 ' + ids.length + ' 个连接？',
      detail: preview + '\n已保存的密码或私钥口令也会一并从保险箱中删除，指向这些连接的密码共用会自动解除；已打开的会话不受影响。',
      confirmText: '删除 ' + ids.length + ' 个连接',
      danger: true
    });
    if (!ok) return;
    var res = await call('connections:delete-many', { ids: ids });
    if (!res.ok) { UI.toast((res.error && res.error.message) || '批量删除失败', 'error'); return; }
    var deleted = (res.data && res.data.deleted) || ids.length;
    ids.forEach(function (id) { delete App.selectedConnIds[id]; });
    UI.toast('已删除 ' + deleted + ' 个连接', 'success');
    await loadConnections();
  }

  var connMenu = null;

  function closeConnMenu() {
    if (!connMenu) return;
    var m = connMenu;
    connMenu = null;
    document.removeEventListener('mousedown', m.onDocDown, true);
    document.removeEventListener('keydown', m.onDocKey, true);
    window.removeEventListener('blur', closeConnMenu);
    window.removeEventListener('resize', closeConnMenu);
    if (m.list && m.onScroll) m.list.removeEventListener('scroll', m.onScroll, true);
    if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
  }

  function openConnMenu(c, pos) {
    closeConnMenu();
    var item = pos && pos.item || null;
    var menuEl = el('div', { className: 'conn-menu', role: 'menu' });
    menuEl.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
    function addItem(icon, label, action) {
      var btn = el('button', { className: 'conn-menu-item', type: 'button', role: 'menuitem' }, [
        el('span', { className: 'conn-menu-icon', text: icon }),
        el('span', { text: label })
      ]);
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closeConnMenu();
        action();
      });
      menuEl.appendChild(btn);
    }
    var proto = connProtocol(c);
    addItem('✎', '编辑连接', function () { openConnectionDialog(c); });
    if (proto === 'ssh') {
      addItem('⇅', '文件传输', function () { App.openSftpTab(c, ''); });
      addItem('↗', '用系统终端打开', function () { openExternalTerminal(c); });
    } else if (proto === 'vnc') {
      addItem('V', '打开 VNC', function () { App.openVncConnection(c); });
    } else if (proto === 'rdp') {
      if (supportsRdp()) addItem('R', isWindowsPlatform() ? '用系统远程桌面打开' : '打开远程桌面', function () { App.openRdpConnection(c); });
      else addItem('R', '当前系统不支持远程桌面', function () {
        UI.toast('当前系统暂不支持内置远程桌面（Linux 内置，Windows 调用系统 mstsc）', 'info', 3600);
      });
    }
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
    var state = {
      connId: c.id,
      item: item,
      el: menuEl,
      list: App.els['conn-list'],
      onScroll: function () { closeConnMenu(); },
      onDocDown: function (ev) {
        if (menuEl.contains(ev.target)) return;
        closeConnMenu();
      },
      onDocKey: function (ev) {
        if (ev.key === 'Escape') {
          ev.stopPropagation();
          closeConnMenu();
          if (state.restoreFocus) state.restoreFocus();
        }
      }
    };
    state.restoreFocus = function () { if (item && document.contains(item)) item.focus(); };
    connMenu = state;
    setTimeout(function () {
      if (connMenu !== state) return;
      document.addEventListener('mousedown', state.onDocDown, true);
      document.addEventListener('keydown', state.onDocKey, true);
      window.addEventListener('blur', closeConnMenu);
      window.addEventListener('resize', closeConnMenu);
      if (state.list) state.list.addEventListener('scroll', state.onScroll, true);
    }, 0);
    var first = menuEl.querySelector('.conn-menu-item');
    if (first) first.focus();
  }

  function renderSidebar() {
    if (groupRenameState) {
      var activeRename = groupRenameState;
      if (typeof activeRename.cleanup === 'function') activeRename.cleanup();
      groupRenameState = null;
    }
    closeConnMenu();
    var list = App.els['conn-list'];
    if (!list) return;
    // 移除已经不存在于列表中的选择项
    var valid = {};
    (App.connections || []).forEach(function (c) { valid[c.id] = true; });
    Object.keys(App.selectedConnIds || {}).forEach(function (id) { if (!valid[id]) delete App.selectedConnIds[id]; });
    if (App.selectMode && (!App.vaultStatus || App.vaultStatus.locked || !App.connections.length)) {
      App.selectMode = false;
      App.selectedConnIds = {};
    }
    updateSelectBar();
    list.innerHTML = '';
    if (!App.vaultStatus || App.vaultStatus.locked) {
      list.appendChild(el('div', { className: 'sidebar-empty' }, [
        el('div', { className: 'sidebar-empty-title', text: '保险箱已锁定' }),
        el('div', { className: 'sidebar-empty-text', text: '解锁后才能查看和发起连接。' })
      ]));
      return;
    }
    if (!App.connections.length) {
      list.appendChild(el('div', { className: 'sidebar-empty' }, [
        el('div', { className: 'sidebar-empty-title', text: '还没有连接' }),
        el('div', { className: 'sidebar-empty-text', text: '新建一个 SSH / VNC / 远程桌面连接。' }),
        el('button', { className: 'btn btn-primary btn-sm', type: 'button', text: '新建连接', onclick: function () { openConnectionDialog(null); } })
      ]));
      return;
    }
    var filtered = visibleConnections();
    if (!filtered.length) {
      list.appendChild(el('div', { className: 'sidebar-empty' }, [el('div', { className: 'sidebar-empty-text', text: '没有匹配的连接' })]));
      return;
    }
    var groups = {};
    filtered.forEach(function (c) {
      var g = c.group && c.group !== '未分组' ? c.group : '';
      if (!groups[g]) groups[g] = [];
      groups[g].push(c);
    });
    var names = Object.keys(groups).sort(function (a, b) {
      if (!a) return 1;
      if (!b) return -1;
      return a.localeCompare(b, 'zh-CN');
    });
    names.forEach(function (g) {
      var labelText = g || '未分组';
      var label = el('div', {
        className: 'group-label',
        title: g ? '双击重命名分组' : '双击将未分组连接归入新分组'
      }, [
        el('span', { className: 'group-name', text: labelText, title: labelText }),
        el('span', { className: 'group-count', text: String(groups[g].length) })
      ]);
      label.addEventListener('dblclick', function (e) {
        e.preventDefault();
        e.stopPropagation();
        beginGroupRename(g, label, groups[g].length);
      });
      list.appendChild(label);
      groups[g].sort(function (a, b) { return (a.name || '').localeCompare(b.name || '', 'zh-CN'); });
      groups[g].forEach(function (c) {
        list.appendChild(buildConnItem(c));
      });
    });
  }

  var groupRenameState = null;

  function beginGroupRename(group, label, count) {
    if (groupRenameState) return;
    var input = el('input', {
      className: 'input group-rename-input', type: 'text', maxlength: '100',
      placeholder: group ? '' : '输入分组名称', 'aria-label': '分组名称'
    });
    input.value = group;
    label.classList.add('editing');
    label.innerHTML = '';
    label.appendChild(input);
    label.appendChild(el('span', { className: 'group-count', text: String(count) }));
    input.focus();
    if (group) input.select();
    var state = { input: input, finished: false };
    groupRenameState = state;
    function cleanup() {
      if (state.finished) return;
      state.finished = true;
      if (groupRenameState === state) groupRenameState = null;
      input.removeEventListener('keydown', onKey);
      input.removeEventListener('blur', onBlur);
      input.removeEventListener('click', stop);
      input.removeEventListener('dblclick', stop);
      input.removeEventListener('mousedown', stop);
    }
    state.cleanup = cleanup;
    function stop(e) { e.stopPropagation(); }
    function cancel() {
      if (state.finished) return;
      cleanup();
      renderSidebar();
    }
    async function commit() {
      if (state.finished) return;
      var next = String(input.value || '').trim();
      cleanup();
      if (!next || next === group) { renderSidebar(); return; }
      input.disabled = true;
      await applyGroupRename(group, next);
    }
    function onKey(e) {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    }
    function onBlur() { commit(); }
    input.addEventListener('keydown', onKey);
    input.addEventListener('blur', onBlur);
    input.addEventListener('click', stop);
    input.addEventListener('dblclick', stop);
    input.addEventListener('mousedown', stop);
  }

  async function applyGroupRename(fromGroup, toGroup) {
    function groupKey(c) {
      var g = c.group || '';
      return g === '未分组' ? '' : g;
    }
    var targets = (App.connections || []).filter(function (c) { return groupKey(c) === fromGroup; });
    if (!targets.length) { renderSidebar(); return; }
    if (targets.some(function (c) { return c.inVault; }) && App.vaultStatus && App.vaultStatus.vaultLocked) {
      var unlocked = await ensureVaultUnlocked();
      if (!unlocked) { renderSidebar(); return; }
    }
    var exists = (App.connections || []).some(function (c) { return groupKey(c) === toGroup; });
    if (exists) {
      var merge = await UI.confirmDialog({
        title: '合并分组',
        message: '分组“' + toGroup + '”已存在，是否将“' + (fromGroup || '未分组') + '”中的 ' + targets.length + ' 个连接合并过去？',
        confirmText: '合并'
      });
      if (!merge) { renderSidebar(); return; }
    }
    var res = await call('connections:rename-group', { from: fromGroup, to: toGroup });
    if (!res.ok && res.error && res.error.code === 'VAULT_LOCKED') {
      if (await ensureVaultUnlocked()) res = await call('connections:rename-group', { from: fromGroup, to: toGroup });
    }
    if (!res.ok) {
      UI.toast('修改分组失败：' + ((res.error && res.error.message) || '未知错误'), 'error');
      renderSidebar();
      return;
    }
    await loadConnections();
    var data = res.data || {};
    UI.toast('分组已重命名为“' + toGroup + '”' + (data.merged ? '，已合并到现有分组' : ''), 'success');
  }

  function buildConnItem(c) {
    var selected = !!App.selectedConnIds[c.id];
    var check = el('input', { className: 'conn-check', type: 'checkbox', title: '选择该连接' });
    check.checked = selected;
    check.addEventListener('click', function (e) { e.stopPropagation(); });
    check.addEventListener('change', function () {
      if (check.checked) App.selectedConnIds[c.id] = true;
      else delete App.selectedConnIds[c.id];
      renderSidebar();
    });
    var proto = connProtocol(c);
    var item = el('div', {
      className: 'conn-item' + (selected ? ' selected' : ''),
      tabindex: '0', dataset: { id: c.id }, 'aria-haspopup': 'menu',
      title: App.selectMode ? '点击选择：' + (c.name || c.host) : '打开连接：' + (c.name || c.host) + '（右键更多操作）'
    }, [
      check,
      el('div', { className: 'conn-main' }, [
        el('div', { className: 'conn-name' }, [
          el('span', { className: 'proto-chip proto-' + proto, text: protocolLabel(c) }),
          el('span', { className: 'conn-name-text', text: c.name || c.host }),
          connectionNeedsVault(c) ? lockIcon('conn-lock', c.inVault ? '已放入保险箱，打开时需解锁保险箱' : '共用保险箱中的密码，打开时需解锁保险箱') : null
        ]),
        el('div', { className: 'conn-sub mono', text: connTarget(c) })
      ])
    ]);
    item.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('.conn-check')) return;
      if (App.selectMode) { toggleConnSelected(c.id); return; }
      openConnection(c);
    });
    item.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (App.selectMode) return;
      openConnMenu(c, { x: e.clientX, y: e.clientY, item: item });
    });
    item.addEventListener('keydown', function (e) {
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        if (App.selectMode) return;
        var r = item.getBoundingClientRect();
        openConnMenu(c, { x: r.left + 18, y: r.bottom + 2, item: item });
        return;
      }
      if (e.key === 'Enter' || (App.selectMode && e.key === ' ')) {
        e.preventDefault();
        if (App.selectMode) toggleConnSelected(c.id);
        else openConnection(c);
      }
    });
    return item;
  }

  async function openExternalTerminal(c) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    c = ready;
    var res = await call('system:open-terminal', { connectionId: c.id });
    if (!res.ok) { UI.toast(res.error.message, 'error'); return; }
    var hint = c.authType === 'password' ? '，密码请在新终端中手动输入' : '';
    UI.toast('已使用 ' + res.data.terminal + ' 打开系统终端' + hint, 'success');
  }

  async function openConnectionDialog(existing, onSaved, prefill, onClosed) {
    if (!App.vaultStatus || App.vaultStatus.locked) { UI.toast('请先解锁保险箱', 'info'); return; }
    if (existing && connectionNeedsVault(existing) && App.vaultStatus.vaultLocked) {
      var unlocked = await ensureVaultUnlocked();
      if (!unlocked) return;
      existing = (App.connections || []).find(function (x) { return x.id === existing.id; }) || existing;
    }
    var isEdit = !!existing;
    var src = existing || { name: '', group: '', protocol: 'ssh', domain: '', host: '', port: 22, username: '', authType: 'password', privateKeyPath: '', agent: '', rememberPassword: true, rememberPassphrase: true, inVault: true, jumpConnectionId: '', x11Forward: false, x11Display: '' };
    if (!existing && prefill && typeof prefill === 'object') {
      src.host = prefill.host || '';
      src.port = prefill.port || 22;
      src.username = prefill.username || '';
    }
    function defaultPortFor(p) {
      if (p === 'vnc') return 5900;
      if (p === 'rdp') return 3389;
      return 22;
    }
    var fromSshLink = !isEdit && !!prefill;
    var sshLinkNotice = fromSshLink ? '来自 ssh:// 链接：仅预填主机、端口和用户名，不会自动连接或执行链接中的任何路径与命令。' : '';
    var closedBySave = false;
    var form = el('form', { className: 'form-box', id: 'conn-form', autocomplete: 'off' });
    var saveBtn = null;
    function field(label, input, hint) {
      // 字段说明不直接占用界面空间，改为悬停在标题上时显示
      var labelEl = el('span', { className: 'field-label', text: label, title: hint || undefined });
      return el('label', { className: 'field' }, [labelEl, input]);
    }
    var errBox = el('div', { className: 'form-error conn-form-error' });
    var groupInput = el('input', { className: 'input', type: 'text', value: src.group || '', placeholder: '例如 生产 / 测试（可选）' });
    var nameInput = el('input', { className: 'input', type: 'text', value: src.name || '', placeholder: '例如 生产服务器（可选）' });
    var initialProtocol = connProtocol(src);
    var protocolOptions = [
      el('option', { value: 'ssh', text: 'SSH（终端与文件传输）' }),
      el('option', { value: 'vnc', text: 'VNC（远程画面）' })
    ];
    if (supportsRdp() || initialProtocol === 'rdp') protocolOptions.push(el('option', { value: 'rdp', text: 'Windows 远程桌面（RDP）' }));
    var protocolSelect = el('select', { className: 'input' }, protocolOptions);
    protocolSelect.value = initialProtocol;
    var protocolField = field('连接类型', protocolSelect);
    var protocolLabelEl = protocolField.querySelector('.field-label');
    form.appendChild(el('div', { className: 'form-grid two protocol-row' }, [protocolField]));

    var inVaultCheck = el('input', { type: 'checkbox' });
    inVaultCheck.checked = isEdit ? !!src.inVault : true;
    var inVaultLabel = el('label', { className: 'checkline' }, [
      inVaultCheck,
      el('span', { text: '放入保险箱' })
    ]);

    var hostInput = el('input', { className: 'input mono', type: 'text', value: src.host || '', placeholder: 'IP/域名/范围，如 192.168.1.1-30', required: 'required', 'data-autofocus': '' });
    var portInput = el('input', { className: 'input mono', type: 'number', min: '1', max: '65535', value: String(src.port || defaultPortFor(initialProtocol)) });
    var userInput = el('input', { className: 'input mono', type: 'text', value: src.username || '', placeholder: '例如 root', required: 'required' });
    var userField = field('用户名 *', userInput);
    var userLabelEl = userField.querySelector('.field-label');

    // 第一行主机地址/用户名/端口，第二行认证方式/密码，第三行分组/名称；保持列宽对齐
    var hostField = field('主机地址 *', hostInput);
    var hostLabelEl = hostField.querySelector('.field-label');
    form.appendChild(el('div', { className: 'form-grid host-grid' }, [
      hostField,
      userField,
      field('端口', portInput)
    ]));
    // 下方仅在范围写法错误时显示提示，其余说明放在字段标题的 title 中
    var hostHint = el('div', { className: 'field-hint host-range-hint hidden' });
    form.appendChild(hostHint);

    // 跳板机（仅 SSH）：选择一个已保存的 SSH 连接作为跳板，跳板机自身可继续配置形成多级链
    var selfConnId = isEdit ? String(src.id || '') : '';
    function jumpLeadsToSelf(candidate) {
      var cur = candidate;
      var seen = {};
      while (cur) {
        var cid = String(cur.id || '');
        if (!cid || seen[cid]) break;
        seen[cid] = true;
        if (selfConnId && cid === selfConnId) return true;
        var nextId = String(cur.jumpConnectionId || '');
        if (!nextId) break;
        cur = (App.connections || []).find(function (x) { return x.id === nextId; }) || null;
      }
      return false;
    }
    var jumpCandidates = (App.connections || []).filter(function (x) {
      return connProtocol(x) === 'ssh' && !jumpLeadsToSelf(x);
    });
    var jumpOptions = [el('option', { value: '', text: '不使用跳板机' })].concat(jumpCandidates.map(function (x) {
      var label = (x.name || x.host || '') + '（' + (x.username || '') + '@' + (x.host || '') + ':' + (x.port || 22) + '）';
      return el('option', { value: x.id, text: label });
    }));
    var jumpSelect = el('select', { className: 'input' }, jumpOptions);
    jumpSelect.value = src.jumpConnectionId && jumpCandidates.some(function (x) { return x.id === src.jumpConnectionId; }) ? src.jumpConnectionId : '';
    var jumpField = field('跳板机（可选）', jumpSelect, '先连接到选中的已保存 SSH 连接，再通过 direct-tcpip 转发到当前目标；跳板机自身也可继续配置跳板机，形成多级跳板。需要先信任跳板机的主机密钥。');
    var jumpRow = el('div', { className: 'form-grid jump-row' }, [jumpField]);
    form.appendChild(jumpRow);

    // 认证方式与密码区
    function shareRefOf(x) {
      var ref = String((x && x.username) || '') + '@' + String((x && x.host) || '');
      return /^[^@\s]+@[^@\s]+$/.test(ref) ? ref : '';
    }
    var otherShareRefCounts = {};
    (App.connections || []).forEach(function (x) {
      if (isEdit && x.id === src.id) return;
      var ref = shareRefOf(x);
      if (ref) otherShareRefCounts[ref] = (otherShareRefCounts[ref] || 0) + 1;
    });
    var srcShareRef = shareRefOf(src);
    var passwordCandidates = (App.connections || []).filter(function (x) {
      if (x.id === src.id) return false;
      if (connProtocol(x) !== 'ssh') return false;
      if ((x.authType || 'password') !== 'password') return false;
      var ref = shareRefOf(x);
      var comparable = !!ref && ref !== srcShareRef && otherShareRefCounts[ref] === 1;
      if (!comparable && !(isEdit && x.id === src.passwordFrom)) return false;
      return !!x.hasPassword || (isEdit && x.id === src.passwordFrom);
    });
    var linkedSource = isEdit && src.passwordFrom ? (App.connections || []).find(function (x) { return x.id === src.passwordFrom; }) : null;
    var linkedName = linkedSource ? (linkedSource.name || linkedSource.host) : '';
    var authSelect = el('select', { className: 'input' }, [
      el('option', { value: 'password', text: '密码' }),
      el('option', { value: 'share', text: '使用其他主机密码', disabled: !passwordCandidates.length }),
      el('option', { value: 'key', text: '私钥文件' }),
      el('option', { value: 'agent', text: 'ssh-agent' })
    ]);
    authSelect.value = isEdit && src.authType === 'password' && linkedSource ? 'share' : (src.authType || 'password');

    var pwdInput = el('input', { className: 'input', type: 'password', placeholder: isEdit && src.hasPassword ? '已保存密码，留空则保持不变' : '输入密码（留空则不保存）', autocomplete: 'new-password' });
    var pwdField = field('密码', pwdInput);
    var pwdLabelEl = pwdField.querySelector('.field-label');
    var shareSelect = el('select', { className: 'input' }, passwordCandidates.map(function (x) {
      var baseLabel = x.name || x.host;
      var target = x.username + '@' + x.host;
      return el('option', {
        value: x.id,
        text: baseLabel === target ? target + ':' + x.port : baseLabel + '（' + target + ':' + x.port + '）'
      });
    }));
    if (src.passwordFrom && passwordCandidates.some(function (x) { return x.id === src.passwordFrom; })) shareSelect.value = src.passwordFrom;
    var shareField = field('来源主机', shareSelect);
    var shareLabelEl = shareField.querySelector('.field-label');
    var authField = field('认证方式', authSelect);
    var domainInput = el('input', { className: 'input mono', type: 'text', value: src.domain || '', placeholder: '可选，例如 CONTOSO' });
    var domainField = field('域（可选）', domainInput);
    var authRow = el('div', { className: 'form-grid two auth-row' }, [
      authField,
      pwdField,
      shareField,
      domainField
    ]);
    form.appendChild(authRow);
    var clearPwd = el('input', { type: 'checkbox' });
    var pwdSection = el('div', { className: 'auth-section' });
    var pwdChecks = el('div', { className: 'check-row' }, [
      isEdit && src.hasPassword && !src.passwordFrom ? el('label', { className: 'checkline' }, [clearPwd, ' 清除已保存的密码']) : null
    ]);
    pwdSection.appendChild(pwdChecks);
    form.appendChild(pwdSection);

    // 私钥区
    var keyInput = el('input', { className: 'input mono', type: 'text', value: src.privateKeyPath || '', placeholder: '例如 ~/.ssh/id_ed25519' });
    var pickBtn = el('button', { className: 'btn btn-sm', type: 'button', text: '选择文件…' });
    pickBtn.addEventListener('click', async function () {
      var r = await call('dialog:pick-key');
      if (r.ok && r.data.path) keyInput.value = r.data.path;
    });
    var keyRow = el('div', { className: 'input-with-btn' }, [keyInput, pickBtn]);
    var passInput = el('input', { className: 'input', type: 'password', placeholder: isEdit && src.hasPassphrase ? '已保存口令，留空则保持不变' : '私钥口令（未加密可留空）', autocomplete: 'new-password' });
    var clearPass = el('input', { type: 'checkbox' });
    var keySection = el('div', { className: 'auth-section' });
    keySection.appendChild(field('私钥文件', keyRow, '支持 OpenSSH 格式的 RSA / ECDSA / Ed25519 私钥；文件本身不会被复制。'));
    var passField = field('私钥口令', passInput);
    var passLabelEl = passField.querySelector('.field-label');
    keySection.appendChild(passField);
    var keyChecks = el('div', { className: 'check-row' }, [
      isEdit && src.hasPassphrase ? el('label', { className: 'checkline' }, [clearPass, ' 清除已保存的口令']) : null
    ]);
    keySection.appendChild(keyChecks);

    // Agent 区
    var agentInput = el('input', { className: 'input mono', type: 'text', value: src.agent || '', placeholder: App.appInfo && App.appInfo.agentPath ? App.appInfo.agentPath : '默认 agent（未检测到 SSH_AUTH_SOCK）' });
    var agentHint = (App.appInfo && App.appInfo.agentPath
      ? '留空使用默认 agent：' + App.appInfo.agentPath
      : '未检测到默认 agent，请确认 ssh-agent 已运行（设置 SSH_AUTH_SOCK）或手动填写路径。') + ' 使用 ssh-agent 中已加载的密钥认证，不需要在软件内保存密码或私钥口令。';
    var agentSection = el('div', { className: 'auth-section' });
    agentSection.appendChild(field('Agent 路径（可选）', agentInput, agentHint));
    var agentChecks = el('div', { className: 'check-row' });
    agentSection.appendChild(agentChecks);

    // X11 转发区（仅 SSH）：由主进程通过 x11 通道把远端图形程序转接到隔离或本机 X 服务器
    var hasManagedX11 = !!(App.appInfo && App.appInfo.supportsManagedX11);
    var x11Check = el('input', { type: 'checkbox' });
    x11Check.checked = !!src.x11Forward;
    var x11Label = el('label', { className: 'checkline' }, [x11Check, el('span', { text: '启用 X11 转发' })]);
    var x11DisplayInput = el('input', {
      className: 'input mono', type: 'text', value: src.x11Display || '',
      placeholder: hasManagedX11 ? '留空使用 HTerm 隔离 X 显示（内置 X 服务器）' : '留空使用系统 DISPLAY；例如 :0 或 127.0.0.1:0',
      spellcheck: 'false'
    });
    var x11DisplayHint = hasManagedX11
      ? '留空时由 HTerm 为当前 SSH 会话启动独立隔离的 X 服务器：随机认证 cookie、会话结束自动关闭、默认禁用剪贴板共享；请保持系统防火墙开启，不要放行外部入站。填写 :0 等则改用本机已有 X 服务器，隔离较弱。'
      : '留空使用环境变量 DISPLAY，未设置时默认 :0；也可填写 :0、127.0.0.1:0、[::1]:0 等。常见 Linux 桌面（X11 或带 Xwayland 的 Wayland）通常已自带 X 服务器，无需额外安装；无图形界面的环境需自行准备。端口按 6000+显示编号计算，Linux/macOS 优先连接本地 Unix socket。';
    var x11DisplayField = field('本地 X 显示（可选）', x11DisplayInput, x11DisplayHint);
    var x11Hint = el('div', { className: 'field-hint', text: x11DisplayHint });
    var x11Section = el('div', { className: 'auth-section' });
    var x11Checks = el('div', { className: 'check-row' }, [x11Label]);
    x11Section.appendChild(x11Checks);
    x11Section.appendChild(x11DisplayField);
    x11Section.appendChild(x11Hint);
    function updateX11Fields() {
      x11DisplayField.classList.toggle('hidden', !x11Check.checked);
      x11Hint.classList.toggle('hidden', !x11Check.checked);
    }
    x11Check.addEventListener('change', updateX11Fields);
    x11Label.title = hasManagedX11
      ? '通过 SSH 将远端图形程序连接到 HTerm 内置的隔离 X 服务器（每个会话独立实例、随机认证 cookie、禁用剪贴板共享）；也可填写本机 X 显示地址改用已有 X 服务器。仅建议对可信服务器启用。'
      : '通过 SSH 将远端图形程序连接到本机 X 服务器（如 VcXsrv、Xming、XQuartz 或 Linux 桌面 X 服务）。常见 Linux 桌面（X11 或带 Xwayland 的 Wayland）通常已自带，无需额外安装；无图形界面的环境需自行准备并确保 X 服务器已启动。X11 协议隔离较弱，不建议对不信任的服务器启用。';
    x11Check.title = x11Label.title;
    updateX11Fields();

    form.appendChild(keySection);
    form.appendChild(agentSection);
    form.appendChild(x11Section);
    form.appendChild(el('div', { className: 'form-grid two conn-name-row' }, [
      field('分组', groupInput),
      field('名称', nameInput)
    ]));
    form.appendChild(errBox);

    function updateVaultChoiceUI() {
      var inVault = inVaultCheck.checked;
      var st = App.vaultStatus || {};
      var text;
      if (inVault) {
        if (!st.hasMaster) text = '当前未设置主密码，保险箱使用系统自动解锁；设置主密码后，打开保险箱连接才需要输入主密码。';
        else if (st.vaultLocked) text = '保险箱当前已锁定，保存时需要输入主密码解锁。';
        else text = '保险箱中的连接与凭据使用主密码保护，打开时需先输入主密码解锁（12 小时后自动锁定）。';
      } else {
        text = '普通连接使用系统自动解锁加密保存凭据；勾选后放入保险箱，打开时需输入主密码解密（12 小时后自动锁定）。';
      }
      inVaultLabel.title = text;
      inVaultCheck.title = text;
    }
    inVaultCheck.addEventListener('change', updateVaultChoiceUI);

    function updateAuthSections() {
      var proto = protocolSelect.value;
      var isSsh = proto === 'ssh';
      var t = isSsh ? authSelect.value : 'password';
      var isPassword = t === 'password';
      var isShare = isSsh && t === 'share';
      var isRdp = proto === 'rdp';
      var isVnc = proto === 'vnc';
      var isWinRdp = isRdp && isWindowsPlatform();
      authField.classList.toggle('hidden', !isSsh);
      pwdField.classList.toggle('hidden', !isPassword || isWinRdp);
      shareField.classList.toggle('hidden', !isShare);
      domainField.classList.toggle('hidden', !isRdp);
      authRow.classList.toggle('single-col', (!isSsh) ? (isVnc || isWinRdp) : (t === 'key' || t === 'agent'));
      pwdSection.classList.toggle('hidden', !(isPassword || isShare));
      keySection.classList.toggle('hidden', !isSsh || t !== 'key');
      agentSection.classList.toggle('hidden', !isSsh || t !== 'agent');
      jumpRow.classList.toggle('hidden', !isSsh);
      x11Section.classList.toggle('hidden', !isSsh);
      // “放入保险箱”复选框放在原“加密保存密码”位置，并随认证方式切换所在区域
      if (isPassword || isShare) pwdChecks.insertBefore(inVaultLabel, pwdChecks.firstChild);
      else if (isSsh && t === 'key') keyChecks.insertBefore(inVaultLabel, keyChecks.firstChild);
      else if (isSsh && t === 'agent') agentChecks.appendChild(inVaultLabel);
      userInput.required = !isVnc;
      userInput.placeholder = isVnc ? '可选（VNC 通常只使用密码）' : (isRdp ? '远程桌面用户名' : '例如 root');
      userLabelEl.textContent = isVnc ? '用户名（可选）' : '用户名 *';
      var pwdTitle = '';
      if (isSsh) {
        if (isPassword) {
          if (isEdit && src.passwordFrom) {
            pwdInput.placeholder = '输入新密码以解除共用（留空则不保存）';
            pwdTitle = '已解除与其他主机的密码共用；输入新密码可单独加密保存，留空则不保存。';
          } else if (isEdit && src.hasPassword) {
            pwdInput.placeholder = '已保存密码，留空则保持不变';
            pwdTitle = '已保存密码，留空则保持不变；输入新密码可更新；勾选“清除已保存的密码”可移除。';
          } else {
            pwdInput.placeholder = '输入密码（留空则不保存）';
            pwdTitle = '输入密码后自动加密保存；留空则不保存密码，连接时再询问。';
          }
        }
        if (isShare) {
          var shareTarget = (App.connections || []).find(function (x) { return x.id === shareSelect.value; });
          var shareName = shareTarget ? (shareTarget.name || shareTarget.host) : '';
          shareLabelEl.title = (isEdit && linkedSource)
            ? '共用「' + linkedName + '」密码，来源修改后自动同步；不单独保存本连接密码。'
            : (shareName
              ? '共用「' + shareName + '」密码，来源修改后自动同步；不单独保存本连接密码。'
              : '共用所选主机密码，来源修改后自动同步；不单独保存本连接密码。');
        }
      } else if (isWinRdp) {
        pwdTitle = 'Windows 远程桌面的登录密码由系统 mstsc.exe 提示输入，不会在本应用中保存。';
      } else {
        if (isEdit && src.hasPassword) pwdInput.placeholder = '已保存密码，留空则保持不变';
        else pwdInput.placeholder = isVnc ? '输入 VNC 密码（如服务器无需密码可留空）' : '输入远程桌面密码';
        pwdTitle = isVnc
          ? '输入密码后自动加密保存；留空则不保存密码，VNC 服务器要求认证时再询问。'
          : '输入密码后自动加密保存；留空则不保存密码，打开远程桌面时再询问。';
      }
      pwdLabelEl.title = pwdTitle;
      passLabelEl.title = isEdit && src.hasPassphrase
        ? '已保存口令，留空则保持不变；输入新口令可更新；勾选“清除已保存的口令”可移除。'
        : '输入口令后自动加密保存；留空则不保存口令，每次连接在需要时询问。';
    }
    function updateProtocolSections(prevProtocol) {
      var proto = protocolSelect.value;
      if (prevProtocol && prevProtocol !== proto) {
        var curPort = parseInt(portInput.value, 10);
        if (!portInput.value || curPort === defaultPortFor(prevProtocol)) portInput.value = String(defaultPortFor(proto));
      }
      var protocolHintText = proto === 'vnc'
        ? 'VNC 远程画面，默认端口 5900，支持密码加密保存或放入保险箱。'
        : (proto === 'rdp'
          ? (isWindowsPlatform()
            ? 'Windows 远程桌面，默认端口 3389；将调用系统自带 mstsc.exe 打开独立窗口，登录密码由系统远程桌面提示输入。'
            : 'Windows 远程桌面，默认端口 3389；Linux 版本内置远程桌面（无需安装 xfreerdp）。')
          : 'SSH 终端与文件传输，默认端口 22，支持密码、密钥与 ssh-agent 认证。');
      protocolLabelEl.title = protocolHintText;
      protocolSelect.title = protocolHintText;
      updateAuthSections();
      applyHostPreview();
      if (proto === 'ssh') refreshHostPreview();
    }
    authSelect.addEventListener('change', updateAuthSections);
    shareSelect.addEventListener('change', updateAuthSections);
    protocolSelect.addEventListener('change', function () {
      var prev = protocolSelect.dataset.prev || initialProtocol;
      protocolSelect.dataset.prev = protocolSelect.value;
      updateProtocolSections(prev);
    });
    protocolSelect.dataset.prev = initialProtocol;
    updateAuthSections();

    var HOST_HINT_DEFAULT = '主机地址支持范围写法，如 192.168.1.1-30（从 192.168.1.1 到 192.168.1.30），保存时自动创建多个连接。';
    var hostPreview = { count: 0, hosts: [], error: '' };
    var previewSeq = 0;
    function applyHostPreview() {
      var proto = protocolSelect.value;
      var title = '';
      var errorText = '';
      if (proto !== 'ssh') {
        title = proto === 'vnc'
          ? 'VNC 连接默认端口 5900，仅支持单个主机地址。'
          : '远程桌面连接默认端口 3389，仅支持单个主机地址。';
        if (saveBtn) saveBtn.textContent = isEdit ? '保存修改' : '保存连接';
      } else {
        var isRangeError = !!hostPreview.error;
        if (isRangeError) {
          errorText = '主机地址范围错误：' + hostPreview.error;
          title = HOST_HINT_DEFAULT;
        } else if (hostPreview.count > 1) {
          if (isEdit) {
            errorText = '编辑已有连接时主机地址不支持范围格式，请使用“新建连接”批量创建。';
            title = errorText;
          } else {
            title = '将创建 ' + hostPreview.count + ' 个连接：' + hostPreview.hosts[0] + ' … ' + hostPreview.hosts[hostPreview.count - 1];
          }
        } else {
          title = isEdit
            ? '编辑已有连接时仅保存单个地址；如需使用 192.168.1.1-30 等范围批量创建，请点击“新建连接”。'
            : HOST_HINT_DEFAULT;
        }
        if (saveBtn) {
          if (!isEdit && hostPreview.count > 1 && !isRangeError) saveBtn.textContent = '创建 ' + hostPreview.count + ' 个连接';
          else saveBtn.textContent = isEdit ? '保存修改' : '保存连接';
        }
      }
      if (fromSshLink) title += ' ' + sshLinkNotice;
      hostLabelEl.title = title;
      hostHint.textContent = errorText;
      hostHint.classList.toggle('error', !!errorText);
      hostHint.classList.toggle('hidden', !errorText);
    }
    var refreshHostPreview = debounce(async function () {
      if (protocolSelect.value !== 'ssh') { hostPreview = { count: 0, hosts: [], error: '' }; applyHostPreview(); return; }
      var raw = hostInput.value.trim();
      var seq = ++previewSeq;
      if (!raw) { hostPreview = { count: 0, hosts: [], error: '' }; applyHostPreview(); return; }
      var r = await call('connections:expand-hosts', { host: raw });
      if (seq !== previewSeq) return;
      if (!r.ok) {
        hostPreview = { count: 0, hosts: [], error: (r.error && r.error.message) || '解析失败' };
      } else if (r.data && r.data.error) {
        hostPreview = { count: 0, hosts: [], error: r.data.error };
      } else {
        hostPreview = { count: (r.data && r.data.count) || 0, hosts: (r.data && r.data.hosts) || [], error: '' };
      }
      applyHostPreview();
    }, 160);
    hostInput.addEventListener('input', refreshHostPreview);

    async function save() {
      errBox.textContent = '';
      var protocol = protocolSelect.value;
      var authChoice = protocol === 'ssh' ? authSelect.value : 'password';
      var effectiveAuth = authChoice === 'share' ? 'password' : authChoice;
      var profile = {
        id: isEdit ? src.id : undefined,
        name: nameInput.value.trim(), group: groupInput.value.trim(),
        protocol: protocol,
        domain: protocol === 'rdp' ? domainInput.value.trim() : '',
        host: hostInput.value.trim(), port: parseInt(portInput.value, 10),
        username: userInput.value.trim(), authType: effectiveAuth,
        privateKeyPath: keyInput.value.trim(), agent: agentInput.value.trim(),
        // 凭据默认加密保存；不填写密码/口令即不保存，连接时再询问
        rememberPassword: true, rememberPassphrase: true,
        inVault: inVaultCheck.checked,
        jumpConnectionId: protocol === 'ssh' ? jumpSelect.value : '',
        x11Forward: protocol === 'ssh' ? !!x11Check.checked : false,
        x11Display: protocol === 'ssh' ? x11DisplayInput.value.trim() : ''
      };
      if (!profile.host) { errBox.textContent = '请输入主机地址'; hostInput.focus(); return; }
      if (!profile.username && protocol !== 'vnc') { errBox.textContent = '请输入用户名'; userInput.focus(); return; }
      if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) { errBox.textContent = '端口必须在 1-65535 之间'; portInput.focus(); return; }
      if (effectiveAuth === 'key' && !profile.privateKeyPath) { errBox.textContent = '私钥认证需要填写私钥文件路径'; keyInput.focus(); return; }
      if (protocol === 'ssh' && profile.x11Display && /[\s\u0000-\u001f\u007f]/.test(profile.x11Display)) { errBox.textContent = '本地 X 显示地址不能包含空白或控制字符'; x11DisplayInput.focus(); return; }
      if (protocol === 'ssh' && profile.x11Display.length > 255) { errBox.textContent = '本地 X 显示地址过长'; x11DisplayInput.focus(); return; }
      if (/^-/.test(profile.host) || /^-/.test(profile.username)) { errBox.textContent = '主机名和用户名不能以 - 开头'; return; }
      var secretUpdate = {};
      if (effectiveAuth === 'password') {
        if (protocol === 'ssh' && authChoice === 'share') {
          if (!shareSelect.value) { errBox.textContent = '请选择要共用密码的来源主机'; shareSelect.focus(); return; }
          profile.passwordFrom = shareSelect.value;
        } else {
          profile.passwordFrom = '';
          if (isEdit && !src.passwordFrom && clearPwd.checked) secretUpdate.password = null;
          else if (pwdInput.value !== '') secretUpdate.password = pwdInput.value;
        }
      } else if (effectiveAuth === 'key') {
        if (isEdit && clearPass.checked) secretUpdate.passphrase = null;
        else if (passInput.value !== '') secretUpdate.passphrase = passInput.value;
      }
      saveBtn.disabled = true;
      if (profile.inVault && App.vaultStatus && App.vaultStatus.vaultLocked) {
        var unlocked = await ensureVaultUnlocked();
        if (!unlocked) { saveBtn.disabled = false; return; }
      }
      var res = await call('connections:save', { profile: profile, secretUpdate: secretUpdate });
      saveBtn.disabled = false;
      if (!res.ok) { errBox.textContent = res.error.message || '保存失败'; return; }
      closedBySave = true;
      modal.close();
      var createdData = res.data || {};
      if (!isEdit && createdData.created > 1 && Array.isArray(createdData.hosts) && createdData.hosts.length) {
        UI.toast('已创建 ' + createdData.created + ' 个连接（' + createdData.hosts[0] + ' … ' + createdData.hosts[createdData.hosts.length - 1] + '）', 'success');
      } else {
        UI.toast(isEdit ? '连接已更新' : (profile.inVault ? '连接已保存到保险箱' : '连接已保存'), 'success');
      }
      await loadConnections();
      if (typeof onSaved === 'function') onSaved(res.data);
      if (typeof onClosed === 'function') onClosed();
    }

    form.addEventListener('submit', function (e) { e.preventDefault(); save(); });

    var delBtn = el('button', { className: 'btn btn-ghost-danger', type: 'button', text: '删除连接' });
    var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消' });
    saveBtn = el('button', { className: 'btn btn-primary', type: 'submit', form: 'conn-form', text: isEdit ? '保存修改' : '保存连接' });
    cancelBtn.addEventListener('click', function () { modal.close(); });
    if (isEdit) {
      delBtn.addEventListener('click', async function () {
        var ok = await UI.confirmDialog({
          title: '删除连接', message: '删除“' + (src.name || src.host) + '”？',
          detail: '已保存的密码或私钥口令也会一并从保险箱中删除。已打开的会话不受影响。',
          confirmText: '删除', danger: true
        });
        if (!ok) return;
        var res = await call('connections:delete', { id: src.id });
        if (!res.ok) { errBox.textContent = res.error.message; return; }
        modal.close();
        UI.toast('连接已删除', 'success');
        await loadConnections();
      });
    }
    var modal = UI.showModal({
      title: isEdit ? '编辑连接' : '新建连接', content: form, className: 'modal-wide',
      footer: [delBtn, cancelBtn, saveBtn],
      onClose: function () {
        if (closedBySave) return;
        if (typeof onClosed === 'function') onClosed();
      }
    });
    if (!isEdit) delBtn.style.display = 'none';
    updateVaultChoiceUI();
    updateProtocolSections(initialProtocol);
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
  };

  function renderTabs() {
    var bar = App.els.tabbar;
    if (!bar) return;
    bar.innerHTML = '';
    App.tabs.forEach(function (tab) {
      var active = tab.id === App.activeTabId;
      var btnTitle = tab.tooltip || tab.title;
      var btn = el('div', { className: 'tab' + (active ? ' active' : '') + (tab.type === 'welcome' ? ' tab-welcome' : ''), role: 'tab', tabindex: '-1', title: btnTitle, dataset: { tabId: tab.id } }, [
        el('span', { className: 'tab-icon', text: tab.icon || '•' }),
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

  async function openTerminal(c) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    App.terminalTabs.open(ready);
  }

  App.openVncConnection = async function (c) {
    var ready = await ensureConnectionUnlocked(c);
    if (!ready) return;
    c = ready;
    if (!c || connProtocol(c) !== 'vnc') { UI.toast('该连接不是 VNC 连接', 'error'); return; }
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

  // ==================== 欢迎页 ====================

  function renderWelcome() {
    var body = App.els['welcome-body'];
    if (!body) return;
    body.innerHTML = '';
    var locked = !App.vaultStatus || App.vaultStatus.locked;
    var vaultLocked = !locked && !!App.vaultStatus.vaultLocked && !!App.vaultStatus.hasMaster;
    var summaryState = locked ? '已锁定' : (vaultLocked ? '保险箱已锁定' : '已解锁');
    var hero = el('section', { className: 'welcome-hero' }, [
      el('div', { className: 'hero-copy' }, [
        el('div', { className: 'eyebrow', text: 'SSH · SFTP · VNC · REMOTE DESKTOP' }),
        el('h1', { text: '连接远程服务器，像在本地一样顺手。' }),
        el('p', { className: 'hero-sub', text: 'HTerm 把 SSH 终端、远端 SFTP 文件传输、VNC 与远程桌面放在同一个应用里。连接与密码由主进程加密保存，放入保险箱的连接仅在打开时要求输入主密码解密，已保存的明文不会返回界面。' }),
        el('div', { className: 'hero-actions' }, [
          el('button', { className: 'btn btn-primary', type: 'button', text: '+ 新建连接', disabled: locked, onclick: function () { openConnectionDialog(null); } }),
          el('button', { className: 'btn', type: 'button', text: '保险箱与安全设置', disabled: locked, onclick: openSecurityModal })
        ])
      ]),
      el('div', { className: 'hero-art' }, [
        el('div', { className: 'art-window' }, [
          el('div', { className: 'art-bar' }, [el('span', { className: 'art-dot red' }), el('span', { className: 'art-dot yellow' }), el('span', { className: 'art-dot green' }), el('span', { className: 'art-title mono', text: 'ssh prod-web-01' })]),
          el('div', { className: 'art-terminal mono' }, [
            el('div', {}, [el('span', { className: 't-green', text: 'admin@prod-web-01' }), ':~/deploy$ ', el('span', { className: 't-text', text: 'ls -lh' })]),
            el('div', { className: 't-dim', text: 'total 18M' }),
            el('div', { className: 't-text', text: '-rw-r--r-- 1 admin ops 4.2M release.tar.gz' }),
            el('div', {}, [el('span', { className: 't-green', text: 'admin@prod-web-01' }), ':~/deploy$ ', el('span', { className: 't-cyan', text: '▊' })])
          ]),
          el('div', { className: 'art-transfer' }, [
            el('div', { className: 'art-transfer-row' }, [el('span', { className: 't-cyan', text: '↑' }), el('span', { text: 'release.tar.gz' }), el('span', { className: 't-dim', text: '100%' })]),
            el('div', { className: 'art-bar-track' }, [el('div', { className: 'art-bar-fill', style: { width: '100%' } })])
          ])
        ])
      ])
    ]);
    body.appendChild(hero);

    var features = el('section', { className: 'feature-grid' }, [
      featureCard('>_', '集成终端', '多标签 SSH 会话，基于 xterm.js 渲染，支持 256 色、复制粘贴、自适应窗口大小和断线重连；标签栏右侧提供连接过滤搜索与文件传输图标，并可切换只保留标签及以下区域的极简模式。'),
      featureCard('⇅', '远端 SFTP', '只显示远端目录，默认显示隐藏文件，支持勾选/全选多选下载与右键上传/下载，冲突统一弹窗询问，并支持面包屑路径、递归目录、传输队列和进度显示。'),
      featureCard('V', 'VNC 远程画面', '独立 VNC 窗口，内置 noVNC 客户端（无需安装额外软件），支持密码保存、剪贴板粘贴、重连与全屏。'),
      featureCard('R', '远程桌面', 'Windows 直接调用系统自带的 mstsc.exe；Linux 版本内置 IronRDP（WebAssembly，无需安装 xfreerdp），支持 TLS 证书指纹确认、全屏和重连。')
    ]);
    body.appendChild(features);

    var secure = el('section', { className: 'welcome-grid' }, [
      el('div', { className: 'panel welcome-panel' }, [
        el('div', { className: 'panel-head' }, [
          el('h3', { text: '最近连接' }),
          el('button', { className: 'btn btn-ghost btn-sm', type: 'button', text: '管理连接', disabled: locked, onclick: function () { openConnectionDialog(null); } })
        ]),
        buildRecentList(locked)
      ]),
      el('div', { className: 'panel welcome-panel' }, [
        el('div', { className: 'panel-head' }, [el('h3', { text: '保险箱状态' })]),
        el('div', { className: 'vault-summary' }, [
          el('div', { className: 'vault-mode-row' }, [
            el('span', { className: 'status-dot ' + (locked ? 'status-closed' : 'status-connected') }),
            el('strong', { text: summaryState }),
            el('span', { className: 'mini-chip' + (locked ? '' : (isSecureLevel(App.vaultStatus) && !vaultLocked ? ' saved' : ' warn')), text: locked ? '需要解锁' : (vaultLocked ? '安全模式 · 待解锁' : securityLevelLabel(App.vaultStatus || {})) })
          ]),
          el('p', { className: 'muted', text: modeDetail(App.vaultStatus || {}) }),
          el('p', { className: 'muted small', text: '主机密钥校验使用 ~/.ssh/known_hosts；首次连接会显示 SHA-256 指纹供你确认。' }),
          el('div', { className: 'vault-actions' }, [
            el('button', { className: 'btn btn-sm', type: 'button', text: '安全设置', disabled: locked, onclick: openSecurityModal }),
            el('button', { className: 'btn btn-sm', type: 'button', text: '打开日志目录', onclick: async function () { var r = await call('system:open-log-dir'); if (!r.ok) UI.toast(r.error.message, 'error'); } })
          ])
        ])
      ])
    ]);
    body.appendChild(secure);
  }

  function featureCard(icon, title, desc) {
    return el('div', { className: 'feature-card' }, [
      el('div', { className: 'feature-icon mono', text: icon }),
      el('div', { className: 'feature-title', text: title }),
      el('div', { className: 'feature-desc', text: desc })
    ]);
  }

  function buildRecentList(locked) {
    if (locked) return el('div', { className: 'panel-empty', text: '解锁保险箱后显示已保存的连接。' });
    if (!App.connections.length) {
      return el('div', { className: 'panel-empty' }, [
        el('span', { text: '还没有保存的连接。点击“新建连接”开始。' })
      ]);
    }
    var recent = App.connections.slice().sort(function (a, b) {
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    }).slice(0, 6);
    var list = el('div', { className: 'recent-list' });
    recent.forEach(function (c) {
      var proto = connProtocol(c);
      var actions = [];
      if (proto === 'ssh') {
        actions.push(el('button', { className: 'btn btn-sm btn-primary-ghost', type: 'button', text: '终端', onclick: function () { openTerminal(c); } }));
        actions.push(el('button', { className: 'btn btn-sm', type: 'button', text: '文件', onclick: function () { App.openSftpTab(c, ''); } }));
      } else if (proto === 'vnc') {
        actions.push(el('button', { className: 'btn btn-sm btn-primary-ghost', type: 'button', text: 'VNC', onclick: function () { App.openVncConnection(c); } }));
      } else {
        actions.push(el('button', { className: 'btn btn-sm btn-primary-ghost', type: 'button', text: '桌面', onclick: function () { App.openRdpConnection(c); } }));
      }
      actions.push(el('button', { className: 'icon-btn', type: 'button', title: '编辑连接', text: '✎', onclick: function () { openConnectionDialog(c); } }));
      list.appendChild(el('div', { className: 'recent-item' }, [
        el('div', { className: 'recent-main' }, [
          el('div', { className: 'recent-name' }, [
            el('span', { className: 'proto-chip proto-' + proto, text: protocolLabel(c) }),
            el('span', { text: c.name || c.host }),
            connectionNeedsVault(c) ? lockIcon('conn-lock', c.inVault ? '已放入保险箱，打开时需解锁保险箱' : '共用保险箱中的密码，打开时需解锁保险箱') : null
          ]),
          el('div', { className: 'recent-sub mono', text: connTarget(c) + ' · ' + authLabel(c) + (connectionNeedsVault(c) ? ' · 保险箱' : '') })
        ]),
        el('div', { className: 'recent-actions' }, actions)
      ]));
    });
    return list;
  }

  // ==================== 传输队列 UI ====================

  async function loadTransfers() {
    var res = await call('transfer:list');
    App.transferJobs.clear();
    if (res.ok && Array.isArray(res.data)) {
      res.data.forEach(function (j) { App.transferJobs.set(j.id, j); });
    }
    renderTransferDrawer();
  }

  App.onTransferAdded = function (job) {
    if (job) {
      App.transferJobs.set(job.id, job);
      renderTransferDrawer();
      if (job.conflict) openConflictModal(job);
    }
  };

  function onTransferUpdate(job) {
    if (!job || !job.id) return;
    var prev = App.transferJobs.get(job.id);
    App.transferJobs.set(job.id, job);
    renderTransferDrawer();
    if (job.conflict && App.conflictModalJobId !== job.id) {
      openConflictModal(job);
    }
    if (prev && prev.status !== 'done' && job.status === 'done') {
      App.sftpTabs.refreshAll();
    }
  }

  function statusText(job) {
    var map = {
      queued: '排队等待中', connecting: '正在建立连接…', scanning: '正在统计文件…',
      conflict: '等待处理文件冲突…', done: '已完成', failed: '失败', canceled: '已取消'
    };
    return job.status === 'running' ? '传输中' : (map[job.status] || job.status);
  }

  function jobPercent(job) {
    if (job.status === 'done') return 100;
    if (job.totalBytes > 0) return Math.max(0, Math.min(100, job.doneBytes / job.totalBytes * 100));
    if (job.filesTotal > 0) return Math.max(0, Math.min(100, job.filesDone / job.filesTotal * 100));
    return 0;
  }

  function isActiveJob(job) {
    return ['queued', 'connecting', 'scanning', 'conflict', 'running'].indexOf(job.status) >= 0;
  }

  function sortedTransferJobs() {
    return Array.from(App.transferJobs.values()).sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
  }

  function jobMeta(job) {
    if (job.status === 'running') {
      var remain = job.speed > 0 ? (job.totalBytes - job.doneBytes) / job.speed : Infinity;
      return UI.fmtBytes(job.doneBytes) + ' / ' + UI.fmtBytes(job.totalBytes) +
        (job.speed > 0 ? ' · ' + UI.fmtBytes(job.speed) + '/s · 剩余 ' + UI.fmtDuration(remain) : '') +
        (job.currentFile ? ' · ' + job.currentFile : '');
    }
    if (job.status === 'done') {
      return job.filesDone + ' 个文件 · ' + UI.fmtBytes(job.totalBytes) +
        (job.skippedSymlinks ? ' · 跳过 ' + job.skippedSymlinks + ' 个符号链接' : '');
    }
    if (job.status === 'failed') return job.error || '未知错误';
    if (job.status === 'canceled') {
      return job.totalBytes > 0 ? (UI.fmtBytes(job.doneBytes) + ' / ' + UI.fmtBytes(job.totalBytes)) : '任务已终止';
    }
    if (job.status === 'conflict') return '等待处理已存在的目标文件';
    if (job.status === 'scanning') return '正在统计文件列表与大小…';
    if (job.status === 'connecting') return '正在建立 SFTP 传输通道…';
    return '排队等待中';
  }

  function jobTitle(job) {
    return (job.type === 'upload' ? '↑ 上传 ' : '↓ 下载 ') + job.sourceCount + ' 项';
  }

  function transferSummaryText(job) {
    var parts = [jobTitle(job), statusText(job)];
    if (job.status === 'running' || job.status === 'queued' || job.status === 'connecting' || job.status === 'scanning' || job.status === 'conflict') {
      parts.push(Math.round(jobPercent(job)) + '%');
    }
    parts.push(jobMeta(job));
    return parts.join(' · ');
  }

  function renderTransferDrawer() {
    if (!App.els['transfer-toggle']) return;
    var jobs = sortedTransferJobs();
    var activeJobs = jobs.filter(isActiveJob);
    var finishedCount = jobs.filter(function (j) { return ['done', 'failed', 'canceled'].indexOf(j.status) >= 0; }).length;
    var badge = App.els['transfer-badge'];
    badge.textContent = String(activeJobs.length);
    badge.classList.toggle('hidden', activeJobs.length === 0);

    var summary = '暂无任务';
    if (jobs.length) {
      var featured = activeJobs[0] || jobs[0];
      var text = transferSummaryText(featured);
      if (activeJobs.length > 1) summary = activeJobs.length + ' 个进行中 · ' + text;
      else if (!activeJobs.length) summary = '最近：' + text;
      else summary = text;
    }
    App.els['transfer-summary'].textContent = summary;
    App.els['transfer-summary'].title = summary;
    renderTransferModal(jobs, finishedCount);
  }

  function openTransferModal() {
    if (App.transferModal && !App.transferModal.modal.closed) return;
    var listEl = el('div', { className: 'transfer-list transfer-modal-list', id: 'transfer-list' });
    var clearBtn = el('button', { className: 'btn btn-sm', type: 'button', text: '清除已完成', onclick: clearFinishedTransfers });
    var closeBtn = el('button', { className: 'btn btn-sm btn-primary', type: 'button', text: '关闭', onclick: function () {
      if (App.transferModal) App.transferModal.modal.close();
    } });
    var m = UI.showModal({
      title: '传输队列',
      className: 'modal-wide transfer-modal',
      content: listEl,
      footer: [clearBtn, closeBtn],
      onClose: function () {
        if (App.transferModal && App.transferModal.modal === m) App.transferModal = null;
      }
    });
    App.transferModal = { modal: m, list: listEl, clearBtn: clearBtn };
    renderTransferModal();
  }

  function renderTransferModal(jobs, finishedCount) {
    if (!App.transferModal) return;
    if (typeof jobs === 'undefined') jobs = sortedTransferJobs();
    if (typeof finishedCount === 'undefined') {
      finishedCount = jobs.filter(function (j) { return ['done', 'failed', 'canceled'].indexOf(j.status) >= 0; }).length;
    }
    App.transferModal.clearBtn.disabled = finishedCount === 0;
    var list = App.transferModal.list;
    var prevTop = list.scrollTop;
    list.innerHTML = '';
    if (!jobs.length) {
      list.appendChild(el('div', { className: 'transfer-empty', text: '暂无传输任务。在文件传输面板中勾选文件或文件夹后点击“下载所选”，或右键任一位置选择“上传…”或“下载”。' }));
    } else {
      jobs.forEach(function (job) { list.appendChild(buildTransferItem(job)); });
    }
    list.scrollTop = prevTop;
  }

  function buildTransferItem(job) {
    var isUpload = job.type === 'upload';
    var title = jobTitle(job);
    var pct = jobPercent(job);
    var bar = el('div', { className: 'progress-bar' });
    var fill = el('div', { className: 'progress-fill ' + (job.status === 'failed' ? 'failed' : (job.status === 'done' ? 'done' : '')) });
    fill.style.width = pct.toFixed(1) + '%';
    if (['queued', 'connecting', 'scanning', 'conflict'].indexOf(job.status) >= 0) bar.classList.add('indeterminate');
    bar.appendChild(fill);
    var meta = jobMeta(job);

    var actions = el('div', { className: 'transfer-actions' });
    if (['queued', 'connecting', 'scanning', 'conflict', 'running'].indexOf(job.status) >= 0) {
      actions.appendChild(el('button', { className: 'btn btn-sm btn-ghost-danger', type: 'button', text: '取消', onclick: async function () {
        var res = await call('transfer:cancel', { id: job.id });
        if (!res.ok) UI.toast(res.error.message, 'error');
      } }));
    } else if (job.status === 'failed' || job.status === 'canceled') {
      actions.appendChild(el('button', { className: 'btn btn-sm', type: 'button', text: '重试', onclick: async function () {
        var res = await call('transfer:retry', { id: job.id });
        if (!res.ok) UI.toast(res.error.message, 'error'); else App.onTransferAdded(res.data);
      } }));
    }

    return el('div', { className: 'transfer-item status-' + job.status, title: (isUpload ? '上传到 ' : '下载到 ') + job.targetDir }, [
      el('div', { className: 'transfer-line' }, [
        el('strong', { className: 'transfer-title', text: title }),
        el('span', { className: 'transfer-state ' + job.status, text: statusText(job) }),
        el('span', { className: 'transfer-pct', text: Math.round(pct) + '%' }),
        bar,
        el('span', { className: 'transfer-meta', text: meta, title: meta })
      ]),
      actions
    ]);
  }

  async function clearFinishedTransfers() {
    var res = await call('transfer:clear-finished');
    if (!res.ok) { UI.toast(res.error.message, 'error'); return; }
    Array.from(App.transferJobs.keys()).forEach(function (id) {
      var j = App.transferJobs.get(id);
      if (j && ['done', 'failed', 'canceled'].indexOf(j.status) >= 0) App.transferJobs.delete(id);
    });
    renderTransferDrawer();
  }

  function openConflictModal(job) {
    if (!job || !job.conflict || App.conflictModalJobId === job.id) return;
    App.conflictModalJobId = job.id;
    var c = job.conflict;
    var applyAll = el('input', { type: 'checkbox' });
    var content = el('div', { className: 'conflict-box' }, [
      el('div', { className: 'alert alert-warning', text: '目标位置已存在同名' + (c.kind === 'dir' ? '文件夹' : '文件') + '，请选择本次传输的处理方式。' }),
      el('div', { className: 'kv-list' }, [
        el('div', { className: 'kv' }, [el('span', { className: 'kv-k', text: '名称' }), el('span', { className: 'kv-v mono', text: c.name })]),
        el('div', { className: 'kv' }, [el('span', { className: 'kv-k', text: '目标' }), el('span', { className: 'kv-v mono wrap', text: c.target })]),
        el('div', { className: 'kv' }, [el('span', { className: 'kv-k', text: '任务' }), el('span', { className: 'kv-v', text: (job.type === 'upload' ? '上传 ' : '下载 ') + job.sourceCount + ' 项 → ' + job.targetDir })])
      ]),
      el('label', { className: 'checkline' }, [applyAll, ' 对本任务后续所有冲突使用相同处理方式'])
    ]);
    var m = null;
    var resolved = false;
    async function resolve(action) {
      if (resolved) return;
      resolved = true;
      m.close();
      var res = await call('transfer:resolve', { id: job.id, conflictId: c.id, action: action, applyAll: applyAll.checked });
      if (!res.ok) UI.toast(res.error.message || '处理冲突失败', 'error');
    }
    var footer = [
      el('button', { className: 'btn btn-ghost-danger', type: 'button', text: '取消任务', onclick: function () { resolve('cancel'); } }),
      el('button', { className: 'btn', type: 'button', text: '跳过', onclick: function () { resolve('skip'); } }),
      el('button', { className: 'btn', type: 'button', text: '自动重命名', onclick: function () { resolve('rename'); } }),
      el('button', { className: 'btn btn-primary', type: 'button', text: '覆盖', onclick: function () { resolve('overwrite'); } })
    ];
    m = UI.showModal({
      title: '目标已存在', content: content, footer: footer, dismissible: false, className: 'modal-wide',
      onClose: function () {
        if (App.conflictModalJobId === job.id) App.conflictModalJobId = null;
        if (resolved) return;
        // 非按钮方式关闭（如编程关闭）时，取消该任务避免卡住
        var latest = App.transferJobs.get(job.id);
        if (latest && latest.status === 'conflict' && latest.conflict && latest.conflict.id === c.id) {
          resolved = true;
          call('transfer:resolve', { id: job.id, conflictId: c.id, action: 'cancel', applyAll: false });
        }
      }
    });
  }

  // ==================== 启动 ====================

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { App.init(); });
  } else {
    App.init();
  }
})();
