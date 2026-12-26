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

    var connProtocol = ctx.connProtocol;
    var protocolLabel = ctx.protocolLabel;
    var connTarget = ctx.connTarget;
    var openConnection = ctx.openConnection;
    var ensureConnectionUnlocked = ctx.ensureConnectionUnlocked;
    var showUnlockModal = ctx.showUnlockModal;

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
      ctx.closeActionMenu();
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

    ctx.openConnFilter = openConnFilter;
    ctx.onConnFilterInput = onConnFilterInput;
    ctx.onConnFilterKeydown = onConnFilterKeydown;
    ctx.closeConnFilter = closeConnFilter;
  });
})();
