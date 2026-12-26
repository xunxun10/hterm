'use strict';

(function () {
  window.HtermAppModules = window.HtermAppModules || [];
  window.HtermAppModules.push(function (ctx) {
    var App = ctx.App;
    var UI = ctx.UI;
    var api = ctx.api;
    var call = ctx.call;
    var el = ctx.el;
    var uid = ctx.uid;
    var lockIcon = ctx.lockIcon;
    var connectionNeedsVault = ctx.connectionNeedsVault;
    var debounce = ctx.debounce;

    var openConnection = ctx.openConnection;
    var ensureVaultUnlocked = ctx.ensureVaultUnlocked;
    var ensureConnectionUnlocked = ctx.ensureConnectionUnlocked;

    // ==================== 连接管理 ====================

    async function loadConnections() {
      var res = await call('connections:list');
      if (res.ok) App.connections = res.data || [];
      else if (res.error && res.error.code !== 'VAULT_LOCKED') UI.toast('读取连接列表失败：' + res.error.message, 'error');
      renderSidebar();
      ctx.renderWelcome();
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
      addItem('✎', '编辑连接', function () { ctx.openConnectionDialog(c); });
      addItem('⧉', '复制连接', function () { duplicateConnection(c); });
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

    var groupClickTimer = null;
    var collapseSaveSeq = 0;

    function clearGroupClickTimer() {
      if (groupClickTimer) {
        clearTimeout(groupClickTimer);
        groupClickTimer = null;
      }
    }

    function collapsedGroupList() {
      return Object.keys(App.collapsedGroups || {}).filter(function (key) {
        return !!App.collapsedGroups[key];
      });
    }

    function saveCollapsedGroups(prevList) {
      var seq = ++collapseSaveSeq;
      call('ui:set-collapsed-groups', { groups: collapsedGroupList() }).then(function (res) {
        if (seq !== collapseSaveSeq) return;
        if (!res.ok) {
          UI.toast('保存分组折叠状态失败：' + ((res.error && res.error.message) || '未知错误'), 'error');
          if (Array.isArray(prevList)) {
            App.collapsedGroups = {};
            prevList.forEach(function (key) { App.collapsedGroups[key] = true; });
            renderSidebar();
          }
          return;
        }
        var saved = res.data && res.data.collapsedGroups;
        if (Array.isArray(saved)) {
          App.collapsedGroups = {};
          saved.forEach(function (key) { App.collapsedGroups[key] = true; });
        }
      });
    }

    function setGroupCollapsed(group, collapsed) {
      var key = group || '';
      if (!!App.collapsedGroups[key] === !!collapsed) return;
      var prevList = collapsedGroupList();
      if (collapsed) App.collapsedGroups[key] = true;
      else delete App.collapsedGroups[key];
      renderSidebar();
      saveCollapsedGroups(prevList);
    }

    function renderSidebar() {
      clearGroupClickTimer();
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
          el('button', { className: 'btn btn-primary btn-sm', type: 'button', text: '新建连接', onclick: function () { ctx.openConnectionDialog(null); } })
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
      var filtering = !!App._searchText;
      names.forEach(function (g) {
        var key = g || '';
        // 搜索时临时展开所有分组，避免匹配的连接被折叠隐藏
        var isCollapsed = !filtering && !!App.collapsedGroups[key];
        var labelText = g || '未分组';
        var label = el('div', {
          className: 'group-label' + (isCollapsed ? ' collapsed' : ''),
          role: 'button',
          tabindex: '0',
          'aria-expanded': isCollapsed ? 'false' : 'true',
          title: g
            ? '单击折叠/展开，双击重命名分组'
            : '单击折叠/展开，双击将未分组连接归入新分组'
        }, [
          el('span', { className: 'group-toggle', text: isCollapsed ? '▸' : '▾', 'aria-hidden': 'true' }),
          el('span', { className: 'group-name', text: labelText, title: labelText }),
          el('span', { className: 'group-count', text: String(groups[g].length) })
        ]);
        label.addEventListener('click', function (e) {
          if (groupRenameState) return;
          if (e.target.closest && e.target.closest('.group-rename-input')) return;
          if (filtering) return;
          // 延迟执行单击折叠，等待双击事件；双击时取消
          if (groupClickTimer) return;
          groupClickTimer = setTimeout(function () {
            groupClickTimer = null;
            setGroupCollapsed(g, !isCollapsed);
          }, 220);
        });
        label.addEventListener('dblclick', function (e) {
          e.preventDefault();
          e.stopPropagation();
          clearGroupClickTimer();
          beginGroupRename(g, label, groups[g].length);
        });
        label.addEventListener('keydown', function (e) {
          if (e.target !== label) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            clearGroupClickTimer();
            if (!filtering) setGroupCollapsed(g, !isCollapsed);
          } else if (e.key === 'F2') {
            e.preventDefault();
            e.stopPropagation();
            clearGroupClickTimer();
            beginGroupRename(g, label, groups[g].length);
          }
        });
        list.appendChild(label);
        if (isCollapsed) return;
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
      var oldGroupKey = fromGroup || '';
      var newGroupKey = toGroup || '';
      if (oldGroupKey !== newGroupKey && App.collapsedGroups[oldGroupKey]) {
        var prevCollapsed = collapsedGroupList();
        delete App.collapsedGroups[oldGroupKey];
        if (!exists && !App.collapsedGroups[newGroupKey]) App.collapsedGroups[newGroupKey] = true;
        renderSidebar();
        saveCollapsedGroups(prevCollapsed);
      }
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

    function duplicateConnection(c) {
      if (!c) return;
      // 只打开新建连接弹框并填入原连接信息，由用户确认后手动保存
      ctx.openConnectionDialog(null, null, null, null, { copySource: c });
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

    ctx.loadConnections = loadConnections;
    ctx.connProtocol = connProtocol;
    ctx.protocolLabel = protocolLabel;
    ctx.connTarget = connTarget;
    ctx.connDisplayName = connDisplayName;
    ctx.supportsRdp = supportsRdp;
    ctx.isWindowsPlatform = isWindowsPlatform;
    ctx.authLabel = authLabel;
    ctx.visibleConnections = visibleConnections;
    ctx.updateSelectBar = updateSelectBar;
    ctx.toggleConnSelected = toggleConnSelected;
    ctx.toggleSelectAllVisible = toggleSelectAllVisible;
    ctx.deleteSelectedConnections = deleteSelectedConnections;
    ctx.closeConnMenu = closeConnMenu;
    ctx.renderSidebar = renderSidebar;
    ctx.buildConnItem = buildConnItem;
    ctx.duplicateConnection = duplicateConnection;
    ctx.openExternalTerminal = openExternalTerminal;
  });
})();
