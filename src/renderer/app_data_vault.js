'use strict';

(function () {
  window.HtermAppModules = window.HtermAppModules || [];
  window.HtermAppModules.push(function (ctx) {
    var App = ctx.App;
    var UI = ctx.UI;
    var call = ctx.call;
    var el = ctx.el;

    var state = null;
    var overlayModal = null;

    var ICON_PATHS = {
      plus: ['M12 5v14', 'M5 12h14']
    };

    function iconSvg(name) {
      var ns = 'http://www.w3.org/2000/svg';
      var svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'btn-icon');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      (ICON_PATHS[name] || []).forEach(function (d) {
        var p = document.createElementNS(ns, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
      });
      return svg;
    }

    function closeOverlay() {
      if (overlayModal) {
        var m = overlayModal;
        overlayModal = null;
        try { m.close(); } catch (e) {}
      }
    }

    function isEditable(target) {
      return !!(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
    }

    // 普通区锁定：整个保险箱尚未解锁，无法读取条目列表（名称/备注位于自动解锁区）
    function normalLockedForData(status) {
      status = status || App.vaultStatus;
      return !status || !!status.locked;
    }

    // 值锁定：主密码未解锁，条目列表仍可查看与搜索，但读取/修改值需要先解锁
    function valueLockedForData(status) {
      status = status || App.vaultStatus;
      return normalLockedForData(status) || !!status.vaultLocked;
    }

    function findEntry(id) {
      if (!state || !id) return null;
      for (var i = 0; i < state.entries.length; i++) {
        if (state.entries[i].id === id) return state.entries[i];
      }
      return null;
    }

    // 按“名称 + 备注”合并文本进行正则匹配；查询中的空白自动替换为 .*（忽略大小写），非法正则不匹配任何条目
    function getSearchMatcher() {
      var raw = state ? String(state.query || '').trim() : '';
      if (!raw) return { regex: null, invalid: false };
      var pattern = raw.replace(/\s+/g, '.*');
      try {
        return { regex: new RegExp(pattern, 'i'), invalid: false };
      } catch (e) {
        return { regex: null, invalid: true };
      }
    }

    function visibleEntries() {
      if (!state) return [];
      var matcher = getSearchMatcher();
      var list = state.entries.filter(function (e) {
        if (matcher.invalid) return false;
        if (!matcher.regex) return true;
        var haystack = String(e.name || '') + (e.remark ? ' ' + String(e.remark) : '');
        return matcher.regex.test(haystack);
      });
      list.sort(function (a, b) {
        return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
      });
      return list;
    }

    function ensureSelectionVisible() {
      if (!state) return;
      var visible = visibleEntries();
      var found = state.selectedId && visible.some(function (x) { return x.id === state.selectedId; });
      if (!found) state.selectedId = visible.length ? visible[0].id : null;
    }

    function clearSearch() {
      if (!state) return;
      state.query = '';
      if (state.searchEl) state.searchEl.value = '';
    }

    function activeTabIsDataVault() {
      if (!state) return false;
      var tab = App.activeTab && App.activeTab();
      return !!(tab && tab.id === state.tabId);
    }

    function focusRow(id) {
      if (!state || !id) return;
      var rows = state.listEl.querySelectorAll('.dv-item');
      for (var i = 0; i < rows.length; i++) {
        if (rows[i].dataset.id === id) {
          try { rows[i].focus(); } catch (e) {}
          return;
        }
      }
    }

    function renderList() {
      if (!state) return;
      var locked = normalLockedForData();
      var valueLocked = valueLockedForData();
      state.searchEl.disabled = locked;
      state.newBtn.disabled = locked;
      state.listEl.innerHTML = '';
      state.metaEl.classList.toggle('hidden', locked);
      state.listEl.classList.toggle('hidden', locked);
      state.lockedEl.classList.toggle('hidden', !locked);
      if (locked) return;
      var visible = visibleEntries();
      var matcher = getSearchMatcher();
      var total = state.entries.length;
      state.countEl.textContent = state.query ? (visible.length + ' / ' + total + ' 条') : (total + ' 条');
      if (!visible.length) {
        state.listEl.appendChild(el('div', {
          className: 'dv-list-empty',
          text: total ? (matcher.invalid ? '正则表达式无效' : '没有匹配的条目') : '暂无条目'
        }));
        return;
      }
      visible.forEach(function (entry) {
        var selected = state.selectedId === entry.id;
        var remark = String(entry.remark || '').replace(/\s+/g, ' ').trim();
        var actionHint = entry.hasValue && valueLocked
          ? '\n双击预览（值需解锁查看），右键更多操作'
          : '\n双击查看完整数据，右键更多操作';
        var item = el('button', {
          className: 'dv-item' + (selected ? ' selected' : ''),
          type: 'button',
          role: 'option',
          'aria-selected': selected ? 'true' : 'false',
          dataset: { id: entry.id },
          title: entry.name + (remark ? '\n' + remark : '') + actionHint
        }, [
          el('span', { className: 'dv-item-name', text: entry.name || '（未命名）' }),
          remark ? el('span', { className: 'dv-item-remark', text: remark }) : null
        ]);
        item.addEventListener('click', function () { selectEntry(entry.id, { focusRow: true }); });
        item.addEventListener('dblclick', function (e) {
          e.preventDefault();
          if (document.querySelector('.modal-backdrop')) return;
          var current = findEntry(entry.id);
          if (current) showEntryPreview(current);
        });
        item.addEventListener('contextmenu', function (e) {
          e.preventDefault();
          e.stopPropagation();
          if (normalLockedForData()) return;
          var current = findEntry(entry.id);
          if (!current) return;
          selectEntry(entry.id, { focusRow: true });
          openEntryMenu(current, { x: e.clientX, y: e.clientY });
        });
        item.addEventListener('keydown', function (e) {
          if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
          e.preventDefault();
          if (normalLockedForData()) return;
          var current = findEntry(entry.id);
          if (!current) return;
          var r = item.getBoundingClientRect();
          selectEntry(entry.id, { focusRow: true });
          openEntryMenu(current, { x: r.left + 18, y: r.bottom + 2 });
        });
        state.listEl.appendChild(item);
      });
    }

    function selectEntry(id, opts) {
      if (!state) return;
      var entry = findEntry(id);
      if (!entry) return;
      var same = state.selectedId === id;
      state.selectedId = id;
      if (!same) renderList();
      if (opts && opts.focusRow) focusRow(id);
    }

    async function fetchEntryValue(id) {
      if (!id) return { ok: false, canceled: true };
      if (normalLockedForData()) {
        UI.toast('保险箱已锁定，请先解锁', 'info');
        return { ok: false };
      }
      if (valueLockedForData()) {
        var unlocked = await ctx.ensureVaultUnlocked();
        if (!unlocked) return { ok: false, canceled: true };
      }
      var res = await call('data-vault:value', { id: id });
      if (res && !res.ok && res.error && res.error.code === 'VAULT_LOCKED') {
        var unlocked2 = await ctx.ensureVaultUnlocked();
        if (!unlocked2) return { ok: false, canceled: true };
        res = await call('data-vault:value', { id: id });
      }
      if (!res || !res.ok) {
        UI.toast((res && res.error && res.error.message) || '读取条目值失败', 'error');
        return { ok: false };
      }
      return { ok: true, value: typeof res.data === 'string' ? res.data : '' };
    }

    async function copyEntryValue(entry, name) {
      if (!entry) return;
      if (normalLockedForData()) { UI.toast('保险箱已锁定，请先解锁', 'info'); return; }
      var current = findEntry(entry.id) || entry;
      var label = name || current.name || '未命名条目';
      if (!current.hasValue) {
        UI.toast('「' + label + '」的值为空，没有可复制的内容', 'info', 2200);
        return;
      }
      var vr = await fetchEntryValue(entry.id);
      if (!vr.ok) return;
      var text = vr.value || '';
      if (!text) { UI.toast('「' + label + '」的值为空，没有可复制的内容', 'info', 2200); return; }
      var res = await call('clipboard:write', { text: text });
      if (!res.ok) { UI.toast((res.error && res.error.message) || '复制失败', 'error'); return; }
      var latest = findEntry(entry.id);
      var finalLabel = name || (latest && latest.name) || current.name || '未命名条目';
      UI.toast('已复制「' + finalLabel + '」的值', 'success', 1600);
    }

    async function copyCurrentValue() {
      if (!state) return;
      if (normalLockedForData()) { UI.toast('保险箱已锁定，请先解锁', 'info'); return; }
      var entry = findEntry(state.selectedId);
      var visible = visibleEntries();
      if (!entry || !visible.some(function (x) { return x.id === entry.id; })) { UI.toast('请先点选一个条目', 'info'); return; }
      await copyEntryValue(entry);
    }

    function openEntryMenu(entry, pos) {
      if (!state || !entry || normalLockedForData()) return;
      if (typeof ctx.openActionMenu !== 'function') return;
      var entryId = entry.id;
      ctx.openActionMenu([
        {
          icon: '复', label: '复制', disabled: !entry.hasValue,
          action: function () {
            var latest = findEntry(entryId);
            if (latest) copyEntryValue(latest);
          }
        },
        {
          icon: '改', label: '编辑',
          action: function () {
            var latest = findEntry(entryId);
            if (latest) showEntryEditor(latest);
          }
        }
      ], pos);
    }

    function onDocKeyDown(e) {
      if (!state || !activeTabIsDataVault()) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      var key = String(e.key || '').toLowerCase();
      if (key !== 'c' && e.code !== 'KeyC') return;
      if (document.querySelector('.modal-backdrop')) return;
      if (isEditable(document.activeElement)) return;
      if (normalLockedForData()) return;
      if (!findEntry(state.selectedId)) return;
      e.preventDefault();
      copyCurrentValue();
    }

    function showEntryPreview(entry) {
      if (!entry || normalLockedForData()) return;
      closeOverlay();
      var entryId = entry.id;
      var nameText = entry.name || '（未命名）';
      var remarkText = entry.remark || '';
      var hasValue = !!entry.hasValue;
      var locked = valueLockedForData();
      var valueEl = el('pre', {
        className: 'dv-preview-value' + ((!hasValue || locked) ? ' dv-preview-empty' : ''),
        text: !hasValue ? '（空）' : (locked ? '（已加密，解锁后才可查看）' : '读取中…')
      });
      var content = el('div', { className: 'dv-preview' }, [
        el('div', { className: 'dv-preview-field' }, [
          el('div', { className: 'dv-preview-label', text: '值' }),
          valueEl
        ]),
        el('div', { className: 'dv-preview-field' }, [
          el('div', { className: 'dv-preview-label', text: '备注' }),
          el('pre', {
            className: 'dv-preview-remark' + (remarkText ? '' : ' dv-preview-empty'),
            text: remarkText || '（无）'
          })
        ])
      ]);
      var unlockBtn = hasValue && locked
        ? el('button', { className: 'btn', type: 'button', text: '解锁查看值', title: '输入主密码解锁后查看该条目的值' })
        : null;
      var editBtn = el('button', { className: 'btn', type: 'button', text: '编辑', title: '编辑该条目' });
      var copyBtn = el('button', { className: 'btn', type: 'button', text: '复制值', title: '复制该条目的值' });
      copyBtn.disabled = !hasValue;
      var closeBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '关闭', 'data-autofocus': '' });
      var footer = [];
      if (unlockBtn) footer.push(unlockBtn);
      footer.push(editBtn, copyBtn, closeBtn);
      var modal = UI.showModal({
        title: nameText,
        className: 'modal-wide',
        content: content,
        footer: footer,
        onClose: function () {
          if (overlayModal === modal) overlayModal = null;
        }
      });
      overlayModal = modal;
      function applyValue(text) {
        var t = text || '';
        valueEl.textContent = t || '（空）';
        valueEl.classList.toggle('dv-preview-empty', !t);
        copyBtn.disabled = !t;
        if (unlockBtn) unlockBtn.classList.add('hidden');
      }
      async function refreshValue() {
        if (!hasValue) return;
        var vr = await fetchEntryValue(entryId);
        if (!state || modal.closed) return;
        if (!vr.ok) return;
        applyValue(vr.value);
      }
      if (hasValue && !locked) refreshValue();
      closeBtn.addEventListener('click', function () { modal.close(); });
      editBtn.addEventListener('click', function () {
        modal.close();
        var latest = findEntry(entryId) || entry;
        showEntryEditor(latest);
      });
      copyBtn.addEventListener('click', function () {
        var latest = findEntry(entryId) || entry;
        copyEntryValue(latest, latest.name || nameText);
      });
      if (unlockBtn) {
        unlockBtn.addEventListener('click', function () {
          unlockBtn.disabled = true;
          refreshValue().then(function () {
            if (unlockBtn && !unlockBtn.classList.contains('hidden')) unlockBtn.disabled = false;
          });
        });
      }
    }

    async function showEntryEditor(entry) {
      if (normalLockedForData()) { UI.toast('保险箱已锁定，请先解锁', 'info'); return; }
      closeOverlay();
      var isEdit = !!entry;
      var entryId = isEdit ? entry.id : null;
      var latestEntry = isEdit ? (findEntry(entryId) || entry) : null;
      var initial = {
        name: latestEntry ? (latestEntry.name || '') : '',
        value: '',
        remark: latestEntry ? (latestEntry.remark || '') : ''
      };
      var valueUnknown = !!(isEdit && latestEntry && latestEntry.hasValue && valueLockedForData());
      var valueEditable = !valueUnknown;
      if (isEdit && latestEntry && latestEntry.hasValue && !valueLockedForData()) {
        var vr = await fetchEntryValue(entryId);
        if (!state) return;
        if (!vr.ok) return;
        initial.value = vr.value || '';
      }
      if (!state) return;
      var DEFAULT_VALUE_PLACEHOLDER = '值（可存放任意文本：密码、密钥、URL、配置或说明）';
      var nameEl = el('input', {
        className: 'input', type: 'text', placeholder: '条目名称', maxlength: '200',
        autocomplete: 'off', spellcheck: 'false'
      });
      nameEl.value = initial.name;
      var valueEl = el('textarea', {
        className: 'input dv-value mono', rows: '8',
        placeholder: valueUnknown ? '值已加密，解锁后可查看和修改' : DEFAULT_VALUE_PLACEHOLDER,
        spellcheck: 'false', wrap: 'off', maxlength: String(1024 * 1024)
      });
      valueEl.value = initial.value;
      if (valueUnknown) {
        valueEl.readOnly = true;
        valueEl.classList.add('dv-value-locked');
        valueEl.title = '点击“解锁编辑值”输入主密码后查看和修改值';
      }
      var remarkEl = el('textarea', {
        className: 'input dv-remark', rows: '3', placeholder: '备注（可选）', maxlength: '4000'
      });
      remarkEl.value = initial.remark;
      var formEl = el('div', { className: 'dv-edit-form' }, [
        el('label', { className: 'dv-field' }, [el('span', { className: 'field-label', text: '名称' }), nameEl]),
        el('label', { className: 'dv-field' }, [el('span', { className: 'field-label', text: '值' }), valueEl]),
        el('label', { className: 'dv-field' }, [el('span', { className: 'field-label', text: '备注' }), remarkEl])
      ]);
      var deleteBtn = isEdit
        ? el('button', { className: 'btn btn-ghost-danger', type: 'button', text: '删除', title: '删除该条目' })
        : null;
      var unlockValueBtn = valueUnknown
        ? el('button', { className: 'btn', type: 'button', text: '解锁编辑值', title: '输入主密码解锁后查看和修改值' })
        : null;
      var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消' });
      var saveBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '保存' });
      var footer = [];
      if (deleteBtn) footer.push(deleteBtn);
      if (unlockValueBtn) footer.push(unlockValueBtn);
      footer.push(cancelBtn, saveBtn);
      var modal;
      function isDirty() {
        if (nameEl.value !== initial.name || remarkEl.value !== initial.remark) return true;
        return valueEditable && valueEl.value !== initial.value;
      }
      function closeModal() {
        if (overlayModal === modal) overlayModal = null;
        modal.close();
      }
      async function requestCancel() {
        if (isDirty()) {
          var ok = await UI.confirmDialog({
            title: '放弃未保存的修改',
            message: '当前条目有尚未保存的修改，确定放弃吗？',
            confirmText: '放弃修改',
            danger: true
          });
          if (!ok || !state) return;
        }
        closeModal();
      }
      async function save() {
        var name = nameEl.value.trim();
        if (!name) {
          UI.toast('名称不能为空', 'error');
          try { nameEl.focus(); } catch (e) {}
          return;
        }
        var payload = { name: name, remark: remarkEl.value };
        if (valueEditable) payload.value = valueEl.value;
        if (isEdit && entryId) payload.id = entryId;
        saveBtn.disabled = true;
        if (state) state.saving = true;
        var res = await call('data-vault:save', payload);
        if (res && !res.ok && res.error && res.error.code === 'VAULT_LOCKED') {
          var unlocked = await ctx.ensureVaultUnlocked();
          if (!unlocked) {
            saveBtn.disabled = false;
            await finishSaving();
            return;
          }
          res = await call('data-vault:save', payload);
        }
        await finishSaving();
        saveBtn.disabled = false;
        if (!state) return;
        if (!res.ok) {
          UI.toast((res.error && res.error.message) || '保存失败', 'error');
          return;
        }
        if (!state.loaded) {
          await loadEntries();
          if (!state) return;
        }
        var saved = res.data;
        var idx = state.entries.findIndex(function (x) { return x.id === saved.id; });
        if (idx >= 0) state.entries[idx] = saved;
        else state.entries.push(saved);
        state.selectedId = saved.id;
        ensureSelectionVisible();
        if (overlayModal === modal) overlayModal = null;
        modal.close();
        renderList();
        focusRow(state.selectedId);
        UI.toast('已保存「' + saved.name + '」', 'success', 1800);
      }
      async function remove() {
        if (!isEdit || !entryId) return;
        var target = findEntry(entryId) || latestEntry;
        if (!target) return;
        var ok = await UI.confirmDialog({
          title: '删除条目',
          message: '确定删除「' + (target.name || '未命名条目') + '」？',
          detail: '删除后该条目的名称、备注与值都会被移除，且无法恢复。',
          confirmText: '删除',
          danger: true
        });
        if (!ok || !state) return;
        if (state) state.saving = true;
        if (deleteBtn) deleteBtn.disabled = true;
        var res = await call('data-vault:delete', { id: target.id });
        if (res && !res.ok && res.error && res.error.code === 'VAULT_LOCKED') {
          var unlocked = await ctx.ensureVaultUnlocked();
          if (!unlocked) {
            if (deleteBtn) deleteBtn.disabled = false;
            await finishSaving();
            return;
          }
          res = await call('data-vault:delete', { id: target.id });
        }
        await finishSaving();
        if (deleteBtn) deleteBtn.disabled = false;
        if (!state) return;
        if (!res.ok) {
          UI.toast((res.error && res.error.message) || '删除失败', 'error');
          return;
        }
        if (!state.loaded) {
          await loadEntries();
          if (!state) return;
        }
        state.entries = state.entries.filter(function (x) { return x.id !== target.id; });
        if (state.selectedId === target.id) state.selectedId = null;
        ensureSelectionVisible();
        if (overlayModal === modal) overlayModal = null;
        modal.close();
        renderList();
        UI.toast('已删除「' + (target.name || '未命名条目') + '」', 'success', 1800);
      }
      modal = UI.showModal({
        title: isEdit ? '编辑条目' : '新建条目',
        className: 'modal-wide',
        content: formEl,
        footer: footer,
        dismissible: false,
        onClose: function () {
          if (overlayModal === modal) overlayModal = null;
        }
      });
      overlayModal = modal;
      var closeX = el('button', { className: 'modal-close', type: 'button', title: '关闭', text: '×' });
      closeX.addEventListener('click', requestCancel);
      modal.head.appendChild(closeX);
      modal.dialog.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); requestCancel(); }
      });
      cancelBtn.addEventListener('click', requestCancel);
      saveBtn.addEventListener('click', save);
      if (deleteBtn) deleteBtn.addEventListener('click', remove);
      if (unlockValueBtn) {
        unlockValueBtn.addEventListener('click', async function () {
          unlockValueBtn.disabled = true;
          var vr = await fetchEntryValue(entryId);
          if (!state || modal.closed) return;
          unlockValueBtn.disabled = false;
          if (!vr.ok) return;
          valueEditable = true;
          initial.value = vr.value || '';
          valueEl.value = initial.value;
          valueEl.readOnly = false;
          valueEl.placeholder = DEFAULT_VALUE_PLACEHOLDER;
          valueEl.classList.remove('dv-value-locked');
          valueEl.removeAttribute('title');
          unlockValueBtn.classList.add('hidden');
          try { valueEl.focus(); } catch (e) {}
        });
      }
    }

    function loadEntries() {
      if (!state) return Promise.resolve();
      if (state.loadingPromise) return state.loadingPromise;
      if (state.saving) { state.pendingReload = true; return Promise.resolve(); }
      if (normalLockedForData()) {
        state.loadSeq = (state.loadSeq || 0) + 1;
        state.entries = [];
        state.selectedId = null;
        state.loaded = false;
        clearSearch();
        renderList();
        return Promise.resolve();
      }
      var tabId = state.tabId;
      state.loadSeq = (state.loadSeq || 0) + 1;
      var seq = state.loadSeq;
      state.loadingPromise = (async function () {
        var res = await call('data-vault:list');
        if (!state || state.tabId !== tabId || seq !== state.loadSeq) return;
        state.loadingPromise = null;
        if (normalLockedForData()) {
          state.entries = [];
          state.selectedId = null;
          state.loaded = false;
          clearSearch();
          renderList();
          return;
        }
        if (!res.ok) {
          if (res.error && res.error.code === 'VAULT_LOCKED') {
            state.entries = [];
            state.selectedId = null;
            state.loaded = false;
            clearSearch();
            renderList();
          } else {
            UI.toast('读取数据保险箱失败：' + ((res.error && res.error.message) || '未知错误'), 'error');
          }
          return;
        }
        state.entries = Array.isArray(res.data) ? res.data : [];
        state.loaded = true;
        ensureSelectionVisible();
        renderList();
      })().catch(function () {
        if (state) state.loadingPromise = null;
      });
      return state.loadingPromise;
    }

    async function finishSaving() {
      if (!state) return;
      state.saving = false;
      if (state.pendingReload) {
        state.pendingReload = false;
        await loadEntries();
      }
    }

    function focusSearch() {
      if (!state) return;
      try { state.searchEl.focus(); } catch (e) {}
    }

    function buildView() {
      var searchEl = el('input', {
        className: 'input dv-search', type: 'search', placeholder: '搜索名称与备注（支持正则，空格匹配任意内容）…',
        title: '按名称与备注合并文本进行正则匹配搜索，空格会自动替换为 .*',
        autocomplete: 'off', spellcheck: 'false', 'aria-label': '按名称与备注正则搜索数据保险箱条目'
      });
      var searchIcon = el('span', { className: 'dv-search-icon', 'aria-hidden': 'true' });
      searchIcon.appendChild((function () {
        var ns = 'http://www.w3.org/2000/svg';
        var svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('width', '13');
        svg.setAttribute('height', '13');
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('aria-hidden', 'true');
        [
          { tag: 'circle', attrs: { cx: '11', cy: '11', r: '7' } },
          { tag: 'path', attrs: { d: 'm20 20-3.5-3.5' } }
        ].forEach(function (part) {
          var node = document.createElementNS(ns, part.tag);
          Object.keys(part.attrs).forEach(function (k) { node.setAttribute(k, part.attrs[k]); });
          svg.appendChild(node);
        });
        return svg;
      })());
      var searchWrap = el('div', { className: 'dv-search-wrap' }, [searchIcon, searchEl]);
      var countEl = el('span', { className: 'dv-count', text: '0 条' });
      var newBtn = el('button', {
        className: 'btn btn-primary btn-sm btn-icon-only dv-new-btn', type: 'button',
        title: '新建条目', 'aria-label': '新建条目'
      }, [iconSvg('plus')]);
      var listEl = el('div', { className: 'dv-list', role: 'listbox', 'aria-label': '数据保险箱条目' });
      var lockedEl = el('div', { className: 'dv-locked hidden' }, [
        el('div', { className: 'dv-locked-icon', text: '🔒', 'aria-hidden': 'true' }),
        el('div', { className: 'dv-locked-title', text: '数据保险箱尚未解锁' }),
        el('div', { text: '需要先解锁普通保险箱才能读取条目列表。' }),
        el('button', { className: 'btn btn-primary btn-sm dv-unlock-btn', type: 'button', text: '解锁保险箱' })
      ]);
      var metaEl = el('div', { className: 'dv-list-meta' }, [countEl]);
      var contentEl = el('div', { className: 'dv-content' }, [metaEl, listEl, lockedEl]);
      var topEl = el('div', { className: 'dv-topbar' }, [newBtn, searchWrap]);
      var viewEl = el('section', { className: 'view view-datavault hidden' }, [topEl, contentEl]);
      return {
        viewEl: viewEl, searchEl: searchEl, countEl: countEl, newBtn: newBtn,
        listEl: listEl, metaEl: metaEl, lockedEl: lockedEl
      };
    }

    async function openDataVault() {
      if (!App.vaultStatus) {
        UI.toast('保险箱尚未就绪，请稍候再试', 'info', 2000);
        return;
      }
      if (App.vaultStatus.locked) {
        if (ctx.showUnlockModal) ctx.showUnlockModal(App.vaultStatus);
        return;
      }
      var existing = App.tabs.find(function (t) { return t && t.type === 'datavault'; });
      if (existing) {
        App.activateTab(existing.id);
        if (state && state.tabId === existing.id) {
          if (!state.loaded && !normalLockedForData()) await loadEntries();
          focusSearch();
        }
        return;
      }
      if (state) disposeDataVault();
      var tab = App.addTab({
        type: 'datavault', title: '数据保险箱', icon: '◈',
        status: 'connected', closable: true,
        tooltip: '数据保险箱 · 名称与备注无需主密码即可查看搜索，值加密保存，复制、查看或修改值以及删除条目需解锁'
      });
      var ui = buildView();
      ui.viewEl.dataset.tabId = tab.id;
      App.els['view-container'].appendChild(ui.viewEl);
      state = {
        tabId: tab.id,
        viewEl: ui.viewEl, searchEl: ui.searchEl, countEl: ui.countEl, newBtn: ui.newBtn,
        listEl: ui.listEl, metaEl: ui.metaEl, lockedEl: ui.lockedEl,
        entries: [], query: '', selectedId: null,
        loaded: false, loadingPromise: null, loadSeq: 0, saving: false, pendingReload: false
      };

      ui.searchEl.addEventListener('input', function () {
        if (!state) return;
        state.query = String(ui.searchEl.value || '').trim();
        ensureSelectionVisible();
        renderList();
      });
      ui.searchEl.addEventListener('keydown', function (e) {
        if (!state) return;
        if (e.key === 'Escape' && ui.searchEl.value) {
          e.preventDefault();
          ui.searchEl.value = '';
          state.query = '';
          renderList();
          return;
        }
        if (e.key === 'Enter' || e.key === 'ArrowDown') {
          var visible = visibleEntries();
          if (!visible.length) return;
          e.preventDefault();
          selectEntry(visible[0].id, { focusRow: true });
        }
      });
      ui.listEl.addEventListener('keydown', function (e) {
        if (!state || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
        var visible = visibleEntries();
        if (!visible.length) return;
        var idx = visible.findIndex(function (x) { return x.id === state.selectedId; });
        if (idx < 0) idx = 0;
        else if (e.key === 'ArrowDown') idx = Math.min(visible.length - 1, idx + 1);
        else idx = Math.max(0, idx - 1);
        e.preventDefault();
        selectEntry(visible[idx].id, { focusRow: true });
      });
      ui.newBtn.addEventListener('click', function () { showEntryEditor(null); });
      ui.lockedEl.querySelector('.dv-unlock-btn').addEventListener('click', async function () {
        if (App.vaultStatus && App.vaultStatus.locked) {
          if (ctx.showUnlockModal) ctx.showUnlockModal(App.vaultStatus);
          return;
        }
        var unlocked = await ctx.ensureVaultUnlocked();
        if (unlocked) await loadEntries();
      });

      App.activateTab(tab.id);
      await loadEntries();
      if (state && state.tabId === tab.id) focusSearch();
    }

    function disposeDataVault() {
      closeOverlay();
      if (typeof ctx.closeActionMenu === 'function') ctx.closeActionMenu();
      if (!state) return;
      var view = state.viewEl;
      if (view && view.parentNode) view.parentNode.removeChild(view);
      state = null;
    }

    function closeDataVaultTab(tab) {
      disposeDataVault();
      if (tab) App.removeTab(tab);
    }

    function onVaultStatusChanged(status) {
      var normalLocked = normalLockedForData(status);
      var valueLocked = valueLockedForData(status);
      if (valueLocked) {
        closeOverlay();
        if (typeof ctx.closeActionMenu === 'function') ctx.closeActionMenu();
      }
      if (!state) return;
      if (normalLocked) {
        state.loadSeq = (state.loadSeq || 0) + 1;
        state.entries = [];
        state.selectedId = null;
        state.loaded = false;
        state.loadingPromise = null;
        state.pendingReload = false;
        clearSearch();
        renderList();
        return;
      }
      if (!state.loaded) {
        loadEntries();
        return;
      }
      renderList();
    }

    document.addEventListener('keydown', onDocKeyDown);

    App.openDataVault = openDataVault;

    ctx.openDataVault = openDataVault;
    ctx.closeDataVaultTab = closeDataVaultTab;
    ctx.disposeDataVault = disposeDataVault;
    ctx.onVaultStatusChanged = onVaultStatusChanged;
    ctx.loadDataEntries = loadEntries;
  });
})();
