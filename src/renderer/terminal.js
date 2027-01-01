'use strict';

(function () {
  var UI = window.UI;

  // 启动时不加载 xterm.js 及其样式，首次打开终端标签时再按需加载
  var xtermLoadPromise = null;
  function hasXterm() {
    return typeof window.Terminal === 'function' && window.FitAddon && typeof window.FitAddon.FitAddon === 'function';
  }
  function loadScriptOnce(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = false;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('加载终端组件失败：' + src)); };
      document.head.appendChild(s);
    });
  }
  function ensureXtermLoaded() {
    if (hasXterm()) return Promise.resolve();
    if (xtermLoadPromise) return xtermLoadPromise;
    if (!document.getElementById('xterm-css')) {
      var link = document.createElement('link');
      link.id = 'xterm-css';
      link.rel = 'stylesheet';
      link.href = 'lib/xterm/xterm.css';
      document.head.appendChild(link);
    }
    xtermLoadPromise = loadScriptOnce('lib/xterm/xterm.js')
      .then(function () { return loadScriptOnce('lib/xterm/addon-fit.js'); })
      .then(function () { return true; })
      .catch(function (err) {
        xtermLoadPromise = null;
        throw err;
      });
    return xtermLoadPromise;
  }

  var TERMINAL_THEMES = {
    dark: {
      // One Dark 风格柔和深色：避免过暗背景 + 过亮前景的高对比刺激
      background: '#282c34', foreground: '#c5ccd6', cursor: '#61afef', cursorAccent: '#282c34',
      selectionBackground: 'rgba(97, 175, 239, 0.28)',
      black: '#20242c', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef',
      magenta: '#c678dd', cyan: '#56b6c2', white: '#c5ccd6',
      brightBlack: '#7f8a9b', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b',
      brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#e6ebf2'
    },
    light: {
      background: '#f8fafc', foreground: '#1f2d45', cursor: '#0f9f8f', cursorAccent: '#f8fafc',
      selectionBackground: 'rgba(15, 159, 143, 0.24)',
      black: '#1e293b', red: '#c81e1e', green: '#15803d', yellow: '#a16207', blue: '#1d4ed8',
      magenta: '#7e22ce', cyan: '#0e7490', white: '#475569',
      brightBlack: '#64748b', brightRed: '#991b1b', brightGreen: '#166534', brightYellow: '#854d0e',
      brightBlue: '#1e40af', brightMagenta: '#6b21a8', brightCyan: '#155e75', brightWhite: '#0f172a'
    }
  };

  function terminalTheme(name) {
    var src = TERMINAL_THEMES[name === 'light' ? 'light' : 'dark'];
    var out = {};
    Object.keys(src).forEach(function (k) { out[k] = src[k]; });
    return out;
  }

  function parseOsc7(data) {
    var s = String(data || '').trim();
    if (!s) return '';
    var rest = '';
    if (s.indexOf('file://') === 0) {
      rest = s.slice(7);
      if (rest.charAt(0) !== '/') {
        var slash = rest.indexOf('/');
        if (slash < 0) return '';
        rest = rest.slice(slash);
      }
    } else if (s.charAt(0) === '/') {
      rest = s;
    } else {
      return '';
    }
    var out = rest;
    try { out = decodeURIComponent(rest); } catch (e) {}
    if (/[\x00-\x1f]/.test(out)) return '';
    return out;
  }

  function normalizePosix(p) {
    var s = String(p || '');
    if (!s) return '';
    var abs = s.charAt(0) === '/';
    var parts = s.split('/');
    var out = [];
    parts.forEach(function (seg) {
      if (!seg || seg === '.') return;
      if (seg === '..') {
        if (out.length && out[out.length - 1] !== '..') out.pop();
        else if (!abs) out.push('..');
      } else out.push(seg);
    });
    if (abs) return '/' + out.join('/');
    return out.join('/') || '.';
  }

  // ==================== 终端右键菜单 ====================

  var activeTermMenu = null;

  function closeTermMenu() {
    if (!activeTermMenu) return;
    var m = activeTermMenu;
    activeTermMenu = null;
    document.removeEventListener('mousedown', m.onDocDown, true);
    document.removeEventListener('keydown', m.onKey, true);
    document.removeEventListener('scroll', m.onScroll, true);
    window.removeEventListener('blur', closeTermMenu);
    window.removeEventListener('resize', closeTermMenu);
    if (m.el && m.el.parentNode) m.el.parentNode.removeChild(m.el);
  }

  function openTermMenu(items, x, y) {
    closeTermMenu();
    var menuEl = UI.el('div', { className: 'conn-menu term-menu', role: 'menu' });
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
        closeTermMenu();
        if (!it.disabled && it.action) it.action();
      });
      menuEl.appendChild(btn);
    });
    document.body.appendChild(menuEl);
    var rect = menuEl.getBoundingClientRect();
    var vw = window.innerWidth, vh = window.innerHeight;
    var left = x, top = y;
    if (left + rect.width > vw - 8) left = left - rect.width;
    if (top + rect.height > vh - 8) top = top - rect.height;
    left = Math.max(8, Math.min(left, vw - rect.width - 8));
    top = Math.max(8, Math.min(top, vh - rect.height - 8));
    menuEl.style.left = Math.round(left) + 'px';
    menuEl.style.top = Math.round(top) + 'px';
    function onDocDown(ev) {
      if (menuEl.contains(ev.target)) return;
      closeTermMenu();
    }
    function onKey(ev) {
      if (ev.key === 'Escape') { ev.stopPropagation(); closeTermMenu(); }
    }
    function onScroll(ev) {
      if (menuEl.contains(ev.target)) return;
      closeTermMenu();
    }
    var state = { el: menuEl, onDocDown: onDocDown, onKey: onKey, onScroll: onScroll };
    activeTermMenu = state;
    setTimeout(function () {
      if (activeTermMenu !== state) return;
      document.addEventListener('mousedown', onDocDown, true);
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('scroll', onScroll, true);
      window.addEventListener('blur', closeTermMenu);
      window.addEventListener('resize', closeTermMenu);
      var first = menuEl.querySelector('.conn-menu-item:not(:disabled)');
      if (first) { try { first.focus(); } catch (e) {} }
    }, 0);
  }

  function TerminalTabs(app) {
    this.app = app;
    this.tabs = new Map();
    this.container = document.getElementById('terminal-container');
  }

  TerminalTabs.prototype.open = function (connection, options) {
    options = options || {};
    var self = this;
    var baseTitle = connection.name || (connection.username + '@' + connection.host);
    var tab = this.app.addTab({
      type: 'term', title: baseTitle,
      icon: '>_', connectionId: connection.id, status: 'connecting',
      hostTail: this.app.hostTail(connection.host),
      tooltip: baseTitle + ' · ' + connection.username + '@' + connection.host + ':' + connection.port
    });
    tab.connection = connection;
    tab.termId = null;
    tab.sessionId = '';
    tab.attempt = 0;
    tab.disposed = false;
    tab.connecting = false;
    tab.remoteHome = '';
    tab.cwd = '';
    tab._sftp = null;
    tab.sshStack = [];
    tab.baseTarget = null;
    tab.activeTarget = null;
    tab.pendingTransfer = options.openTransfer ? { remotePath: options.remotePath || '' } : null;
    tab._stateGen = 0;
    tab._probePromise = null;
    tab._probePending = false;

    var view = UI.el('section', { className: 'view view-term hidden', dataset: { tabId: tab.id } });
    var host = UI.el('div', { className: 'term-host' });
    var overlay = UI.el('div', { className: 'term-overlay hidden' });
    var lockText = UI.el('span', {
      className: 'term-lock-text',
      title: '已打开的 SSH/SFTP 会话继续保留，终端历史不会丢失；解锁后可原地继续输入。',
      text: '保险箱已锁定，输入已暂停；会话与终端历史已保留，解锁后可继续。'
    });
    var lockBtn = UI.el('button', { className: 'btn btn-primary btn-sm term-lock-unlock', type: 'button', text: '解锁' });
    lockBtn.addEventListener('click', function () {
      var app = self.app;
      if (!app || typeof app.ensureVaultUnlocked !== 'function') return;
      app.ensureVaultUnlocked().then(function (ok) {
        if (!ok || tab.disposed) return;
        self.refreshVaultLockState();
        if (tab.termId) { try { tab.term.focus(); } catch (e) {} }
      });
    });
    var lockBanner = UI.el('div', { className: 'term-lock-banner hidden', role: 'status' }, [
      UI.el('span', { className: 'term-lock-icon', text: '锁', 'aria-hidden': 'true' }),
      lockText,
      lockBtn
    ]);
    var wrap = UI.el('div', { className: 'term-wrap' }, [host, overlay, lockBanner]);
    var transferPane = UI.el('div', { className: 'term-sftp hidden' });
    var body = UI.el('div', { className: 'term-body' }, [wrap, transferPane]);
    view.appendChild(body);
    this.container.appendChild(view);
    tab.viewEl = view;
    tab.termBodyEl = body;
    tab.termHost = host;
    tab.overlay = overlay;
    tab.termWrapEl = wrap;
    tab.lockBanner = lockBanner;
    tab.transferPaneEl = transferPane;
    tab.baseTarget = this._makeBaseTarget(tab);
    tab.activeTarget = tab.baseTarget;
    this.tabs.set(tab.id, tab);
    if (hasXterm()) {
      this._createTerminal(tab);
      this.app.activateTab(tab.id);
      this._attemptOpen(tab, null);
    } else {
      this.app.activateTab(tab.id);
      this._loadXtermFor(tab);
    }
    return tab;
  };

  TerminalTabs.prototype._loadXtermFor = function (tab) {
    var self = this;
    if (tab.disposed || tab._loadingXterm) return;
    tab._loadingXterm = true;
    ensureXtermLoaded().then(function () {
      tab._loadingXterm = false;
      if (tab.disposed) return;
      if (!tab.term) self._createTerminal(tab);
      self.fitTab(tab);
      self._attemptOpen(tab, null);
    }, function (err) {
      tab._loadingXterm = false;
      if (tab.disposed) return;
      self._fail(tab, { message: (err && err.message) || '加载终端组件失败' });
    });
  };

  TerminalTabs.prototype._connectionNeedsVault = function (c) {
    if (!c) return false;
    if (c.inVault || c.requiresVault) return true;
    var app = this.app;
    return !!(c.id && app && typeof app.connectionNeedsVaultById === 'function' && app.connectionNeedsVaultById(c.id));
  };

  TerminalTabs.prototype._targetNeedsVault = function (target) {
    if (!target) return false;
    return !!(target.requiresVault || this._connectionNeedsVault(target.connection));
  };

  TerminalTabs.prototype._tabNeedsVault = function (tab) {
    if (!tab) return false;
    if (this._connectionNeedsVault(tab.connection)) return true;
    if (this._targetNeedsVault(tab.baseTarget)) return true;
    if (this._targetNeedsVault(tab.activeTarget)) return true;
    var stack = tab.sshStack || [];
    for (var i = 0; i < stack.length; i++) {
      if (this._targetNeedsVault(stack[i])) return true;
    }
    return !!(tab._sftp && tab._sftp.requiresVault);
  };

  TerminalTabs.prototype._isVaultLocked = function () {
    var app = this.app;
    return !!(app && app.vaultStatus && app.vaultStatus.vaultLocked);
  };

  TerminalTabs.prototype._isTabVaultLocked = function (tab) {
    return !!(this._isVaultLocked() && this._tabNeedsVault(tab));
  };

  TerminalTabs.prototype._notifyLockedInput = function (tab) {
    var now = Date.now();
    if (tab && tab._lockInputNoticeAt && now - tab._lockInputNoticeAt < 1500) return;
    if (tab) tab._lockInputNoticeAt = now;
    UI.toast('保险箱已锁定，请先解锁后再输入', 'info', 2000);
  };

  TerminalTabs.prototype._refreshTabVaultLockBanner = function (tab) {
    if (!tab || tab.disposed || !tab.lockBanner) return;
    var show = !!(tab.termId && this._isTabVaultLocked(tab));
    if (tab._lockBannerShown === show) return;
    tab._lockBannerShown = show;
    tab.lockBanner.classList.toggle('hidden', !show);
    if (tab.termWrapEl) tab.termWrapEl.classList.toggle('has-lock-banner', show);
    this.fitTab(tab);
  };

  TerminalTabs.prototype.refreshVaultLockState = function () {
    var self = this;
    this.tabs.forEach(function (tab) { self._refreshTabVaultLockBanner(tab); });
  };

  TerminalTabs.prototype._makeBaseTarget = function (tab) {
    var c = tab.connection || {};
    var label = c.name || ((c.username || '') + '@' + (c.host || ''));
    return {
      nested: false,
      key: 'base:' + (c.id || ((c.username || '') + '@' + (c.host || '') + ':' + (c.port || 22))),
      connectionId: c.id || '',
      host: c.host || '',
      port: parseInt(c.port, 10) || 22,
      username: c.username || '',
      name: label,
      connection: c,
      requiresVault: this._connectionNeedsVault(c),
      jump: null
    };
  };

  TerminalTabs.prototype._currentTarget = function (tab) {
    if (!tab.activeTarget) tab.activeTarget = tab.baseTarget || this._makeBaseTarget(tab);
    return tab.activeTarget;
  };

  TerminalTabs.prototype._findSavedTarget = function (host, port, username) {
    var list = (window.App && window.App.connections) || [];
    var normHost = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    var normPort = parseInt(port, 10) || 22;
    var matches = list.filter(function (c) {
      var h = String(c.host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
      return h === normHost && (parseInt(c.port, 10) || 22) === normPort;
    });
    if (!matches.length) return null;
    var exact = null;
    matches.forEach(function (c) {
      if (!exact && String(c.username || '').trim() === String(username || '').trim()) exact = c;
    });
    return exact || matches[0];
  };

  TerminalTabs.prototype._makeNestedTarget = function (tab, parent, info, parentSessionId, depth) {
    var host = String(info.host || '').trim().replace(/^\[|\]$/g, '');
    var port = parseInt(info.port, 10) || 22;
    var username = String(info.username || parent.username || tab.connection.username || '').trim();
    if (!host || !username || !parentSessionId) return null;
    var saved = this._findSavedTarget(host, port, username);
    var savedId = saved ? (saved.id || '') : '';
    var base = tab.connection || {};
    var baseLabel = base.name || ((base.username || '') + '@' + (base.host || ''));
    var viaLabel = parent.nested ? ((parent.connection && parent.connection.name) || (parent.username + '@' + parent.host)) : baseLabel;
    var requiresVault = this._targetNeedsVault(parent) || !!(saved && this._connectionNeedsVault(saved));
    var pseudo = {
      id: savedId,
      name: (saved && saved.name) || (username + '@' + host),
      host: host,
      port: port,
      username: username,
      authType: saved ? (saved.authType || 'password') : 'agent',
      nested: true,
      allowPasswordRetry: true,
      viaLabel: viaLabel,
      requiresVault: requiresVault
    };
    var jump = {
      sessionId: parentSessionId,
      connectionId: savedId,
      host: host,
      port: port,
      username: username,
      requiresVault: requiresVault
    };
    return {
      nested: true,
      depth: depth,
      parentKey: parent.key,
      key: 'nested:' + parent.key + '>' + host.toLowerCase() + ':' + port + ':' + username + ':' + savedId,
      connectionId: savedId,
      host: host,
      port: port,
      username: username,
      name: username + '@' + host,
      connection: pseudo,
      requiresVault: requiresVault,
      jump: jump,
      detectionStartMs: info.startMs || 0,
      resolvedBy: info.resolvedBy || '',
      proxyJump: info.proxyJump || '',
      controlSessionId: '',
      controlHoldId: '',
      controlState: 'idle',
      controlError: '',
      _controlSeq: 0,
      cwd: '',
      remoteHome: ''
    };
  };

  TerminalTabs.prototype._sameNestedTarget = function (node, parent, info) {
    if (!node || !parent) return false;
    if (node.parentKey !== parent.key) return false;
    return node.host.toLowerCase() === String(info.host || '').trim().replace(/^\[|\]$/g, '').toLowerCase() &&
      node.port === (parseInt(info.port, 10) || 22) &&
      node.username === String(info.username || '').trim();
  };

  TerminalTabs.prototype._activateTarget = function (tab, next) {
    var old = tab.activeTarget;
    if (old) {
      old.cwd = tab.cwd;
      old.remoteHome = tab.remoteHome;
    }
    tab.activeTarget = next;
    tab.cwd = next.cwd || '';
    tab.remoteHome = next.remoteHome || '';
  };

  TerminalTabs.prototype._applyTargetUi = function (tab) {
    var target = this._currentTarget(tab);
    var base = tab.connection || {};
    var baseLabel = base.name || ((base.username || '') + '@' + (base.host || ''));
    var stack = tab.sshStack || [];
    if (target.nested && stack.length) {
      var chain = [baseLabel];
      stack.forEach(function (t) { chain.push(t.name + (t.port !== 22 ? ':' + t.port : '')); });
      tab.title = chain.join(' → ');
      tab.hostTail = (window.App && typeof window.App.hostTail === 'function') ? window.App.hostTail(target.host) : tab.hostTail;
      var hops = [baseLabel + '（' + base.username + '@' + base.host + ':' + base.port + '）'];
      stack.forEach(function (t) { hops.push(t.name + ':' + t.port); });
      tab.tooltip = '当前 SSH 层次：' + hops.join(' → ') + '（自动识别，文件传输跟随最内层目标）';
    } else {
      tab.title = baseLabel;
      tab.hostTail = (window.App && typeof window.App.hostTail === 'function') ? window.App.hostTail(base.host) : '';
      tab.tooltip = baseLabel + ' · ' + base.username + '@' + base.host + ':' + base.port;
    }
    if (window.App && typeof window.App.refreshTabDisplay === 'function') window.App.refreshTabDisplay(tab);
    this._updateTransferMenu(tab);
    this._refreshTabVaultLockBanner(tab);
  };

  TerminalTabs.prototype._releaseNodeControl = function (tab, node) {
    if (!node) return;
    node._controlSeq = (node._controlSeq || 0) + 1;
    var sessionId = node.controlSessionId;
    var holdId = node.controlHoldId;
    node.controlSessionId = '';
    node.controlHoldId = '';
    node.controlState = 'idle';
    if (sessionId && holdId) {
      window.hterm.invoke('ssh:session-release', { sessionId: sessionId, holdId: holdId }).catch(function () {});
    }
  };

  TerminalTabs.prototype._resetTargetState = function (tab) {
    tab._stateGen = (tab._stateGen || 0) + 1;
    tab._probePromise = null;
    tab._probePending = false;
    (tab.sshStack || []).forEach(function (node) {
      node._controlSeq = (node._controlSeq || 0) + 1;
      if (node.controlSessionId && node.controlHoldId) {
        window.hterm.invoke('ssh:session-release', { sessionId: node.controlSessionId, holdId: node.controlHoldId }).catch(function () {});
      }
      node.controlSessionId = '';
      node.controlHoldId = '';
      node.controlState = 'idle';
    });
    tab.sshStack = [];
    if (!tab.baseTarget) tab.baseTarget = this._makeBaseTarget(tab);
    tab.baseTarget.cwd = '';
    tab.baseTarget.remoteHome = '';
    tab.activeTarget = tab.baseTarget;
    tab.cwd = '';
    tab.remoteHome = '';
    this._applyTargetUi(tab);
  };

  TerminalTabs.prototype._truncateTargets = function (tab, depth, gen) {
    if (!tab.sshStack || tab.sshStack.length <= depth) return;
    if (gen !== undefined && tab._stateGen !== gen) return;
    var oldActive = this._currentTarget(tab);
    var removed = tab.sshStack.splice(depth);
    var self = this;
    removed.forEach(function (node) { self._releaseNodeControl(tab, node); });
    var next = tab.sshStack.length ? tab.sshStack[tab.sshStack.length - 1] : (tab.baseTarget || this._makeBaseTarget(tab));
    this._activateTarget(tab, next);
    this._onTargetChanged(tab, oldActive, next, 'leave');
  };

  TerminalTabs.prototype._onTargetChanged = function (tab, from, to, direction) {
    var changed = !from || !to || from.key !== to.key;
    if (changed && tab._sftp) this._closeTransfer(tab);
    this._applyTargetUi(tab);
    if (!changed) return;
    var base = tab.connection || {};
    var baseLabel = base.name || ((base.username || '') + '@' + (base.host || ''));
    var label = to.nested ? (to.username + '@' + to.host + ':' + to.port) : (baseLabel + '（' + base.username + '@' + base.host + ':' + base.port + '）');
    if (direction === 'enter') {
      var prefix = to.depth > 1 ? '已识别当前最内层 SSH 目标 ' : '已识别当前嵌套 SSH 目标 ';
      UI.toast(prefix + label + '，文件传输将跟随该主机', 'info', 3600);
    } else {
      UI.toast('当前已在嵌套 SSH 之外，文件传输将使用 ' + label, 'info', 3200);
    }
  };

  TerminalTabs.prototype._runProbeChain = function (tab) {
    var self = this;
    if (tab._probePromise) {
      tab._probePending = true;
      return tab._probePromise;
    }
    if (tab.disposed || !tab.sessionId || tab.status !== 'connected') return Promise.resolve();
    var gen = tab._stateGen;
    var run = this._reconcileTargets(tab, gen).catch(function () {}).then(function () {
      if (tab._probePromise === run) tab._probePromise = null;
      if (tab._probePending) {
        tab._probePending = false;
        if (!tab.disposed && tab._stateGen === gen && tab.sessionId && tab.status === 'connected') {
          return self._runProbeChain(tab);
        }
      }
    });
    tab._probePromise = run;
    return run;
  };

  TerminalTabs.prototype._reconcileTargets = async function (tab, gen) {
    var depth = 0;
    while (true) {
      if (tab.disposed || tab.status !== 'connected' || !tab.sessionId || tab._stateGen !== gen) return;
      var sessionId = '';
      var mode = 'base';
      var startHintMs = 0;
      var parentControlSession = '';
      if (depth > 0) {
        var parentNode = tab.sshStack[depth - 1];
        if (!parentNode || parentNode.controlState !== 'ready' || !parentNode.controlSessionId) return;
        sessionId = parentNode.controlSessionId;
        mode = 'nested';
        startHintMs = parentNode.detectionStartMs || 0;
        parentControlSession = sessionId;
      } else {
        sessionId = tab.sessionId;
      }
      var res = null;
      try {
        res = await window.hterm.invoke('ssh:probe-state', {
          sessionId: sessionId, mode: mode, startHintMs: startHintMs
        });
      } catch (e) {
        res = null;
      }
      if (tab.disposed || tab.status !== 'connected' || tab._stateGen !== gen || !tab.sessionId) return;
      if (depth > 0) {
        var checkParent = tab.sshStack[depth - 1];
        if (!checkParent || checkParent.controlState !== 'ready' || checkParent.controlSessionId !== parentControlSession) return;
      }
      if (!res || !res.ok) {
        if (depth > 0) {
          var failedParent = tab.sshStack[depth - 1];
          var code = res && res.error && res.error.code;
          if (failedParent && (code === 'SESSION_CLOSED' || code === 'SESSION_MISMATCH')) {
            this._releaseNodeControl(tab, failedParent);
            this._truncateTargets(tab, depth, gen);
          }
        }
        return;
      }
      var info = res.data || {};
      // 用远程 Shell 的真实工作目录校准本地 cd 跟踪，避免 Tab 补全、行编辑等导致路径偏差
      var targetNode = depth === 0 ? (tab.baseTarget || this._makeBaseTarget(tab)) : tab.sshStack[depth - 1];
      if (targetNode && typeof info.cwd === 'string' && info.cwd.charAt(0) === '/' && !/[\x00-\x1f\x7f]/.test(info.cwd)) {
        if (targetNode.cwd !== info.cwd) {
          targetNode.cwd = info.cwd;
          if (this._currentTarget(tab) === targetNode) tab.cwd = targetNode.cwd;
          this._updateTransferMenu(tab);
        }
      }
      if (!info.supported) return;
      var ssh = info.ssh || null;
      if (!ssh) {
        if (tab.sshStack.length > depth) this._truncateTargets(tab, depth, gen);
        return;
      }
      var parent = depth === 0 ? (tab.baseTarget || this._makeBaseTarget(tab)) : tab.sshStack[depth - 1];
      var parentSessionId = depth === 0 ? tab.sessionId : parent.controlSessionId;
      if (!parent || !parentSessionId) return;
      var existing = tab.sshStack[depth];
      if (existing && this._sameNestedTarget(existing, parent, ssh)) {
        existing.detectionStartMs = ssh.startMs || existing.detectionStartMs;
        existing.resolvedBy = ssh.resolvedBy || existing.resolvedBy;
        existing.proxyJump = ssh.proxyJump || existing.proxyJump;
        if (existing.controlState === 'idle') this._ensureControl(tab, existing, gen);
        if (existing.controlState !== 'ready' || !existing.controlSessionId) return;
        depth++;
        continue;
      }
      if (tab.sshStack.length > depth) this._truncateTargets(tab, depth, gen);
      var node = this._makeNestedTarget(tab, parent, ssh, parentSessionId, depth);
      if (!node) return;
      var oldActive = this._currentTarget(tab);
      tab.sshStack.push(node);
      this._activateTarget(tab, node);
      this._onTargetChanged(tab, oldActive, node, 'enter');
      this._ensureControl(tab, node, gen);
      return;
    }
  };

  TerminalTabs.prototype._ensureControl = function (tab, node, gen) {
    if (!node || tab.disposed) return;
    if (node.controlState === 'opening' || node.controlState === 'ready' || node.controlState === 'adopting') return;
    var seq = (node._controlSeq || 0) + 1;
    node._controlSeq = seq;
    node.controlState = 'opening';
    node.controlError = '';
    window.hterm.invoke('ssh:control-open', { jump: Object.assign({}, node.jump) }).then(function (res) {
      var data = res && res.ok ? (res.data || {}) : null;
      var alive = !tab.disposed && tab._stateGen === gen && tab.status === 'connected' &&
        tab.sshStack.indexOf(node) >= 0 && node._controlSeq === seq;
      if (!data) {
        if (!alive) return;
        node.controlState = 'deferred';
        node.controlError = (res && res.error && res.error.message) || '后台检测连接未建立';
        return;
      }
      if (!alive) {
        if (data.sessionId && data.holdId) {
          window.hterm.invoke('ssh:session-release', { sessionId: data.sessionId, holdId: data.holdId }).catch(function () {});
        }
        return;
      }
      node.controlSessionId = data.sessionId || '';
      node.controlHoldId = data.holdId || '';
      node.controlState = node.controlSessionId ? 'ready' : 'deferred';
    }).catch(function () {
      if (node._controlSeq !== seq) return;
      if (tab.disposed || tab._stateGen !== gen || tab.sshStack.indexOf(node) < 0) return;
      node.controlState = 'deferred';
      node.controlError = '后台检测连接失败';
    });
  };

  TerminalTabs.prototype._adoptControl = async function (tab, node, sessionId, gen) {
    if (!node || !sessionId || tab.disposed) return false;
    if (node.controlSessionId === sessionId && node.controlState === 'ready' && node.controlHoldId) return true;
    if (node.controlSessionId === sessionId) {
      // 已有同会话但尚未持有：继续向下执行 retain
      node._controlSeq = (node._controlSeq || 0) + 1;
      node.controlState = 'adopting';
    } else {
      if (node.controlSessionId && node.controlHoldId) {
        window.hterm.invoke('ssh:session-release', { sessionId: node.controlSessionId, holdId: node.controlHoldId }).catch(function () {});
      }
      node._controlSeq = (node._controlSeq || 0) + 1;
      node.controlSessionId = sessionId;
      node.controlHoldId = '';
      node.controlState = 'adopting';
    }
    var res;
    try {
      res = await window.hterm.invoke('ssh:session-retain', { sessionId: sessionId });
    } catch (e) {
      res = null;
    }
    var alive = !tab.disposed && tab._stateGen === gen && tab.sshStack.indexOf(node) >= 0 && node.controlSessionId === sessionId;
    if (!res || !res.ok || !res.data) {
      if (alive) {
        node.controlSessionId = '';
        node.controlHoldId = '';
        node.controlState = 'deferred';
      }
      return false;
    }
    if (!alive) {
      window.hterm.invoke('ssh:session-release', { sessionId: sessionId, holdId: res.data.holdId }).catch(function () {});
      return false;
    }
    node.controlHoldId = res.data.holdId;
    node.controlState = 'ready';
    return true;
  };

  TerminalTabs.prototype._updateTransferMenu = function (tab) {
    if (this.app && typeof this.app.updateTabbarTransfer === 'function') this.app.updateTabbarTransfer();
  };

  TerminalTabs.prototype._setCwd = function (tab, path) {
    if (!path || path.charAt(0) !== '/') return;
    if (tab.cwd !== path) {
      tab.cwd = path;
      this._currentTarget(tab).cwd = path;
    }
    this._updateTransferMenu(tab);
  };

  TerminalTabs.prototype._revealTransferPane = function (tab) {
    if (!tab || !tab.transferPaneEl) return;
    tab.transferPaneEl.classList.remove('hidden');
    tab.termBodyEl.classList.add('with-transfer');
  };

  TerminalTabs.prototype._showTransferLoading = function (tab, text) {
    this._revealTransferPane(tab);
    if (!tab || !tab.transferPaneEl || tab._sftp) return;
    if (tab.transferPaneEl.querySelector('.term-sftp-loading')) return;
    tab.transferPaneEl.innerHTML = '';
    tab.transferPaneEl.appendChild(UI.el('div', { className: 'term-sftp-loading' }, [
      UI.el('div', { className: 'spinner' }),
      UI.el('div', { className: 'overlay-detail', text: text || '正在定位远程目录…' })
    ]));
    this.fitTab(tab);
  };

  TerminalTabs.prototype._openSftpAt = async function (tab, remotePath) {
    var self = this;
    if (tab.disposed) return;
    if (!tab.sessionId || tab.status !== 'connected') {
      UI.toast('请等待 SSH 连接成功后再打开文件传输', 'info');
      return;
    }
    if (this._isTabVaultLocked(tab)) {
      var app = this.app;
      var unlocked = app && typeof app.ensureVaultUnlocked === 'function' ? await app.ensureVaultUnlocked() : false;
      if (!unlocked || tab.disposed || this._isTabVaultLocked(tab)) return;
    }
    var seq = (tab._openTransferSeq || 0) + 1;
    tab._openTransferSeq = seq;
    // 先立即显示面板与加载状态，远程探测在下方异步完成，避免点击后迟迟没有反应
    this._showTransferLoading(tab);
    this._updateTransferMenu(tab);
    this.fitTab(tab);
    // 仅在触发文件传输时探测一次当前 SSH 层次，避免后台定时探测对终端造成干扰
    await this._runProbeChain(tab);
    if (tab.disposed || seq !== tab._openTransferSeq) return;
    if (!tab.sessionId || tab.status !== 'connected') {
      UI.toast('请等待 SSH 连接成功后再打开文件传输', 'info');
      return;
    }
    var activeTarget = this._currentTarget(tab);
    var remoteTarget = remotePath || activeTarget.cwd || tab.cwd || tab.remoteHome || '';
    // 面板已打开且在线、目标主机未变化：每次点击都同步到终端当前目录
    if (tab._sftp && !tab._sftp.disposed && tab._sftp.online && tab._sftp.targetKey === activeTarget.key) {
      this._revealTransferPane(tab);
      this.app.sftpTabs.syncPath(tab._sftp, remoteTarget);
      this._updateTransferMenu(tab);
      this.fitTab(tab);
      try { tab.term.focus(); } catch (e) {}
      return;
    }
    if (tab._sftp) this._closeTransfer(tab);
    tab.transferPaneEl.innerHTML = '';
    this._revealTransferPane(tab);
    var openedKey = activeTarget.key;
    var openedGen = tab._stateGen;
    var onHome = function (home) {
      if (tab.disposed) return;
      var cur = self._currentTarget(tab);
      if (cur.key !== openedKey) return;
      if (home) {
        tab.remoteHome = home;
        cur.remoteHome = home;
      }
      if (!tab.cwd && home) {
        tab.cwd = home;
        cur.cwd = home;
      }
      self._updateTransferMenu(tab);
    };
    var onClose = function () {
      tab._openTransferSeq = (tab._openTransferSeq || 0) + 1;
      self._closeTransfer(tab);
    };
    if (activeTarget.nested) {
      if (!activeTarget.jump || !activeTarget.jump.sessionId) {
        tab.transferPaneEl.innerHTML = '';
        tab.transferPaneEl.classList.add('hidden');
        tab.termBodyEl.classList.remove('with-transfer');
        UI.toast('原 SSH 会话已断开，无法转发到 ' + activeTarget.name, 'error');
        return;
      }
      var onSessionReady = async function (sessionId) {
        if (tab.disposed || tab.sshStack.indexOf(activeTarget) < 0) return;
        await self._adoptControl(tab, activeTarget, sessionId, openedGen);
        if (tab.disposed) return;
        // 控制会话建立后立即探测当前主机上是否还有更深一层 ssh（支持 A → B → C）
        await self._runProbeChain(tab);
        if (tab.disposed) return;
        var nowTarget = self._currentTarget(tab);
        if (nowTarget.key !== openedKey) {
          if (tab._sftp && tab._sftp.targetKey === openedKey) self._closeTransfer(tab);
          self._openSftpAt(tab, '');
        } else if (tab._sftp && tab._sftp.targetKey === openedKey) {
          // 控制会话建立后已探明嵌套主机 Shell 的真实目录，SFTP 初始化时直接使用该目录
          var nestedCwd = nowTarget.cwd || tab.cwd || '';
          if (!remotePath && nestedCwd) tab._sftp.prevRemotePath = nestedCwd;
        }
      };
      var seedSessionId = activeTarget.controlState === 'ready' ? (activeTarget.controlSessionId || '') : '';
      tab._sftp = this.app.sftpTabs.createEmbedded(
        activeTarget.connection, seedSessionId, remoteTarget, tab.transferPaneEl, onClose,
        {
          connectionId: activeTarget.connectionId || '',
          jump: Object.assign({}, activeTarget.jump),
          targetKey: openedKey,
          onHome: onHome,
          onSessionReady: onSessionReady,
          requiresVault: this._tabNeedsVault(tab)
        }
      );
    } else {
      tab._sftp = this.app.sftpTabs.createEmbedded(
        tab.connection, tab.sessionId, remoteTarget, tab.transferPaneEl, onClose,
        {
          connectionId: tab.connection.id,
          targetKey: openedKey,
          onHome: onHome,
          requiresVault: this._tabNeedsVault(tab)
        }
      );
    }
    this._updateTransferMenu(tab);
    this.fitTab(tab);
  };

  TerminalTabs.prototype.openEmbeddedTransfer = function (tab, remotePath) {
    this._openSftpAt(tab, remotePath || '');
  };

  TerminalTabs.prototype._uploadFromMenu = async function (tab) {
    if (!tab || tab.disposed) return;
    if (!tab.sessionId || tab.status !== 'connected') {
      UI.toast('请等待 SSH 连接成功后再上传文件', 'info');
      return;
    }
    await this._openSftpAt(tab, '');
    if (tab.disposed || tab.status !== 'connected') return;
    var sftpTab = tab._sftp;
    if (!sftpTab || sftpTab.disposed) return;
    var ready = null;
    if (this.app && this.app.sftpTabs && typeof this.app.sftpTabs.waitOnline === 'function') {
      try { ready = await this.app.sftpTabs.waitOnline(sftpTab); } catch (e) { ready = null; }
    }
    if (tab.disposed || !ready || ready.disposed || tab._sftp !== ready) return;
    var target = this._currentTarget(tab);
    var targetDir = (target && target.cwd) || tab.cwd || ready.remoteHome || ready.paneStates.remote.path || '/';
    this.app.sftpTabs._pickUpload(ready, targetDir);
  };

  TerminalTabs.prototype._downloadFromMenu = async function (tab) {
    if (!tab || tab.disposed) return;
    if (!tab.sessionId || tab.status !== 'connected') {
      UI.toast('请等待 SSH 连接成功后再打开文件传输', 'info');
      return;
    }
    // 下载由用户在文件传输面板内选择文件后操作，菜单只负责打开并同步当前目录
    await this._openSftpAt(tab, '');
  };

  TerminalTabs.prototype._rightClickMode = function () {
    var app = this.app;
    return app && app.terminalRightClick === 'copy' ? 'copy' : 'menu';
  };

  TerminalTabs.prototype._openTerminalContextMenu = function (tab, x, y) {
    var self = this;
    var connected = !!(tab && !tab.disposed && tab.sessionId && tab.status === 'connected');
    openTermMenu([
      {
        icon: '粘', label: '粘贴', disabled: !(tab && tab.term),
        action: function () { if (tab && !tab.disposed) self._paste(tab); }
      },
      { sep: true },
      {
        icon: '↑', label: '上传文件…', disabled: !connected,
        action: function () { if (tab && !tab.disposed) self._uploadFromMenu(tab); }
      },
      {
        icon: '↓', label: '下载文件…', disabled: !connected,
        action: function () { if (tab && !tab.disposed) self._downloadFromMenu(tab); }
      }
    ], x, y);
  };

  TerminalTabs.prototype._closeTransfer = function (tab) {
    if (tab._sftp) {
      try { this.app.sftpTabs.close(tab._sftp); } catch (e) {}
      tab._sftp = null;
    }
    if (tab.transferPaneEl) {
      tab.transferPaneEl.classList.add('hidden');
      tab.transferPaneEl.innerHTML = '';
    }
    if (tab.termBodyEl) tab.termBodyEl.classList.remove('with-transfer');
    this._updateTransferMenu(tab);
    this.fitTab(tab);
  };

  TerminalTabs.prototype._loadRemoteHome = function (tab) {
    var self = this;
    var sid = tab.sessionId;
    if (!sid) return Promise.resolve();
    return window.hterm.invoke('sftp:home', { sessionId: sid }).then(function (res) {
      if (tab.disposed || tab.sessionId !== sid || !res.ok || !res.data) return;
      tab.remoteHome = res.data;
      if (!tab.cwd) tab.cwd = res.data;
      var cur = self._currentTarget(tab);
      if (cur && !cur.nested) {
        cur.remoteHome = res.data;
        if (!cur.cwd) cur.cwd = res.data;
      }
      self._updateTransferMenu(tab);
    }).catch(function () {});
  };

  TerminalTabs.prototype.applyTheme = function () {
    var name = (this.app && this.app.theme === 'light') ? 'light' : 'dark';
    this.tabs.forEach(function (tab) {
      if (!tab || tab.disposed || !tab.term) return;
      try { tab.term.options.theme = terminalTheme(name); } catch (e) {}
    });
  };

  TerminalTabs.prototype._createTerminal = function (tab) {
    var self = this;
    var term = new window.Terminal({
      fontFamily: "'JetBrains Mono', 'Cascadia Mono', 'DejaVu Sans Mono', 'Noto Sans Mono CJK SC', 'Microsoft YaHei Mono', Consolas, monospace",
      fontSize: 14,
      lineHeight: 1.18,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 6000,
      allowTransparency: false,
      theme: terminalTheme(self.app && self.app.theme),
      overviewRulerWidth: 0,
      smoothScrollDuration: 0
    });
    var fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(tab.termHost);
    tab.term = term;
    tab.fit = fit;
    tab.highlighter = (typeof window.TerminalHighlighter === 'function') ? new window.TerminalHighlighter(self.app, term) : null;
    if (term.parser && typeof term.parser.registerOscHandler === 'function') {
      try {
        term.parser.registerOscHandler(7, function (data) {
          var p = parseOsc7(data);
          if (p && !tab.disposed) self._setCwd(tab, normalizePosix(p));
          return true;
        });
      } catch (e) {}
    }

    term.attachCustomKeyEventHandler(function (e) {
      if (e.type !== 'keydown') return true;
      var ctrl = e.ctrlKey && !e.altKey && !e.metaKey;
      if (ctrl && e.shiftKey && e.code === 'KeyC') {
        e.preventDefault();
        self._copySelection(tab, false);
        return false;
      }
      if (ctrl && e.shiftKey && e.code === 'KeyV') {
        e.preventDefault();
        self._paste(tab);
        return false;
      }
      if (ctrl && !e.shiftKey && e.code === 'Insert') {
        e.preventDefault();
        self._copySelection(tab, false);
        return false;
      }
      if (e.shiftKey && !e.ctrlKey && e.code === 'Insert') {
        e.preventDefault();
        self._paste(tab);
        return false;
      }
      return true;
    });
    term.onData(function (data) {
      if (!tab.termId || tab.disposed) return;
      if (self._isTabVaultLocked(tab)) {
        self._notifyLockedInput(tab);
        return;
      }
      // 输入只转发到 SSH 会话，不在本地缓存、解析或记录按键内容
      // 输入走 fire-and-forget 通道，避免每按一个键都等待 IPC 返回
      if (typeof window.hterm.writeTerm === 'function') {
        window.hterm.writeTerm(tab.termId, data);
      } else {
        window.hterm.invoke('term:write', { termId: tab.termId, data: data }).catch(function () {});
      }
    });
    term.onResize(function (size) {
      if (!tab.termId || tab.disposed) return;
      window.hterm.invoke('term:resize', {
        termId: tab.termId, cols: size.cols, rows: size.rows,
        width: tab.termHost.clientWidth || 0, height: tab.termHost.clientHeight || 0
      }).catch(function () {});
    });
    term.onSelectionChange(function () {
      if (tab.disposed) return;
      if (tab.autoCopyTimer) clearTimeout(tab.autoCopyTimer);
      tab.autoCopyTimer = setTimeout(function () {
        tab.autoCopyTimer = null;
        if (tab.disposed || !tab.term || !tab.term.hasSelection()) return;
        self._copySelection(tab, false);
      }, 80);
    });
    tab.termHost.addEventListener('contextmenu', function (e) {
      e.preventDefault();
      if (tab.disposed || !tab.term) return;
      if (self._rightClickMode() === 'copy') {
        if (tab.term.hasSelection()) self._copySelection(tab, true);
        else self._paste(tab);
      } else {
        self._openTerminalContextMenu(tab, e.clientX, e.clientY);
      }
    });
    // 中键粘贴：拦截浏览器自动滚动与 xterm 自带中键行为；auxclick 作为兜底，避免个别环境 mousedown 被吞
    tab.termHost.addEventListener('mousedown', function (e) {
      if (e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      if (tab.disposed || !tab.term) return;
      tab._middleDownPasted = true;
      self._paste(tab);
    }, true);
    tab.termHost.addEventListener('auxclick', function (e) {
      if (e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      if (tab.disposed || !tab.term) return;
      if (tab._middleDownPasted) {
        tab._middleDownPasted = false;
        return;
      }
      self._paste(tab);
    }, true);
  };

  TerminalTabs.prototype._copySelection = function (tab, clear) {
    var sel = tab.term.getSelection();
    if (!sel) return;
    window.hterm.invoke('clipboard:write', { text: sel }).catch(function () {});
    if (clear) tab.term.clearSelection();
  };

  TerminalTabs.prototype._paste = function (tab) {
    var self = this;
    if (!tab || tab.disposed || !tab.term) return;
    if (this._isTabVaultLocked(tab)) {
      this._notifyLockedInput(tab);
      return;
    }
    try { tab.term.focus(); } catch (e) {}
    window.hterm.invoke('clipboard:read', {}).then(function (res) {
      if (!res || !res.ok || tab.disposed || !tab.term) return;
      if (self._isTabVaultLocked(tab)) {
        self._notifyLockedInput(tab);
        return;
      }
      var text = typeof res.data === 'string' ? res.data : '';
      if (!text) {
        // 剪贴板为空时回退到终端当前选区，兼容选中后立即中键粘贴（自动复制尚未完成）
        try { text = tab.term.getSelection() || ''; } catch (e) { text = ''; }
      }
      if (!text) {
        UI.toast('剪贴板为空，没有可粘贴的文本', 'info', 1800);
        return;
      }
      tab.term.paste(text);
    }).catch(function () {});
  };

  TerminalTabs.prototype._showOverlay = function (tab, opts) {
    var overlay = tab.overlay;
    overlay.innerHTML = '';
    var card = UI.el('div', { className: 'overlay-card' });
    if (opts.spinner) card.appendChild(UI.el('div', { className: 'spinner' }));
    card.appendChild(UI.el('div', { className: 'overlay-title', text: opts.title || '' }));
    if (opts.detail) card.appendChild(UI.el('div', { className: 'overlay-detail', text: opts.detail }));
    if (opts.buttons && opts.buttons.length) {
      var row = UI.el('div', { className: 'overlay-actions' });
      opts.buttons.forEach(function (b) {
        row.appendChild(UI.el('button', { className: 'btn ' + (b.primary ? 'btn-primary' : '') + ' btn-sm', type: 'button', text: b.label, onclick: b.onClick }));
      });
      card.appendChild(row);
    }
    overlay.appendChild(card);
    overlay.classList.remove('hidden');
  };

  TerminalTabs.prototype._hideOverlay = function (tab) {
    tab.overlay.classList.add('hidden');
  };

  TerminalTabs.prototype._setStatus = function (tab, status) {
    tab.status = status;
    this.app.refreshTabStatus(tab);
    this._updateTransferMenu(tab);
  };

  TerminalTabs.prototype._attemptOpen = async function (tab, initialSecret) {
    if (tab.disposed || tab.connecting) return;
    tab.connecting = true;
    this._setStatus(tab, 'connecting');
    this._showOverlay(tab, { spinner: true, title: '正在连接…', detail: tab.connection.username + '@' + tab.connection.host + ':' + tab.connection.port });
    var secret = initialSecret ? Object.assign({}, initialSecret) : null;
    var self = this;
    var maxAttempts = (this.app && typeof this.app.maxConnectAttempts === 'function')
      ? this.app.maxConnectAttempts(tab.connection)
      : 5;
    try {
      for (var attempt = 0; attempt < maxAttempts; attempt++) {
        if (tab.disposed) return;
        this.fitTab(tab);
        var cols = (tab.term && tab.term.cols) || 80;
        var rows = (tab.term && tab.term.rows) || 24;
        var res;
        try {
          res = await window.hterm.invoke('term:open', {
            connectionId: tab.connection.id, cols: cols, rows: rows, secret: secret
          });
        } catch (e) {
          if (tab.disposed) return;
          var patch = await this.app.handleConnectFailure(e, tab.connection);
          if (tab.disposed) return;
          if (!patch) {
            this._fail(tab, e);
            return;
          }
          if (patch.retry) continue;
          if (patch.secret) {
            secret = this.app.mergeSecretPatch(secret, patch.secret);
            continue;
          }
          this._fail(tab, e);
          return;
        }
        if (!res.ok) {
          var err = res.error || { code: 'UNKNOWN', message: '连接失败', details: {} };
          if (tab.disposed) return;
          var patch2 = await this.app.handleConnectFailure(err, tab.connection);
          if (tab.disposed) return;
          if (!patch2) { this._fail(tab, err); return; }
          if (patch2.retry) continue;
          if (patch2.secret) { secret = this.app.mergeSecretPatch(secret, patch2.secret); continue; }
          this._fail(tab, err);
          return;
        }
        var data = res.data;
        if (tab.disposed) {
          window.hterm.invoke('term:close', { termId: data.termId }).catch(function () {});
          return;
        }
        tab.termId = data.termId;
        tab.sessionId = data.sessionId;
        this._hideOverlay(tab);
        this._setStatus(tab, 'connected');
        this._refreshTabVaultLockBanner(tab);
        this.fitTab(tab);
        var homeP = this._loadRemoteHome(tab);
        if (tab.pendingTransfer) {
          var pending = tab.pendingTransfer;
          tab.pendingTransfer = null;
          if (pending.remotePath) {
            this._openSftpAt(tab, pending.remotePath);
          } else {
            var selfHome = this;
            homeP.then(function () {
              if (tab.disposed || tab.status !== 'connected' || !tab.sessionId) return;
              selfHome._openSftpAt(tab, tab.remoteHome || '');
            });
          }
        }
        try { tab.term.focus(); } catch (e) {}
        return;
      }
      this._fail(tab, { message: '认证重试次数过多，已停止连接' });
    } finally {
      tab.connecting = false;
    }
  };

  TerminalTabs.prototype._fail = function (tab, err) {
    var self = this;
    tab.termId = null;
    this._refreshTabVaultLockBanner(tab);
    this._setStatus(tab, 'error');
    var msg = (err && err.message) ? err.message : '连接失败';
    if (err && err.code === 'HOST_KEY_UNKNOWN' || err && err.code === 'HOST_KEY_CHANGED' || err && err.code === 'HOST_KEY_REVOKED') {
      msg = '主机密钥尚未被信任，连接已取消';
    }
    this._showOverlay(tab, {
      title: '连接失败', detail: msg,
      buttons: [
        { label: '重试', primary: true, onClick: function () { self.reconnect(tab); } },
        { label: '关闭标签', onClick: function () { self.close(tab); } }
      ]
    });
  };

  TerminalTabs.prototype.reconnect = function (tab) {
    if (tab.disposed || tab.connecting) return;
    this._closeTransfer(tab);
    tab.pendingTransfer = null;
    if (tab.termId) {
      window.hterm.invoke('term:close', { termId: tab.termId }).catch(function () {});
      tab.termId = null;
    }
    this._refreshTabVaultLockBanner(tab);
    tab.sessionId = '';
    if (!tab.term) {
      this._resetTargetState(tab);
      this._loadXtermFor(tab);
      return;
    }
    tab.term.reset();
    if (tab.highlighter) tab.highlighter.reset();
    this._resetTargetState(tab);
    this._attemptOpen(tab, null);
  };

  TerminalTabs.prototype.close = function (tab) {
    if (tab.disposed) return;
    closeTermMenu();
    this._closeTransfer(tab);
    tab.disposed = true;
    if (tab.autoCopyTimer) { clearTimeout(tab.autoCopyTimer); tab.autoCopyTimer = null; }
    this._resetTargetState(tab);
    this.tabs.delete(tab.id);
    if (tab.termId) {
      window.hterm.invoke('term:close', { termId: tab.termId }).catch(function () {});
      tab.termId = null;
    }
    try { if (tab.term) tab.term.dispose(); } catch (e) {}
    if (tab.viewEl && tab.viewEl.parentNode) tab.viewEl.parentNode.removeChild(tab.viewEl);
    this.app.removeTab(tab);
  };

  TerminalTabs.prototype.findBySession = function (sessionId) {
    var found = null;
    this.tabs.forEach(function (t) { if (!found && t.sessionId === sessionId) found = t; });
    return found;
  };

  TerminalTabs.prototype.findByTermId = function (termId) {
    var found = null;
    this.tabs.forEach(function (t) { if (t.termId === termId) found = t; });
    return found;
  };

  TerminalTabs.prototype.handleData = function (payload) {
    var tab = this.findByTermId(payload.termId);
    if (!tab || tab.disposed || !tab.term) return;
    var text = payload.data;
    if (tab.highlighter) {
      try { text = tab.highlighter.write(text); } catch (e) { text = payload.data; }
    }
    tab.term.write(text);
  };

  TerminalTabs.prototype.handleExit = function (payload) {
    var tab = this.findByTermId(payload.termId);
    if (!tab || tab.disposed) return;
    // 会话结束后直接关闭标签，不再弹框询问重连或关闭标签
    this.close(tab);
  };

  TerminalTabs.prototype.handleSessionStatus = function (sessionId, state) {
    var self = this;
    var matched = [];
    this.tabs.forEach(function (tab) {
      if (tab.sessionId === sessionId && state === 'closed') matched.push(tab);
    });
    matched.forEach(function (tab) { self.close(tab); });
  };

  TerminalTabs.prototype.onBanner = function (sessionId, message) {
    var self = this;
    this.tabs.forEach(function (tab) {
      if (tab.sessionId === sessionId && tab.term && message) {
        tab.term.write('\r\n\x1b[36m' + String(message).replace(/\r?\n/g, '\r\n') + '\x1b[0m\r\n');
      }
    });
  };

  TerminalTabs.prototype.fitTab = function (tab) {
    if (!tab || tab.disposed || !tab.fit || !tab.term) return;
    if (tab.viewEl && tab.viewEl.classList.contains('hidden')) return;
    var self = this;
    requestAnimationFrame(function () {
      if (tab.disposed) return;
      try { tab.fit.fit(); } catch (e) {}
      if (tab.termId) {
        try {
          window.hterm.invoke('term:resize', {
            termId: tab.termId, cols: tab.term.cols, rows: tab.term.rows,
            width: tab.termHost.clientWidth || 0, height: tab.termHost.clientHeight || 0
          }).catch(function () {});
        } catch (e) {}
      }
    });
  };

  TerminalTabs.prototype.fitActive = function (activeTabId) {
    var tab = this.tabs.get(activeTabId);
    if (tab) this.fitTab(tab);
  };

  TerminalTabs.prototype.disposeAll = function () {
    var self = this;
    closeTermMenu();
    this.tabs.forEach(function (tab) {
      tab.disposed = true;
      if (tab.autoCopyTimer) { clearTimeout(tab.autoCopyTimer); tab.autoCopyTimer = null; }
      self._resetTargetState(tab);
      if (tab._sftp) {
        try { self.app.sftpTabs.close(tab._sftp); } catch (e) {}
        tab._sftp = null;
      }
      if (tab.termId) {
        try { window.hterm.invoke('term:close', { termId: tab.termId }).catch(function () {}); } catch (e) {}
        tab.termId = null;
      }
      try { if (tab.term) tab.term.dispose(); } catch (e) {}
      if (tab.viewEl && tab.viewEl.parentNode) tab.viewEl.parentNode.removeChild(tab.viewEl);
    });
    this.tabs.clear();
  };

  window.TerminalTabs = TerminalTabs;
})();
