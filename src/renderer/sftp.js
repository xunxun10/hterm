'use strict';

(function () {
  var UI = window.UI;
  var embedCounter = 0;
  var activeMenu = null;

  function rDirname(p) {
    if (!p || p === '/') return '/';
    var s = String(p).replace(/\/+$/, '') || '/';
    var i = s.lastIndexOf('/');
    if (i < 0) return '.';
    if (i === 0) return '/';
    return s.slice(0, i);
  }

  function fmtSize(n) {
    if (!n) return '—';
    return UI.fmtBytes(n);
  }

  function localEntry(list, p) {
    for (var i = 0; i < list.length; i++) if (list[i].path === p) return list[i];
    return null;
  }

  // 单个本地选择器：上传（可多选文件/文件夹）与下载（选择文件夹 / 保存文件名）共用
  function localHome() {
    return (window.App && window.App.appInfo && window.App.appInfo.home) || '';
  }

  function isWindowsPlatform() {
    return !!(window.App && window.App.appInfo && window.App.appInfo.isWindows) ||
      (window.hterm && window.hterm.platform === 'win32');
  }

  function localPathKey(p) {
    var s = String(p || '').replace(/[\\/]+$/, '') || String(p || '');
    return isWindowsPlatform() ? s.toLowerCase() : s;
  }

  function localChipLabel(p) {
    var s = String(p || '').replace(/[\\/]+$/, '');
    if (!s) return String(p || '/');
    var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return i >= 0 ? (s.slice(i + 1) || s) : s;
  }

  function sanitizeLocalFileName(name) {
    var s = String(name || '').replace(/[\x00-\x1f]/g, '_');
    if (isWindowsPlatform()) {
      s = s.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '');
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)) s = '_' + s;
    } else {
      s = s.replace(/\//g, '_');
      if (s === '.' || s === '..') s = '_' + s;
    }
    return s || '_';
  }

  function isValidLocalFileName(name) {
    if (!name || name === '.' || name === '..') return false;
    if (/[\\/\x00-\x1f]/.test(name)) return false;
    if (isWindowsPlatform()) {
      if (/[<>:"|?*]/.test(name)) return false;
      if (/[. ]$/.test(name)) return false;
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) return false;
    }
    return true;
  }

  function rememberLocalPath(p, kind) {
    if (!p) return Promise.resolve();
    return window.hterm.invoke('local:remember-path', {
      path: p,
      downloadDir: kind === 'download',
      uploadDir: kind === 'upload'
    }).then(function (res) {
      if (res && res.ok && Array.isArray(res.data) && window.App) window.App.recentLocalPaths = res.data.slice(0, 5);
    }, function () {});
  }

  function buildLocalShortcutItems(roots) {
    var app = window.App || {};
    var defaults = [];
    var seenDefaults = {};
    function addDefault(name, p) {
      if (!p) return;
      var k = localPathKey(p);
      if (seenDefaults[k]) return;
      seenDefaults[k] = true;
      defaults.push({ name: name, path: p });
    }
    (app.shortcuts || []).forEach(function (s) { if (s && s.path) addDefault(s.name, s.path); });
    (roots || []).forEach(function (r) { if (r && r.path) addDefault(r.name, r.path); });
    var totalSlots = defaults.length;
    if (!totalSlots) return [];
    var items = [];
    var used = {};
    function addItem(name, p, recent) {
      if (!p) return;
      var k = localPathKey(p);
      if (used[k]) return;
      used[k] = true;
      items.push({ name: name, path: p, recent: !!recent });
    }
    (app.recentLocalPaths || []).slice(0, 5).forEach(function (p) {
      if (typeof p === 'string' && p) addItem(localChipLabel(p), p, true);
    });
    defaults.forEach(function (d) { addItem(d.name, d.path, false); });
    return items.slice(0, totalSlots);
  }

  function openLocalPicker(opts) {
    opts = opts || {};
    var mode = opts.mode || 'upload';
    var isUpload = mode === 'upload';
    return new Promise(function (resolve) {
      var settled = false;
      var m = null;
      var app = window.App || {};
      var current = opts.startDir || (isUpload ? app.lastUploadDir : app.lastDownloadDir) || localHome() || '';
      var entries = [];
      var roots = [];
      var parent = null;
      var selected = new Set();
      var token = 0;
      var loading = false;
      var loadErr = '';

      var pathInput = UI.el('input', { className: 'input local-pick-path mono', type: 'text', spellcheck: 'false', value: current, placeholder: '输入本地路径后按 Enter' });
      var upBtn = UI.el('button', { className: 'icon-btn', type: 'button', text: '↑', title: '上级目录' });
      var refreshBtn = UI.el('button', { className: 'icon-btn', type: 'button', text: '⟳', title: '刷新' });
      var pathbar = UI.el('div', { className: 'local-pick-pathbar' }, [upBtn, refreshBtn, pathInput]);
      var shortcuts = UI.el('div', { className: 'local-pick-shortcuts' });
      var selectAll = isUpload ? UI.el('input', { type: 'checkbox', className: 'local-pick-all', title: '全选/取消全选' }) : null;
      var headCells = isUpload
        ? [
          UI.el('span', { className: 'cell-chk' }, [selectAll]),
          UI.el('span', { text: '名称' }),
          UI.el('span', { text: '大小' }),
          UI.el('span', { text: '修改时间' })
        ]
        : [
          UI.el('span', { text: '名称' }),
          UI.el('span', { text: '大小' }),
          UI.el('span', { text: '修改时间' })
        ];
      var listHead = UI.el('div', { className: 'local-pick-head' }, headCells);
      var list = UI.el('div', { className: 'local-pick-list', tabindex: '0' });
      var nameInput = null;
      var nameRow = null;
      if (mode === 'save') {
        nameInput = UI.el('input', { className: 'input local-pick-name mono', type: 'text', spellcheck: 'false', value: opts.defaultName ? sanitizeLocalFileName(opts.defaultName) : '', placeholder: '输入文件名' });
        nameRow = UI.el('div', { className: 'local-pick-namebar' }, [
          UI.el('span', { className: 'local-pick-name-label', text: '文件名' }),
          nameInput
        ]);
      }
      var cancelBtn = UI.el('button', { className: 'btn', type: 'button', text: '取消' });
      var okLabel = isUpload ? '上传所选' : (opts.confirmText || (mode === 'save' ? '保存' : '选择此文件夹'));
      var okBtn = UI.el('button', { className: 'btn btn-primary', type: 'button', text: okLabel, disabled: isUpload });
      var bodyChildren = [pathbar, shortcuts];
      if (nameRow) bodyChildren.push(nameRow);
      bodyChildren.push(listHead, list);
      var body = UI.el('div', { className: 'local-pick' + (isUpload ? '' : ' local-pick-no-check') }, bodyChildren);

      function updateUi() {
        if (isUpload) {
          var count = selected.size;
          okBtn.disabled = count === 0;
          okBtn.textContent = count > 0 ? '上传所选 (' + count + ')' : '上传所选';
          selectAll.disabled = loading || !entries.length;
          var all = entries.length > 0 && entries.every(function (e) { return selected.has(e.path); });
          selectAll.checked = all;
          selectAll.indeterminate = !all && entries.some(function (e) { return selected.has(e.path); });
        } else {
          okBtn.disabled = loading || !!loadErr || !current;
        }
        upBtn.disabled = loading || !parent;
        refreshBtn.disabled = loading;
        if (nameInput) nameInput.disabled = loading;
      }

      function renderShortcuts() {
        shortcuts.innerHTML = '';
        var items = buildLocalShortcutItems(roots);
        items.forEach(function (s) {
          var b = UI.el('button', {
            className: 'local-pick-chip' + (s.recent ? ' is-recent' : ''),
            type: 'button',
            text: s.name,
            title: s.recent ? ('最近使用：' + s.path) : s.path
          });
          b.addEventListener('click', function () { load(s.path); });
          shortcuts.appendChild(b);
        });
        shortcuts.classList.toggle('hidden', items.length === 0);
      }

      function renderList() {
        list.innerHTML = '';
        pathInput.value = current || '';
        if (loading) {
          list.appendChild(UI.el('div', { className: 'file-empty', text: '正在读取本地目录…' }));
          updateUi();
          return;
        }
        if (loadErr) {
          list.appendChild(UI.el('div', { className: 'file-empty', text: loadErr }));
          updateUi();
          return;
        }
        if (!entries.length) {
          list.appendChild(UI.el('div', { className: 'file-empty', text: '空目录' }));
          updateUi();
          return;
        }
        var frag = document.createDocumentFragment();
        entries.forEach(function (item) {
          if (!isUpload) {
            var fileRow = UI.el('div', {
              className: 'local-pick-row' + (item.isDir ? ' is-dir' : ' is-file'),
              dataset: { path: item.path }
            });
            var fileIcon = UI.el('span', { className: 'ficon ' + (item.isSymlink ? 'ficon-link' : (item.isDir ? 'ficon-dir' : 'ficon-file')) });
            fileRow.appendChild(UI.el('span', { className: 'cell-name' }, [fileIcon, UI.el('span', { className: 'file-name', text: item.name, title: item.path })]));
            fileRow.appendChild(UI.el('span', { className: 'cell-size', text: item.isDir ? '—' : fmtSize(item.size) }));
            fileRow.appendChild(UI.el('span', { className: 'cell-mtime', text: UI.fmtTime(item.mtime) }));
            frag.appendChild(fileRow);
            return;
          }
          var on = selected.has(item.path);
          var row = UI.el('div', {
            className: 'local-pick-row' + (item.isDir ? ' is-dir' : '') + (on ? ' selected' : ''),
            dataset: { path: item.path }
          });
          var check = UI.el('input', { type: 'checkbox', className: 'local-pick-check', checked: on, title: '选择“' + item.name + '”' });
          row.appendChild(UI.el('span', { className: 'cell-chk' }, [check]));
          var icon = UI.el('span', { className: 'ficon ' + (item.isSymlink ? 'ficon-link' : (item.isDir ? 'ficon-dir' : 'ficon-file')) });
          row.appendChild(UI.el('span', { className: 'cell-name' }, [icon, UI.el('span', { className: 'file-name', text: item.name, title: item.path })]));
          row.appendChild(UI.el('span', { className: 'cell-size', text: item.isDir ? '—' : fmtSize(item.size) }));
          row.appendChild(UI.el('span', { className: 'cell-mtime', text: UI.fmtTime(item.mtime) }));
          frag.appendChild(row);
        });
        list.appendChild(frag);
        updateUi();
      }

      async function load(dir) {
        var my = ++token;
        loading = true;
        loadErr = '';
        renderList();
        var res;
        try {
          res = await window.hterm.invoke('local:list', { path: dir || '', showHidden: true });
        } catch (e) {
          res = { ok: false, error: { message: (e && e.message) || '读取本地目录失败' } };
        }
        if (my !== token) return;
        loading = false;
        if (!res || !res.ok) {
          var home = localHome();
          if (home && dir && dir !== home) { current = home; load(home); return; }
          loadErr = (res && res.error && res.error.message) || '读取本地目录失败';
          renderList();
          return;
        }
        var d = res.data || {};
        current = d.path || dir || '';
        parent = d.parent || null;
        roots = Array.isArray(d.roots) ? d.roots : [];
        entries = Array.isArray(d.entries) ? d.entries : [];
        selected.clear();
        if (window.App && isUpload) window.App.lastUploadDir = current;
        renderShortcuts();
        renderList();
      }

      function submit() {
        if (isUpload) {
          if (!selected.size) return;
          settled = true;
          var paths = Array.from(selected);
          var dirToRemember = current;
          if (window.App) window.App.lastUploadDir = dirToRemember;
          m.close();
          rememberLocalPath(dirToRemember, 'upload').then(function () { resolve(paths); });
          return;
        }
        if (loading || loadErr || !current) return;
        var result;
        if (mode === 'save') {
          var name = nameInput ? nameInput.value.trim() : '';
          if (!isValidLocalFileName(name)) {
            UI.toast('请输入有效的文件名', 'error');
            if (nameInput) nameInput.focus();
            return;
          }
          result = { dir: current, name: name };
        } else {
          result = { dir: current };
        }
        settled = true;
        if (window.App) window.App.lastDownloadDir = current;
        m.close();
        rememberLocalPath(current, 'download').then(function () { resolve(result); });
      }

      cancelBtn.addEventListener('click', function () { m.close(); });
      okBtn.addEventListener('click', submit);
      upBtn.addEventListener('click', function () { if (parent) load(parent); });
      refreshBtn.addEventListener('click', function () { load(current); });
      pathInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          var v = pathInput.value.trim();
          if (v) load(v);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          pathInput.value = current || '';
        }
      });
      if (nameInput) {
        nameInput.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); submit(); }
        });
      }
      if (isUpload) {
        selectAll.addEventListener('change', function () {
          if (selectAll.checked) entries.forEach(function (e2) { selected.add(e2.path); });
          else selected.clear();
          renderList();
        });
        list.addEventListener('change', function (e) {
          if (!e.target.classList || !e.target.classList.contains('local-pick-check')) return;
          var row = e.target.closest ? e.target.closest('.local-pick-row') : null;
          if (!row) return;
          if (e.target.checked) selected.add(row.dataset.path);
          else selected.delete(row.dataset.path);
          row.classList.toggle('selected', e.target.checked);
          updateUi();
        });
      }
      list.addEventListener('click', function (e) {
        if (isUpload && e.target.closest && (e.target.closest('.cell-chk') || e.target.closest('.local-pick-check'))) return;
        var row = e.target.closest ? e.target.closest('.local-pick-row') : null;
        if (!row) return;
        var item = localEntry(entries, row.dataset.path);
        if (!item) return;
        if (!isUpload) {
          if (item.isDir) load(item.path);
          return;
        }
        if (item.isDir) { load(item.path); return; }
        if (selected.has(item.path)) selected.delete(item.path);
        else selected.add(item.path);
        var cb = row.querySelector('.local-pick-check');
        if (cb) cb.checked = selected.has(item.path);
        row.classList.toggle('selected', selected.has(item.path));
        updateUi();
      });

      var title = opts.title || (isUpload ? ('上传到 ' + (opts.targetDir || '/')) : (mode === 'save' ? '选择保存位置' : '选择本地文件夹'));
      m = UI.showModal({
        title: title,
        content: body,
        footer: [cancelBtn, okBtn],
        className: 'modal-local-pick',
        onClose: function () {
          if (!settled) resolve(null);
        }
      });
      load(current);
    });
  }

  function pickLocalSources(targetDir) {
    var app = window.App || {};
    return openLocalPicker({
      mode: 'upload',
      title: '上传到 ' + (targetDir || '/'),
      startDir: app.lastUploadDir || localHome()
    });
  }

  // ==================== 右键菜单 ====================

  function closeMenu() {
    if (!activeMenu) return;
    var m = activeMenu;
    activeMenu = null;
    if (m.cleanup) m.cleanup();
    if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
  }

  function openMenu(items, x, y) {
    closeMenu();
    var menuEl = UI.el('div', { className: 'conn-menu sftp-menu', role: 'menu' });
    menuEl.addEventListener('contextmenu', function (ev) { ev.preventDefault(); });
    items.forEach(function (it) {
      if (!it) return;
      if (it.sep) {
        menuEl.appendChild(UI.el('div', { className: 'conn-menu-sep' }));
        return;
      }
      var btn = UI.el('button', { className: 'conn-menu-item', type: 'button', role: 'menuitem', disabled: !!it.disabled }, [
        UI.el('span', { className: 'conn-menu-icon', text: it.icon || '' }),
        UI.el('span', { text: it.label })
      ]);
      btn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closeMenu();
        if (!it.disabled && it.action) it.action();
      });
      menuEl.appendChild(btn);
    });
    document.body.appendChild(menuEl);
    var rect = menuEl.getBoundingClientRect();
    var left = Math.max(4, Math.min(x, window.innerWidth - rect.width - 4));
    var top = Math.max(4, Math.min(y, window.innerHeight - rect.height - 4));
    menuEl.style.left = left + 'px';
    menuEl.style.top = top + 'px';

    function onDocDown(ev) {
      if (menuEl.contains(ev.target)) return;
      closeMenu();
    }
    function onKey(ev) {
      if (ev.key === 'Escape') closeMenu();
    }
    function onScroll(ev) {
      if (menuEl.contains(ev.target)) return;
      closeMenu();
    }
    document.addEventListener('mousedown', onDocDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', closeMenu);
    window.addEventListener('resize', closeMenu);
    activeMenu = {
      el: menuEl,
      cleanup: function () {
        document.removeEventListener('mousedown', onDocDown, true);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('blur', closeMenu);
        window.removeEventListener('resize', closeMenu);
      }
    };
  }

  function SftpTabs(app) {
    this.app = app;
    this.tabs = new Map();
    this.container = document.getElementById('sftp-container');
    this._refreshTimer = null;
  }

  SftpTabs.prototype._connectionNeedsVault = function (c) {
    if (!c) return false;
    if (c.inVault || c.requiresVault) return true;
    var app = this.app;
    return !!(c.id && app && typeof app.connectionNeedsVaultById === 'function' && app.connectionNeedsVaultById(c.id));
  };

  SftpTabs.prototype._tabNeedsVault = function (tab) {
    if (!tab) return false;
    if (tab.requiresVault) return true;
    if (this._connectionNeedsVault(tab.connection)) return true;
    var app = this.app;
    if (app && typeof app.connectionNeedsVaultById === 'function') {
      if (tab.connectionId && app.connectionNeedsVaultById(tab.connectionId)) return true;
      if (tab.remoteConnectionId && app.connectionNeedsVaultById(tab.remoteConnectionId)) return true;
    }
    if (tab.jump && (tab.jump.requiresVault || (tab.jump.connectionId && app && typeof app.connectionNeedsVaultById === 'function' && app.connectionNeedsVaultById(tab.jump.connectionId)))) return true;
    return false;
  };

  SftpTabs.prototype._isTabVaultLocked = function (tab) {
    var app = this.app;
    return !!(app && app.vaultStatus && app.vaultStatus.vaultLocked && this._tabNeedsVault(tab));
  };

  SftpTabs.prototype._notifyVaultLocked = function () {
    UI.toast('保险箱已锁定，请先解锁后再操作远程文件', 'info', 2400);
  };

  SftpTabs.prototype._blockIfVaultLocked = function (tab) {
    if (!this._isTabVaultLocked(tab)) return false;
    this._notifyVaultLocked();
    return true;
  };

  SftpTabs.prototype._newPaneState = function () {
    return {
      path: '', parent: null, entries: [], selected: new Set(),
      loading: false, loadToken: 0
    };
  };

  SftpTabs.prototype.open = function (connection, sessionId, remotePath) {
    var baseTitle = (connection.name || connection.host) + ' · 文件';
    var tab = this.app.addTab({
      type: 'sftp', title: baseTitle, icon: '⇅',
      hostTail: this.app.hostTail(connection.host),
      tooltip: baseTitle + ' · ' + connection.username + '@' + connection.host + ':' + connection.port,
      connectionId: connection.id, status: 'connecting'
    });
    tab.connection = connection;
    tab.sessionId = sessionId || '';
    tab.sftpId = null;
    tab.online = false;
    tab.connecting = false;
    tab.disposed = false;
    tab.embedded = false;
    tab.prevRemotePath = remotePath || '';
    tab.remoteHome = '';
    tab.paneStates = { remote: this._newPaneState() };
    tab.panes = {};
    this._buildView(tab);
    this.tabs.set(tab.id, tab);
    this.app.activateTab(tab.id);
    this._bindEvents(tab);
    this._attemptConnect(tab, null);
    return tab;
  };

  // 在终端标签下方嵌入文件传输面板（不新开标签页）
  // options: { connectionId, jump, targetKey, onHome }；jump 非空表示经原会话转发到嵌套 SSH 目标
  SftpTabs.prototype.createEmbedded = function (connection, sessionId, remotePath, hostEl, onClose, options) {
    options = options || {};
    embedCounter++;
    var connId = options.connectionId !== undefined ? options.connectionId : ((connection && connection.id) || '');
    var tab = {
      id: 'sftp-embed-' + Date.now().toString(36) + '-' + embedCounter,
      embedded: true,
      onClose: typeof onClose === 'function' ? onClose : null,
      connection: connection,
      connectionId: connId,
      remoteConnectionId: connId,
      sessionId: sessionId || '',
      jump: options.jump || null,
      targetKey: options.targetKey || '',
      onHome: typeof options.onHome === 'function' ? options.onHome : null,
      onSessionReady: typeof options.onSessionReady === 'function' ? options.onSessionReady : null,
      requiresVault: !!options.requiresVault ||
        !!(connection && (connection.inVault || connection.requiresVault)) ||
        !!(this.app && typeof this.app.connectionNeedsVaultById === 'function' && connId && this.app.connectionNeedsVaultById(connId)),
      sftpId: null,
      online: false,
      connecting: false,
      disposed: false,
      status: 'connecting',
      _onlineWaiters: [],
      prevRemotePath: remotePath || '',
      remoteHome: '',
      paneStates: { remote: this._newPaneState() },
      panes: {}
    };
    this._buildEmbeddedView(tab, hostEl);
    this.tabs.set(tab.id, tab);
    this._bindEvents(tab);
    this._attemptConnect(tab, null);
    return tab;
  };

  SftpTabs.prototype._buildEmbeddedView = function (tab, hostEl) {
    var offline = UI.el('div', { className: 'sftp-offline hidden' });
    this._buildPane(tab);
    var panes = UI.el('div', { className: 'sftp-panes sftp-panes-single' }, [tab.panes.remote.el]);
    var view = UI.el('section', { className: 'view-sftp sftp-embedded' }, [offline, panes]);
    tab.offlineEl = offline;
    tab.viewEl = view;
    hostEl.appendChild(view);
  };

  SftpTabs.prototype._buildPane = function (tab) {
    var pathInput = UI.el('input', { className: 'input path-input hidden', type: 'text', spellcheck: 'false', placeholder: '输入远程路径' });
    var pathCrumbs = UI.el('div', { className: 'path-crumbs', tabindex: '0', title: '点击路径进入对应目录，双击可输入路径' });
    var pathBox = UI.el('div', { className: 'path-box' }, [pathCrumbs, pathInput]);
    var upBtn = UI.el('button', { className: 'icon-btn', type: 'button', title: '上级目录', text: '↑' });
    var refreshBtn = UI.el('button', { className: 'icon-btn', type: 'button', title: '刷新', text: '⟳' });
    var goBtn = UI.el('button', { className: 'btn btn-sm', type: 'button', title: '输入远程路径并前往', text: '前往' });
    var pathbar = UI.el('div', { className: 'pathbar' }, [upBtn, refreshBtn, pathBox, goBtn]);
    var downloadSelBtn = UI.el('button', { className: 'btn btn-ghost btn-sm sftp-download-sel-btn', type: 'button', disabled: true, text: '下载所选', title: '勾选文件或文件夹后可多选下载' });
    var selectAll = UI.el('input', { type: 'checkbox', className: 'select-all-check', title: '全选/取消全选当前目录' });
    var head = UI.el('div', { className: 'file-head' }, [
      UI.el('span', { className: 'cell-chk' }, [selectAll]),
      UI.el('span', { text: '名称' }),
      UI.el('span', { text: '大小' }),
      UI.el('span', { text: '修改时间' }),
      UI.el('span', { text: '操作' })
    ]);
    var list = UI.el('div', { className: 'file-list', tabindex: '0' });
    var closeBtn = UI.el('button', { className: 'btn btn-ghost btn-sm sftp-close-btn', type: 'button', text: '关闭', title: tab.embedded ? '关闭下方的文件传输面板' : '关闭文件传输标签页' });
    var connPort = parseInt(tab.connection.port, 10) || 22;
    var connAddr = tab.connection.username + '@' + tab.connection.host + (connPort !== 22 ? ':' + connPort : '');
    var subTitle = tab.jump
      ? ('经连接“' + (tab.connection.viaLabel || '原 SSH 会话') + '”转发到 ' + tab.connection.username + '@' + tab.connection.host + ':' + tab.connection.port)
      : '';
    var pane = UI.el('div', { className: 'sftp-pane pane-remote', dataset: { pane: 'remote' } }, [
      UI.el('div', { className: 'sftp-pane-head' }, [
        UI.el('div', { className: 'sftp-pane-title', text: '远程文件' }),
        UI.el('div', { className: 'sftp-pane-sub', text: connAddr, title: subTitle }),
        UI.el('span', {
          className: 'sftp-pane-via' + (tab.jump ? '' : ' hidden'),
          text: tab.jump ? ('经 ' + (tab.connection.viaLabel || '原会话') + ' 转发') : '',
          title: subTitle
        }),
        downloadSelBtn,
        closeBtn
      ]),
      pathbar, head, list
    ]);
    tab.panes.remote = {
      el: pane, pathInput: pathInput, pathCrumbs: pathCrumbs, pathBox: pathBox, editingPath: false, crumbTimer: null,
      upBtn: upBtn, refreshBtn: refreshBtn, goBtn: goBtn,
      downloadSelBtn: downloadSelBtn, selectAll: selectAll, closeBtn: closeBtn, list: list
    };
  };

  SftpTabs.prototype._buildView = function (tab) {
    var offline = UI.el('div', { className: 'sftp-offline hidden' });
    this._buildPane(tab);
    var panes = UI.el('div', { className: 'sftp-panes sftp-panes-single' }, [tab.panes.remote.el]);
    var view = UI.el('section', { className: 'view view-sftp hidden', dataset: { tabId: tab.id } }, [offline, panes]);
    tab.offlineEl = offline;
    tab.viewEl = view;
    this.container.appendChild(view);
  };

  SftpTabs.prototype._setPathEditing = function (tab, editing) {
    var p = tab.panes.remote;
    var st = tab.paneStates.remote;
    if (!p) return;
    editing = !!editing && tab.online;
    p.editingPath = editing;
    if (editing) {
      p.pathInput.value = st.path || '';
      p.pathCrumbs.classList.add('hidden');
      p.pathInput.classList.remove('hidden');
      try { p.pathInput.focus(); p.pathInput.select(); } catch (e) {}
    } else {
      p.pathInput.classList.add('hidden');
      p.pathCrumbs.classList.remove('hidden');
    }
  };

  SftpTabs.prototype._bindEvents = function (tab) {
    var self = this;
    var p = tab.panes.remote;
    var st = tab.paneStates.remote;
    p.upBtn.addEventListener('click', function () {
      if (!st.parent) return;
      self._setPathEditing(tab, false);
      self._navigate(tab, st.parent);
    });
    p.refreshBtn.addEventListener('click', function () {
      self._setPathEditing(tab, false);
      self._navigate(tab, st.path);
    });
    p.goBtn.addEventListener('click', function () {
      if (!tab.online) return;
      if (!p.editingPath) { self._setPathEditing(tab, true); return; }
      var value = p.pathInput.value;
      self._setPathEditing(tab, false);
      self._goPath(tab, value);
    });
    p.pathInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        var value = p.pathInput.value;
        self._setPathEditing(tab, false);
        self._goPath(tab, value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        self._setPathEditing(tab, false);
      }
    });
    // 单击路径片段稍后进入对应目录；双击路径进入输入模式，避免双击时被单击导航打断
    p.pathCrumbs.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.path-crumb') : null;
      if (!btn || !btn.dataset.path) return;
      if (e.detail >= 2) {
        if (p.crumbTimer) { clearTimeout(p.crumbTimer); p.crumbTimer = null; }
        return;
      }
      var target = btn.dataset.path;
      if (p.crumbTimer) clearTimeout(p.crumbTimer);
      p.crumbTimer = setTimeout(function () {
        p.crumbTimer = null;
        if (tab.disposed || !tab.online) return;
        self._setPathEditing(tab, false);
        self._navigate(tab, target);
      }, 200);
    });
    p.pathCrumbs.addEventListener('dblclick', function (e) {
      if (!tab.online) return;
      e.preventDefault();
      if (p.crumbTimer) { clearTimeout(p.crumbTimer); p.crumbTimer = null; }
      self._setPathEditing(tab, true);
    });
    p.downloadSelBtn.addEventListener('click', function () { self._downloadSelected(tab); });
    p.selectAll.addEventListener('change', function () {
      var entries = self._visibleEntries(tab);
      var existing = new Set(st.entries.map(function (e) { return e.path; }));
      Array.from(st.selected).forEach(function (sp) { if (!existing.has(sp)) st.selected.delete(sp); });
      entries.forEach(function (e) {
        if (p.selectAll.checked) st.selected.add(e.path);
        else st.selected.delete(e.path);
      });
      self._renderPane(tab);
    });
    p.closeBtn.addEventListener('click', function () {
      if (tab.disposed) return;
      if (tab.onClose) {
        try { tab.onClose(); } catch (e) {}
      } else {
        self.close(tab);
      }
    });
    p.list.addEventListener('click', function (e) {
      var actionBtn = e.target.closest ? e.target.closest('[data-row-action]') : null;
      if (actionBtn) {
        e.preventDefault();
        e.stopPropagation();
        var actionRow = actionBtn.closest('.file-row');
        if (!actionRow) return;
        if (actionBtn.dataset.rowAction === 'rename') self._rename(tab, actionRow.dataset.path);
        return;
      }
      if (e.target.closest && (e.target.closest('.cell-chk') || e.target.closest('.row-check'))) return;
      var row = e.target.closest ? e.target.closest('.file-row') : null;
      if (!row) return;
      var item = self._findEntry(st, row.dataset.path);
      if (!item) return;
      if (item.isDir) {
        self._setPathEditing(tab, false);
        self._navigate(tab, item.path);
        return;
      }
      self._toggleSelected(tab, item.path);
    });
    p.list.addEventListener('change', function (e) {
      if (!e.target.classList || !e.target.classList.contains('row-check')) return;
      var row = e.target.closest('.file-row');
      if (!row) return;
      if (e.target.checked) st.selected.add(row.dataset.path);
      else st.selected.delete(row.dataset.path);
      row.classList.toggle('selected', st.selected.has(row.dataset.path));
      self._updateSelectionUi(tab);
    });
    p.list.addEventListener('dblclick', function (e) {
      if (e.target.closest && (e.target.closest('.cell-chk') || e.target.closest('.row-check') || e.target.closest('[data-row-action]'))) return;
      var row = e.target.closest ? e.target.closest('.file-row') : null;
      if (!row) return;
      var item = self._findEntry(st, row.dataset.path);
      if (!item) return;
      if (item.isFile) self._downloadItem(tab, item);
    });
    p.list.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      var row = e.target.closest ? e.target.closest('.file-row') : null;
      var item = row ? self._findEntry(st, row.dataset.path) : null;
      if (item) {
        if (st.selected.size > 0 && !st.selected.has(item.path)) {
          st.selected.clear();
          self._renderPane(tab);
        }
        self._openRowMenu(tab, item, e.clientX, e.clientY);
      } else {
        self._openBlankMenu(tab, e.clientX, e.clientY);
      }
    });
    // 从系统文件管理器拖入文件/文件夹即可上传到当前远程目录
    p.el.addEventListener('dragover', function (e) {
      if (!tab.online) return;
      var types = e.dataTransfer ? Array.from(e.dataTransfer.types || []) : [];
      if (types.indexOf('Files') < 0) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = 'copy'; } catch (err) {}
      p.el.classList.add('drag-over');
    });
    p.el.addEventListener('dragleave', function (e) {
      if (!p.el.contains(e.relatedTarget)) p.el.classList.remove('drag-over');
    });
    p.el.addEventListener('drop', function (e) {
      p.el.classList.remove('drag-over');
      if (!tab.online) return;
      e.preventDefault();
      if (self._blockIfVaultLocked(tab)) return;
      var files = e.dataTransfer && e.dataTransfer.files;
      var paths = [];
      if (files) {
        for (var i = 0; i < files.length; i++) {
          var fp = files[i].path;
          if (fp) paths.push(fp);
        }
      }
      if (!paths.length) { UI.toast('无法获取拖入文件的本地路径', 'error'); return; }
      self._addTransfer(tab, {
        type: 'upload', sources: paths,
        targetDir: st.path || tab.remoteHome || '/'
      });
    });
  };

  SftpTabs.prototype._openBlankMenu = function (tab, x, y) {
    var self = this;
    var online = !!tab.online;
    var st = tab.paneStates.remote;
    var targetDir = st.path || tab.remoteHome || '/';
    var items = [];
    if (st.selected.size > 0) {
      items.push({ icon: '↓', label: '下载所选 (' + st.selected.size + ')…', disabled: !online, action: function () { self._downloadSelected(tab); } });
      items.push({ sep: true });
    }
    items.push({ icon: '↑', label: '上传…', disabled: !online, action: function () { self._pickUpload(tab, targetDir); } });
    openMenu(items, x, y);
  };

  SftpTabs.prototype._openRowMenu = function (tab, item, x, y) {
    var self = this;
    var st = tab.paneStates.remote;
    var multiSelected = st.selected.has(item.path) && st.selected.size > 1;
    var items = [];
    if (item.isDir) {
      items.push({ icon: '↑', label: '上传到此文件夹…', action: function () { self._pickUpload(tab, item.path); } });
      if (multiSelected) items.push({ icon: '↓', label: '下载所选 (' + st.selected.size + ')…', action: function () { self._downloadSelected(tab); } });
      else items.push({ icon: '↓', label: '下载文件夹…', action: function () { self._downloadItem(tab, item); } });
    } else if (item.isFile) {
      var parentDir = rDirname(item.path);
      items.push({ icon: '↑', label: '上传到同文件夹…', action: function () { self._pickUpload(tab, parentDir); } });
      if (multiSelected) items.push({ icon: '↓', label: '下载所选 (' + st.selected.size + ')…', action: function () { self._downloadSelected(tab); } });
      else items.push({ icon: '↓', label: '下载…', action: function () { self._downloadItem(tab, item); } });
    }
    if (!items.length) return;
    openMenu(items, x, y);
  };

  SftpTabs.prototype._pickUpload = async function (tab, targetDir) {
    if (tab.disposed) return;
    if (this._blockIfVaultLocked(tab)) return;
    if (!tab.online) { UI.toast('远程连接尚未就绪', 'info'); return; }
    var dir = targetDir || tab.paneStates.remote.path || tab.remoteHome || '/';
    var paths = await pickLocalSources(dir);
    if (tab.disposed || !paths || !paths.length) return;
    this._addTransfer(tab, { type: 'upload', sources: paths, targetDir: dir });
  };

  SftpTabs.prototype._downloadItem = async function (tab, item) {
    if (tab.disposed || !item) return;
    if (this._blockIfVaultLocked(tab)) return;
    if (!tab.online) { UI.toast('远程连接尚未就绪', 'info'); return; }
    if (item.isSymlink) { UI.toast('符号链接暂不支持下载', 'info'); return; }
    var app = window.App || {};
    var startDir = app.lastDownloadDir || localHome();
    if (item.isDir) {
      var res = await openLocalPicker({
        mode: 'folder',
        title: '选择保存“' + item.name + '”的本地文件夹',
        startDir: startDir,
        confirmText: '下载到此处'
      });
      if (tab.disposed) return;
      var dir = res && res.dir;
      if (!dir) return;
      this._addTransfer(tab, { type: 'download', sources: [item.path], targetDir: dir });
      return;
    }
    if (!item.isFile) { UI.toast('该文件类型暂不支持下载', 'info'); return; }
    var saved = await openLocalPicker({
      mode: 'save',
      title: '下载文件',
      startDir: startDir,
      defaultName: item.name,
      confirmText: '保存'
    });
    if (tab.disposed) return;
    if (!saved || !saved.dir) return;
    this._addTransfer(tab, {
      type: 'download', sources: [item.path], targetDir: saved.dir, targetName: saved.name
    });
  };

  SftpTabs.prototype._addTransfer = function (tab, payload) {
    if (tab.disposed) return;
    if (this._blockIfVaultLocked(tab)) return;
    if (!tab.online) { UI.toast('远程连接尚未就绪', 'info'); return; }
    var connId = tab.remoteConnectionId !== undefined
      ? tab.remoteConnectionId
      : (tab.connectionId !== undefined ? tab.connectionId : ((tab.connection && tab.connection.id) || ''));
    var params = Object.assign({
      connectionId: connId,
      sessionId: tab.sessionId,
      originSftpId: tab.sftpId
    }, payload, { conflictPolicy: 'ask' });
    if (tab.jump) params.jump = Object.assign({}, tab.jump);
    window.hterm.invoke('transfer:add', params).then(function (res) {
      if (!res || !res.ok) {
        UI.toast((res && res.error && res.error.message) || '创建传输任务失败', 'error');
        return;
      }
      if (window.App && window.App.onTransferAdded) window.App.onTransferAdded(res.data);
    }).catch(function (e) {
      UI.toast('创建传输任务失败: ' + ((e && e.message) || e), 'error');
    });
  };

  SftpTabs.prototype._findEntry = function (st, p) {
    for (var i = 0; i < st.entries.length; i++) if (st.entries[i].path === p) return st.entries[i];
    return null;
  };

  SftpTabs.prototype._visibleEntries = function (tab) {
    return tab.paneStates.remote.entries.slice();
  };

  SftpTabs.prototype._toggleSelected = function (tab, itemPath) {
    var st = tab.paneStates.remote;
    var p = tab.panes.remote;
    if (!p) return;
    if (st.selected.has(itemPath)) st.selected.delete(itemPath);
    else st.selected.add(itemPath);
    var rows = p.list.querySelectorAll('.file-row');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].dataset.path !== itemPath) continue;
      var on = st.selected.has(itemPath);
      rows[i].classList.toggle('selected', on);
      var cb = rows[i].querySelector('.row-check');
      if (cb) cb.checked = on;
    }
    this._updateSelectionUi(tab);
  };

  SftpTabs.prototype._updateSelectionUi = function (tab) {
    var st = tab.paneStates.remote;
    var p = tab.panes.remote;
    if (!p || !p.downloadSelBtn) return;
    var online = !!tab.online;
    var busy = !online || !!st.loading;
    var entries = online ? this._visibleEntries(tab) : [];
    var count = st.selected.size;
    p.downloadSelBtn.disabled = busy || count === 0;
    p.downloadSelBtn.textContent = count > 0 ? '下载所选 (' + count + ')' : '下载所选';
    p.downloadSelBtn.title = count > 0
      ? ('选择本地保存文件夹并下载选中的 ' + count + ' 项')
      : '勾选文件或文件夹后可多选下载';
    if (p.selectAll) {
      p.selectAll.disabled = busy;
      var allSel = entries.length > 0 && entries.every(function (x) { return st.selected.has(x.path); });
      p.selectAll.checked = allSel;
      p.selectAll.indeterminate = !allSel && entries.some(function (x) { return st.selected.has(x.path); });
    }
  };

  SftpTabs.prototype._downloadSelected = async function (tab) {
    if (tab.disposed) return;
    if (this._blockIfVaultLocked(tab)) return;
    if (!tab.online) { UI.toast('远程连接尚未就绪', 'info'); return; }
    var st = tab.paneStates.remote;
    var paths = this._visibleEntries(tab).filter(function (e) { return st.selected.has(e.path); }).map(function (e) { return e.path; });
    if (!paths.length) { UI.toast('请先勾选或点击选择要下载的文件或文件夹', 'info'); return; }
    var app = window.App || {};
    var res = await openLocalPicker({
      mode: 'folder',
      title: '选择保存所选项目的本地文件夹',
      startDir: app.lastDownloadDir || localHome(),
      confirmText: '下载到此处'
    });
    if (tab.disposed) return;
    var dir = res && res.dir;
    if (!dir) return;
    this._addTransfer(tab, { type: 'download', sources: paths, targetDir: dir });
    st.selected.clear();
    this._renderPane(tab);
  };

  SftpTabs.prototype._renderCrumbs = function (tab) {
    var self = this;
    var p = tab.panes.remote;
    var st = tab.paneStates.remote;
    p.pathCrumbs.innerHTML = '';
    var full = st.path || '';
    var items = [];
    if (full.charAt(0) === '/') {
      items.push({ label: '/', path: '/' });
      var parts = full.split('/').filter(Boolean);
      var cur = '';
      parts.forEach(function (part) {
        cur += '/' + part;
        items.push({ label: part, path: cur });
      });
    } else if (full) {
      items.push({ label: full, path: full });
    } else {
      items.push({ label: '未连接', path: '' });
    }
    items.forEach(function (it, idx) {
      if (idx > 1) p.pathCrumbs.appendChild(UI.el('span', { className: 'path-sep', text: '/' }));
      p.pathCrumbs.appendChild(UI.el('button', {
        className: 'path-crumb' + (idx === items.length - 1 ? ' current' : ''),
        type: 'button', text: it.label, dataset: { path: it.path || '' },
        title: it.path ? ('进入 ' + it.path + '（双击可输入路径）') : ''
      }));
    });
  };

  SftpTabs.prototype._renderPane = function (tab) {
    var st = tab.paneStates.remote;
    var p = tab.panes.remote;
    var off = !tab.online;
    if (!p.editingPath) {
      p.pathInput.value = st.path || '';
      p.pathInput.classList.add('hidden');
      p.pathCrumbs.classList.remove('hidden');
      this._renderCrumbs(tab);
    }
    p.upBtn.disabled = off || !st.parent;
    p.pathInput.disabled = off;
    p.goBtn.disabled = off;
    p.refreshBtn.disabled = off;
    p.pathBox.classList.toggle('disabled', off);
    p.list.innerHTML = '';

    if (!tab.online) {
      p.list.appendChild(UI.el('div', {
        className: 'file-empty',
        text: tab.connecting ? '正在连接远程主机…' : '远程连接不可用，请重新连接'
      }));
      this._updateSelectionUi(tab);
      return;
    }
    if (st.loading) {
      p.list.appendChild(UI.el('div', { className: 'file-empty', text: '正在加载…' }));
      this._updateSelectionUi(tab);
      return;
    }
    var entries = this._visibleEntries(tab);
    var valid = new Set(entries.map(function (e) { return e.path; }));
    Array.from(st.selected).forEach(function (sp) { if (!valid.has(sp)) st.selected.delete(sp); });
    if (!entries.length) {
      p.list.appendChild(UI.el('div', { className: 'file-empty', text: '空目录' }));
    }
    var frag = document.createDocumentFragment();
    entries.forEach(function (item) {
      var selected = st.selected.has(item.path);
      var row = UI.el('div', {
        className: 'file-row' + (item.isDir ? ' is-dir' : '') + (selected ? ' selected' : ''),
        dataset: { path: item.path }
      });
      var check = UI.el('input', { type: 'checkbox', className: 'row-check', checked: selected, title: '选择“' + item.name + '”' });
      row.appendChild(UI.el('span', { className: 'cell-chk' }, [check]));
      var icon = UI.el('span', { className: 'ficon ' + (item.isSymlink ? 'ficon-link' : (item.isDir ? 'ficon-dir' : 'ficon-file')) });
      var nameWrap = UI.el('span', { className: 'cell-name' }, [icon, UI.el('span', { className: 'file-name', text: item.name, title: item.name })]);
      if (item.isSymlink) nameWrap.appendChild(UI.el('span', { className: 'badge badge-muted', text: '链接' }));
      row.appendChild(nameWrap);
      row.appendChild(UI.el('span', { className: 'cell-size', text: item.isDir ? '—' : fmtSize(item.size) }));
      row.appendChild(UI.el('span', { className: 'cell-mtime', text: UI.fmtTime(item.mtime) }));
      row.appendChild(UI.el('span', { className: 'cell-actions' }, [
        UI.el('button', { className: 'row-action', type: 'button', text: '重命名', title: '重命名', dataset: { rowAction: 'rename' } })
      ]));
      frag.appendChild(row);
    });
    p.list.appendChild(frag);
    this._updateSelectionUi(tab);
  };

  SftpTabs.prototype._goPath = function (tab, value) {
    var v = String(value || '').trim();
    if (v === '~') v = tab.remoteHome || v;
    if (!v) v = tab.remoteHome || '.';
    if (v !== tab.paneStates.remote.path) this._navigate(tab, v);
  };

  // 等待嵌入面板完成连接、目标定位和远程目录初始化
  SftpTabs.prototype._flushOnlineWaiters = function (tab, result) {
    var list = tab && tab._onlineWaiters;
    if (!list || !list.length) return;
    tab._onlineWaiters = [];
    list.forEach(function (w) {
      clearTimeout(w.timer);
      try { w.resolve(result); } catch (e) {}
    });
  };

  SftpTabs.prototype.waitOnline = function (tab, timeoutMs) {
    if (!tab || tab.disposed) return Promise.resolve(null);
    if (tab.online) return Promise.resolve(tab);
    if (tab.status === 'error' || tab.status === 'closed') return Promise.resolve(null);
    return new Promise(function (resolve) {
      var w = { resolve: resolve, timer: null };
      w.timer = setTimeout(function () {
        var list = tab && tab._onlineWaiters;
        if (!list) return;
        var idx = list.indexOf(w);
        if (idx >= 0) list.splice(idx, 1);
        resolve(null);
      }, timeoutMs || 120000);
      tab._onlineWaiters = tab._onlineWaiters || [];
      tab._onlineWaiters.push(w);
    });
  };

  // 外部（例如终端工具栏再次点击“文件传输”）同步到指定远程目录
  SftpTabs.prototype.syncPath = function (tab, remotePath) {
    if (!tab || tab.disposed || !tab.online) return;
    this._setPathEditing(tab, false);
    var target = remotePath || tab.remoteHome || tab.paneStates.remote.path || '.';
    this._navigate(tab, target);
  };

  SftpTabs.prototype._navigate = async function (tab, path, opts) {
    if (tab.disposed || !tab.online) return false;
    if (this._isTabVaultLocked(tab)) {
      if (opts && opts.quiet) return false;
      var app = this.app;
      if (opts && opts.unlockRetry) { this._notifyVaultLocked(); return false; }
      if (!app || typeof app.ensureVaultUnlocked !== 'function') { this._notifyVaultLocked(); return false; }
      var unlocked = await app.ensureVaultUnlocked();
      if (!unlocked || tab.disposed || this._isTabVaultLocked(tab)) return false;
      return await this._navigate(tab, path, Object.assign({}, opts || {}, { unlockRetry: true }));
    }
    var st = tab.paneStates.remote;
    var p = tab.panes.remote;
    this._setPathEditing(tab, false);
    var token = ++st.loadToken;
    st.loading = true;
    this._renderPane(tab);
    var res;
    try {
      res = await window.hterm.invoke('sftp:list', { sftpId: tab.sftpId, path: path || '.' });
    } catch (e) {
      res = { ok: false, error: { message: (e && e.message) || '读取目录失败' } };
    }
    if (tab.disposed) return false;
    if (token !== st.loadToken) return null;
    st.loading = false;
    if (!res || !res.ok) {
      if (!opts || !opts.quiet) UI.toast((res && res.error && res.error.message) || '读取目录失败', 'error');
      p.pathInput.value = st.path || '';
      this._renderPane(tab);
      return false;
    }
    var d = res.data || {};
    var prevPath = st.path;
    st.path = d.path || path;
    st.parent = st.path === '/' ? null : rDirname(st.path);
    st.entries = Array.isArray(d.entries) ? d.entries : [];
    if (prevPath !== st.path) st.selected.clear();
    this._renderPane(tab);
    return true;
  };

  SftpTabs.prototype._rename = async function (tab, itemPath) {
    if (tab.disposed || !tab.online) return;
    if (this._blockIfVaultLocked(tab)) return;
    var st = tab.paneStates.remote;
    var item = this._findEntry(st, itemPath);
    if (!item) return;
    var name = await UI.promptDialog({
      title: '重命名',
      label: '新名称',
      value: item.name,
      confirmText: '重命名',
      validate: function (v) {
        if (!v.trim()) return '名称不能为空';
        if (/[\\/]/.test(v)) return '名称不能包含斜杠';
        if (v.trim() === '.' || v.trim() === '..') return '名称不合法';
        return '';
      }
    });
    if (name === null || tab.disposed || name.trim() === item.name) return;
    var res;
    try {
      res = await window.hterm.invoke('sftp:rename', { sftpId: tab.sftpId, path: item.path, name: name.trim() });
    } catch (e) {
      res = { ok: false, error: { message: (e && e.message) || '重命名失败' } };
    }
    if (tab.disposed) return;
    if (!res || !res.ok) { UI.toast((res && res.error && res.error.message) || '重命名失败', 'error'); return; }
    UI.toast('已重命名', 'success');
    this._navigate(tab, st.path);
  };

  SftpTabs.prototype._showOffline = function (tab, message) {
    tab.offlineEl.innerHTML = '';
    var self = this;
    tab.offlineEl.appendChild(UI.el('span', { className: 'offline-text', text: message }));
    tab.offlineEl.appendChild(UI.el('button', { className: 'btn btn-sm btn-primary', type: 'button', text: '重新连接', onclick: function () { self.reconnect(tab); } }));
    tab.offlineEl.classList.remove('hidden');
  };

  SftpTabs.prototype._hideOffline = function (tab) {
    tab.offlineEl.classList.add('hidden');
  };

  SftpTabs.prototype._setStatus = function (tab, status) {
    tab.status = status;
    this.app.refreshTabStatus(tab);
    if (this.app && typeof this.app.updateTabbarTransfer === 'function') this.app.updateTabbarTransfer();
  };

  SftpTabs.prototype._attemptConnect = async function (tab, initialSecret) {
    if (tab.disposed || tab.connecting) return;
    tab.connecting = true;
    tab._refreshAfterUnlock = false;
    tab.online = false;
    tab.paneStates.remote.selected.clear();
    this._setStatus(tab, 'connecting');
    this._showOffline(tab, '正在连接 SFTP…');
    this._renderPane(tab);
    var secret = initialSecret ? Object.assign({}, initialSecret) : null;
    var maxAttempts = (this.app && typeof this.app.maxConnectAttempts === 'function')
      ? this.app.maxConnectAttempts(tab.connection)
      : 5;
    try {
      for (var attempt = 0; attempt < maxAttempts; attempt++) {
        if (tab.disposed) return;
        var res;
        try {
          var openParams;
          if (tab.jump) {
            openParams = { jump: tab.jump, sessionId: tab.sessionId || '', secret: secret };
          } else {
            openParams = { connectionId: tab.connectionId !== undefined ? tab.connectionId : tab.connection.id, sessionId: tab.sessionId, secret: secret };
          }
          res = await window.hterm.invoke('sftp:open', openParams);
        } catch (e) {
          res = { ok: false, error: { code: 'UNKNOWN', message: (e && e.message) || '连接失败', details: {} } };
        }
        if (tab.disposed) {
          if (res.ok && res.data) window.hterm.invoke('sftp:close', { sftpId: res.data.sftpId }).catch(function () {});
          return;
        }
        if (!res.ok) {
          var patch = await this.app.handleConnectFailure(res.error, tab.connection);
          if (tab.disposed) return;
          if (!patch) {
            this._failConnect(tab, res.error.message || '连接失败');
            return;
          }
          if (patch.retry) continue;
          if (patch.secret) { secret = this.app.mergeSecretPatch(secret, patch.secret); continue; }
          this._failConnect(tab, res.error.message || '连接失败');
          return;
        }
        tab.sftpId = res.data.sftpId;
        tab.sessionId = res.data.sessionId;
        if (res.data.connectionId !== undefined) tab.remoteConnectionId = res.data.connectionId;
        tab.online = true;
        tab.connecting = false;
        this._hideOffline(tab);
        this._setStatus(tab, 'connected');
        if (typeof tab.onSessionReady === 'function') {
          try { await tab.onSessionReady(res.data.sessionId, res.data.connectionId); } catch (e) {}
          if (tab.disposed) return;
        }
        await this._initRemote(tab);
        if (tab.disposed) return;
        this._flushOnlineWaiters(tab, tab);
        return;
      }
      this._failConnect(tab, '认证重试次数过多，已停止连接');
    } finally {
      tab.connecting = false;
    }
  };

  SftpTabs.prototype._failConnect = function (tab, message) {
    tab.online = false;
    this._flushOnlineWaiters(tab, null);
    this._setStatus(tab, 'error');
    tab.paneStates.remote.entries = [];
    tab.paneStates.remote.selected.clear();
    this._showOffline(tab, 'SFTP 连接失败：' + message);
    this._renderPane(tab);
  };

  SftpTabs.prototype._initRemote = async function (tab) {
    try {
      var homeRes = await window.hterm.invoke('sftp:realpath', { sftpId: tab.sftpId, path: '.' });
      if (tab.disposed) return;
      if (homeRes.ok && homeRes.data) tab.remoteHome = homeRes.data;
    } catch (e) {}
    var home = tab.remoteHome || '.';
    if (tab.onHome) { try { tab.onHome(tab.remoteHome || ''); } catch (e) {} }
    var target = tab.prevRemotePath || home;
    var ok = await this._navigate(tab, target, { quiet: true });
    if (tab.disposed) return;
    if (ok === false && target !== home) {
      // 路径可能来自符号链接或非规范写法，先解析真实路径再重试一次
      var resolved = '';
      try {
        var realRes = await window.hterm.invoke('sftp:realpath', { sftpId: tab.sftpId, path: target });
        if (tab.disposed) return;
        if (realRes && realRes.ok && realRes.data && realRes.data !== target) resolved = realRes.data;
      } catch (e) {}
      if (resolved) {
        var retryOk = await this._navigate(tab, resolved, { quiet: true });
        if (tab.disposed) return;
        if (retryOk === true) {
          tab.prevRemotePath = resolved;
          return;
        }
      }
      UI.toast('远程目录不可用，已打开主目录：' + target, 'info');
      tab.prevRemotePath = home;
      await this._navigate(tab, home, { quiet: true });
    }
  };

  SftpTabs.prototype.reconnect = function (tab) {
    if (!tab || tab.disposed || tab.connecting) return;
    tab.prevRemotePath = tab.paneStates.remote.path || tab.prevRemotePath;
    if (tab.sftpId) {
      try { window.hterm.invoke('sftp:close', { sftpId: tab.sftpId }).catch(function () {}); } catch (e) {}
    }
    tab.sftpId = null;
    tab.sessionId = '';
    if (tab.connectionId !== undefined) tab.remoteConnectionId = tab.connectionId;
    tab.remoteHome = '';
    tab.online = false;
    tab.paneStates.remote.entries = [];
    tab.paneStates.remote.selected.clear();
    this._attemptConnect(tab, null);
  };

  SftpTabs.prototype.close = function (tab) {
    if (!tab || tab.disposed) return;
    closeMenu();
    tab.disposed = true;
    this._flushOnlineWaiters(tab, null);
    this.tabs.delete(tab.id);
    if (tab.sftpId) {
      window.hterm.invoke('sftp:close', { sftpId: tab.sftpId }).catch(function () {});
      tab.sftpId = null;
    }
    if (tab.viewEl && tab.viewEl.parentNode) tab.viewEl.parentNode.removeChild(tab.viewEl);
    if (!tab.embedded) this.app.removeTab(tab);
  };

  SftpTabs.prototype.handleClosed = function (payload) {
    var tab = null;
    this.tabs.forEach(function (t) { if (t.sftpId === payload.sftpId) tab = t; });
    if (!tab || tab.disposed) return;
    this._flushOnlineWaiters(tab, null);
    tab.sftpId = null;
    tab.online = false;
    tab.connecting = false;
    tab.paneStates.remote.entries = [];
    tab.paneStates.remote.selected.clear();
    this._setStatus(tab, 'closed');
    this._showOffline(tab, 'SFTP 会话已关闭');
    this._renderPane(tab);
  };

  SftpTabs.prototype.handleSessionClosed = function (sessionId) {
    // 连接断开时主进程会发送 sftp:closed，此处仅作为兜底提示，不立即清空，避免与正常通道关闭竞争
  };

  SftpTabs.prototype.onActivated = function (tab) {
    if (tab && tab.online && !tab.paneStates.remote.loading) {
      // 激活时保持现状，用户可手动刷新
    }
  };

  SftpTabs.prototype.refreshAll = function () {
    var self = this;
    clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(function () {
      self.tabs.forEach(function (tab) {
        if (tab.disposed) return;
        var r = tab.paneStates.remote;
        if (self._isTabVaultLocked(tab)) {
          if (tab.online && r.path) tab._refreshAfterUnlock = true;
          return;
        }
        if (tab.online && r.path) self._navigate(tab, r.path);
      });
    }, 250);
  };

  SftpTabs.prototype.refreshVaultLockState = function () {
    var self = this;
    this.tabs.forEach(function (tab) {
      if (tab.disposed || !tab._refreshAfterUnlock) return;
      if (self._isTabVaultLocked(tab)) return;
      tab._refreshAfterUnlock = false;
      var r = tab.paneStates.remote;
      if (tab.online && r.path) self._navigate(tab, r.path, { quiet: true });
    });
  };

  SftpTabs.prototype.disposeAll = function () {
    closeMenu();
    Array.from(this.tabs.values()).forEach(function (tab) {
      tab.disposed = true;
      if (tab.sftpId) {
        try { window.hterm.invoke('sftp:close', { sftpId: tab.sftpId }).catch(function () {}); } catch (e) {}
        tab.sftpId = null;
      }
      if (tab.viewEl && tab.viewEl.parentNode) tab.viewEl.parentNode.removeChild(tab.viewEl);
    });
    this.tabs.clear();
  };

  window.SftpTabs = SftpTabs;
})();
