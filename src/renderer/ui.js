'use strict';

(function () {
  var modalStack = [];

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (v === undefined || v === null || v === false) return;
        if (k === 'className' || k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k === 'title') node.title = v;
        else if (k === 'dataset') { Object.keys(v).forEach(function (dk) { node.dataset[dk] = v[dk]; }); }
        else if (k === 'style' && typeof v === 'object') { Object.keys(v).forEach(function (sk) { node.style[sk] = v[sk]; }); }
        else if (k.indexOf('on') === 0 && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'disabled' || k === 'checked' || k === 'selected' || k === 'readOnly') { if (v) node.setAttribute(k.toLowerCase(), ''); node[k] = !!v; }
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      });
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    if (children === undefined || children === null) return;
    if (!Array.isArray(children)) children = [children];
    children.forEach(function (c) {
      if (c === undefined || c === null || c === false) return;
      if (Array.isArray(c)) { appendChildren(node, c); return; }
      if (typeof c === 'string' || typeof c === 'number') node.appendChild(document.createTextNode(String(c)));
      else node.appendChild(c);
    });
  }

  function escapeHtml(s) {
    return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return Math.round(n) + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
    return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
  }

  function fmtTime(ms) {
    if (!ms) return '—';
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '—';
    function p(x) { return x < 10 ? '0' + x : '' + x; }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function fmtDuration(sec) {
    if (!isFinite(sec) || sec < 0) return '--:--';
    sec = Math.round(sec);
    if (sec < 60) return sec + ' 秒';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
    return Math.floor(sec / 3600) + ' 小时 ' + Math.floor((sec % 3600) / 60) + ' 分';
  }

  // ==================== Toast ====================

  function toast(message, type, duration) {
    var root = document.getElementById('toast-root');
    if (!root) return;
    type = type || 'info';
    var node = el('div', { className: 'toast toast-' + type }, [
      el('span', { className: 'toast-dot' }),
      el('span', { className: 'toast-text', text: String(message) })
    ]);
    root.appendChild(node);
    requestAnimationFrame(function () { node.classList.add('show'); });
    var timer = setTimeout(function () { remove(); }, duration || (type === 'error' ? 6000 : 3400));
    function remove() {
      clearTimeout(timer);
      if (!node.parentNode) return;
      node.classList.remove('show');
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 220);
    }
    node.addEventListener('click', remove);
  }

  // ==================== Modal ====================

  function showModal(opts) {
    opts = opts || {};
    var root = document.getElementById('modal-root');
    var backdrop = el('div', { className: 'modal-backdrop' });
    var dialog = el('div', { className: 'modal ' + (opts.className || ''), role: 'dialog', 'aria-modal': 'true' });
    var head = el('div', { className: 'modal-head' }, [
      el('h3', { className: 'modal-title', text: opts.title || '' })
    ]);
    var body = el('div', { className: 'modal-body' });
    if (typeof opts.content === 'string') body.innerHTML = opts.content;
    else appendChildren(body, opts.content);
    var footer = el('div', { className: 'modal-foot' });
    dialog.appendChild(head);
    dialog.appendChild(body);
    if (opts.footer !== false) dialog.appendChild(footer);
    backdrop.appendChild(dialog);

    var entry = {
      backdrop: backdrop, dialog: dialog, body: body, footer: footer, head: head,
      dismissible: opts.dismissible !== false, closed: false, onClose: opts.onClose || null
    };

    function close() {
      if (entry.closed) return;
      entry.closed = true;
      var i = modalStack.indexOf(entry);
      if (i >= 0) modalStack.splice(i, 1);
      backdrop.classList.remove('show');
      setTimeout(function () { if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop); }, 160);
      if (entry.onClose) { try { entry.onClose(); } catch (e) {} }
    }
    entry.close = close;
    entry.setTitle = function (t) { head.querySelector('.modal-title').textContent = t; };

    if (opts.dismissible !== false) {
      var x = el('button', { className: 'modal-close', type: 'button', title: '关闭', text: '×' });
      x.addEventListener('click', close);
      head.appendChild(x);
      backdrop.addEventListener('mousedown', function (e) { if (e.target === backdrop) close(); });
    }
    if (opts.footer !== false) appendChildren(footer, opts.footer || []);
    if (!opts.footer || (Array.isArray(opts.footer) && opts.footer.length === 0)) footer.style.display = 'none';

    root.appendChild(backdrop);
    modalStack.push(entry);
    requestAnimationFrame(function () {
      backdrop.classList.add('show');
      var focusEl = dialog.querySelector('[data-autofocus]') || dialog.querySelector('input:not([type=checkbox]):not([type=radio]), select, textarea, button.primary');
      if (focusEl) { try { focusEl.focus(); if (focusEl.select && focusEl.tagName === 'INPUT' && focusEl.type !== 'checkbox') focusEl.select(); } catch (e) {} }
    });
    return entry;
  }

  function topDismissible() {
    for (var i = modalStack.length - 1; i >= 0; i--) {
      if (modalStack[i].dismissible) return modalStack[i];
    }
    return null;
  }

  function confirmDialog(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var settled = false;
      var m;
      var cancelBtn = el('button', { className: 'btn', type: 'button', text: opts.cancelText || '取消' });
      var okBtn = el('button', { className: 'btn ' + (opts.danger ? 'btn-danger' : 'btn-primary'), type: 'button', text: opts.confirmText || '确定', 'data-autofocus': '' });
      cancelBtn.addEventListener('click', function () { m.close(); });
      okBtn.addEventListener('click', function () { settled = true; m.close(); resolve(true); });
      var content = el('div', { className: 'confirm-box' }, [
        el('p', { className: 'confirm-text', text: opts.message || '' }),
        opts.detail ? el('p', { className: 'confirm-detail', text: opts.detail }) : null
      ]);
      m = showModal({
        title: opts.title || '请确认', content: content, footer: [cancelBtn, okBtn],
        dismissible: opts.dismissible !== false,
        onClose: function () { if (!settled) resolve(false); }
      });
    });
  }

  function promptDialog(opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var settled = false;
      var m;
      var input = el('input', {
        className: 'input', type: opts.type || 'text', value: opts.value || '', placeholder: opts.placeholder || '',
        autocomplete: 'off', spellcheck: 'false', 'data-autofocus': ''
      });
      var err = el('div', { className: 'form-error' });
      var label = el('label', { className: 'field' }, [
        el('span', { className: 'field-label', text: opts.label || '' }), input
      ]);
      if (opts.hint) label.appendChild(el('span', { className: 'field-hint', text: opts.hint }));
      label.appendChild(err);
      var cancelBtn = el('button', { className: 'btn', type: 'button', text: opts.cancelText || '取消' });
      var okBtn = el('button', { className: 'btn btn-primary', type: 'button', text: opts.confirmText || '确定' });
      function submit() {
        var value = input.value;
        if (opts.validate) {
          var msg = opts.validate(value);
          if (msg) { err.textContent = msg; input.focus(); return; }
        }
        settled = true;
        m.close();
        resolve(value);
      }
      cancelBtn.addEventListener('click', function () { m.close(); });
      okBtn.addEventListener('click', submit);
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      input.addEventListener('input', function () { err.textContent = ''; });
      m = showModal({
        title: opts.title || '', content: label, footer: [cancelBtn, okBtn],
        onClose: function () { if (!settled) resolve(null); }
      });
    });
  }

  function hostKeyDialog(err) {
    var d = err.details || {};
    var isChanged = err.code === 'HOST_KEY_CHANGED';
    var isRevoked = err.code === 'HOST_KEY_REVOKED';
    var content = [];
    if (isChanged || isRevoked) {
      content.push(el('div', { className: 'alert alert-danger' }, [
        el('strong', { text: isRevoked ? '该主机密钥已被标记为吊销。' : '主机密钥与本地记录不一致！' }),
        el('p', { text: '这可能意味着服务器重装过系统，也可能存在中间人攻击。请通过可信渠道核对下面的新指纹后再决定。' })
      ]));
    } else {
      content.push(el('div', { className: 'alert alert-info' }, [
        el('p', { text: '这是首次连接到该主机，尚无法通过 known_hosts 验证其身份。请核对指纹是否与服务器管理员提供的一致。' })
      ]));
    }
    content.push(el('div', { className: 'kv-list' }, [
      el('div', { className: 'kv' }, [el('span', { className: 'kv-k', text: '主机' }), el('span', { className: 'kv-v mono', text: (d.host || '') + ':' + (d.port || 22) })]),
      el('div', { className: 'kv' }, [el('span', { className: 'kv-k', text: '密钥类型' }), el('span', { className: 'kv-v mono', text: d.keyType || '未知' })]),
      el('div', { className: 'kv' }, [el('span', { className: 'kv-k', text: isChanged ? '新指纹' : '指纹' }), el('span', { className: 'kv-v mono fp', text: d.fingerprint || '未知' })])
    ]));
    if (isChanged && Array.isArray(d.expectedFingerprints) && d.expectedFingerprints.length) {
      content.push(el('div', { className: 'field-label', text: '本地已记录的指纹' }));
      content.push(el('div', { className: 'fp-list' }, d.expectedFingerprints.map(function (f) {
        return el('div', { className: 'mono', text: f });
      })));
    }
    if (d.expected && d.expected.length) {
      content.push(el('div', { className: 'field-label', text: '本地已记录的密钥' }));
      content.push(el('pre', { className: 'code-block', text: d.expected.join('\n') }));
    }
    return new Promise(function (resolve) {
      var settled = false;
      var m;
      var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消连接' });
      var okBtn = el('button', { className: 'btn ' + (isChanged || isRevoked ? 'btn-danger' : 'btn-primary'), type: 'button', text: isChanged ? '替换密钥并继续' : (isRevoked ? '忽略吊销并继续' : '信任并继续') });
      cancelBtn.addEventListener('click', function () { m.close(); });
      okBtn.addEventListener('click', function () { settled = true; m.close(); resolve(true); });
      m = showModal({
        title: isChanged || isRevoked ? '主机密钥校验失败' : '确认主机身份', content: content,
        footer: [cancelBtn, okBtn], dismissible: true, className: 'modal-wide',
        onClose: function () { if (!settled) resolve(false); }
      });
    });
  }

  function secretDialog(opts) {
    return promptDialog({
      title: opts.title || '输入凭据',
      label: opts.label || '密码',
      type: 'password',
      placeholder: opts.placeholder || '',
      hint: opts.hint || '仅用于本次连接，不会保存；保存到保险箱请在编辑连接中设置。',
      confirmText: '连接'
    });
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      var top = topDismissible();
      if (top) { e.preventDefault(); top.close(); }
    }
  });

  window.UI = {
    el: el, appendChildren: appendChildren, escapeHtml: escapeHtml,
    fmtBytes: fmtBytes, fmtTime: fmtTime, fmtDuration: fmtDuration,
    toast: toast, showModal: showModal, confirmDialog: confirmDialog, promptDialog: promptDialog,
    hostKeyDialog: hostKeyDialog, secretDialog: secretDialog,
    closeAllModals: function () { modalStack.slice().reverse().forEach(function (m) { if (m.dismissible) m.close(); }); }
  };
})();
