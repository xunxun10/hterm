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

    var vaultUnlockPrompt = null;

    // ==================== 保险箱状态 / UI ====================

    function isSecureLevel(status) {
      return !!(status && (status.hasMaster || status.unlockMode === 'master'));
    }

    function securityLevelLabel(status) {
      if (!status) return '';
      return isSecureLevel(status) ? '安全模式' : '需加固';
    }

    function formatAutoLockTime(status) {
      if (!status || !status.autoLockAt) return '';
      var d = new Date(status.autoLockAt);
      if (isNaN(d.getTime())) return '';
      function pad(n) { return n < 10 ? '0' + n : String(n); }
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    function autoLockText(status) {
      var time = formatAutoLockTime(status);
      return time ? '下次自动锁定时间：' + time : '12 小时后自动锁定';
    }

    function modeDetail(status) {
      if (!status) return '';
      if (status.locked) return '保险箱已锁定，内存中的凭据已清除。';
      if (isSecureLevel(status)) {
        if (status.vaultLocked) {
          return '安全级别为安全模式：主密码用于保护保险箱中的连接凭据与数据保险箱的值。普通连接以及数据保险箱的名称、备注可直接查看；打开保险箱连接、读取/修改数据保险箱的值或删除条目时才需要输入主密码解密，解锁 12 小时后自动锁定。自动锁定后，已打开的 SSH/SFTP 会话和终端历史会保留，输入与文件操作需重新解锁。';
        }
        var lockText = status.hasMaster && formatAutoLockTime(status)
          ? '下次自动锁定时间：' + formatAutoLockTime(status) + '（解锁后 12 小时）'
          : '12 小时后自动锁定';
        return '安全级别为安全模式：保险箱已解锁，' + lockText + '；自动锁定后已打开的 SSH/SFTP 会话会保留并冻结输入。普通连接以及数据保险箱的名称、备注无需主密码；读取或修改数据保险箱的值、删除条目、打开其他保险箱连接时会复用本次解锁。';
      }
      if (status.normalUnlockMode === 'safe_storage' || status.unlockMode === 'safe_storage') return '安全级别为“需加固”：未设置主密码，普通连接与保险箱均使用操作系统安全存储自动解密（' + (status.safeBackend || 'system') + '）。它只能防止凭据明文落盘，不能防御本机恶意程序；设置主密码可保护放入保险箱的连接。';
      return '安全级别为“需加固”：未设置主密码，普通连接与保险箱均使用设备绑定的 AES-256-GCM 自动解密。设备绑定只能防止凭据以明文落盘，不能替代主密码；设置主密码可保护放入保险箱的连接。';
    }

    function updateVaultPill(status) {
      App.vaultStatus = status;
      var pill = App.els['vault-pill'];
      var btn = App.els['btn-vault-pill'];
      var lockBtn = App.els['btn-lock'];
      if (!pill) {
        if (typeof App.refreshVaultLockUi === 'function') App.refreshVaultLockUi();
        return;
      }
      var normalLocked = !!status.locked;
      var vaultLocked = !normalLocked && !!status.vaultLocked;
      var vaultUnlocked = !normalLocked && !status.vaultLocked;
      pill.classList.toggle('locked', !vaultUnlocked);
      pill.classList.toggle('unlocked', vaultUnlocked);
      pill.classList.toggle('general', false);
      pill.querySelector('.pill-text').textContent = vaultUnlocked ? '保险箱已解锁' : '保险箱已锁定';
      if (normalLocked) btn.title = '保险箱已锁定，请先解锁';
      else if (vaultLocked) btn.title = status.hasMaster ? '保险箱已锁定，打开保险箱连接时输入主密码解锁' : '保险箱已锁定，点击自动解锁';
      else btn.title = '保险箱已解锁' + (status.hasMaster ? '，' + autoLockText(status) : '');
      lockBtn.disabled = normalLocked || vaultLocked || !status.hasMaster;
      lockBtn.title = !status.hasMaster ? '未设置主密码，保险箱使用自动解锁' : (vaultLocked ? '保险箱已锁定' : '锁定保险箱');
      var newBtn = App.els['btn-new-conn'];
      var newTop = App.els['btn-new-conn-top'];
      if (newBtn) newBtn.disabled = normalLocked;
      if (newTop) newTop.disabled = normalLocked;
      var selectBtn = App.els['btn-select-conn'];
      if (selectBtn) selectBtn.disabled = normalLocked;
      var dataVaultBtn = App.els['btn-data-vault'];
      if (dataVaultBtn) {
        dataVaultBtn.disabled = normalLocked;
        dataVaultBtn.title = normalLocked
          ? '保险箱已锁定，请先解锁'
          : '数据保险箱：名称与备注无需主密码即可查看搜索，值加密保存，复制、查看或修改值以及删除条目需解锁';
      }
      if (normalLocked) { App.selectMode = false; App.selectedConnIds = {}; }
      if (typeof App.refreshVaultLockUi === 'function') App.refreshVaultLockUi();
      if (typeof ctx.onVaultStatusChanged === 'function') ctx.onVaultStatusChanged(status);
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
      await ctx.loadConnections();
      await ctx.loadTransfers();
      ctx.renderTabs();
      ctx.updateViews();
      ctx.processNextSshLink();
    }

    function resetWorkspace() {
      if (typeof ctx.disposeDataVault === 'function') ctx.disposeDataVault();
      App.terminalTabs.disposeAll();
      App.sftpTabs.disposeAll();
      App.tabs = [{ id: 'welcome', type: 'welcome', title: '欢迎', icon: '◆', closable: false, status: '' }];
      App.activeTabId = 'welcome';
      App.transferJobs.clear();
      App.connections = [];
      App.selectMode = false;
      App.selectedConnIds = {};
      App.conflictModalJobId = null;
      ctx.renderTabs();
      ctx.updateViews();
      ctx.renderSidebar();
      ctx.renderWelcome();
      ctx.renderTransferDrawer();
    }

    function confirmLockVaultDialog() {
      return new Promise(function (resolve) {
        var settled = false;
        var disconnectCheck = el('input', { type: 'checkbox' });
        var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消' });
        var okBtn = el('button', { className: 'btn btn-primary', type: 'button', text: '锁定', 'data-autofocus': '' });
        var modal = null;
        function finish(result) {
          if (settled) return;
          settled = true;
          if (modal && !modal.closed) modal.close();
          resolve(result);
        }
        cancelBtn.addEventListener('click', function () { finish({ confirmed: false }); });
        okBtn.addEventListener('click', function () {
          finish({ confirmed: true, disconnectSessions: !!disconnectCheck.checked });
        });
        var content = el('div', { className: 'confirm-box' }, [
          el('p', { className: 'confirm-text', text: '锁定后将清除内存中的保险箱密码，保险箱连接需要重新输入主密码解锁。' }),
          el('p', { className: 'confirm-detail', text: '已打开的 SSH/SFTP 会话和终端历史会保留，但输入和新的文件操作会暂停，解锁后可原地继续；普通连接不受影响。' }),
          el('label', { className: 'checkline' }, [disconnectCheck, ' 同时断开保险箱相关 SSH 会话、取消相关传输并关闭远程桌面窗口'])
        ]);
        modal = UI.showModal({
          title: '锁定保险箱', content: content, footer: [cancelBtn, okBtn],
          dismissible: true,
          onClose: function () { if (!settled) { settled = true; resolve({ confirmed: false }); } }
        });
      });
    }

    async function lockVault() {
      if (!App.vaultStatus || App.vaultStatus.locked) return;
      if (!App.vaultStatus.hasMaster) { UI.toast('未设置主密码，保险箱使用自动解锁', 'info'); return; }
      if (App.vaultStatus.vaultLocked) { UI.toast('保险箱已锁定', 'info'); return; }
      var choice = await confirmLockVaultDialog();
      if (!choice || !choice.confirmed) return;
      var res = await call('vault:lock', { disconnectSessions: !!choice.disconnectSessions });
      if (!res.ok) { UI.toast(res.error.message, 'error'); return; }
      updateVaultPill(res.data);
      await ctx.loadConnections();
      ctx.renderWelcome();
      UI.toast(choice.disconnectSessions
        ? '保险箱已锁定，相关会话和传输已断开'
        : '保险箱已锁定，已有会话已冻结，解锁后可继续', 'success');
    }

    // 保险箱主密码解锁满 12 小时后由主进程自动锁定
    function onVaultAutoLocked(status) {
      if (status) updateVaultPill(status);
      UI.toast('保险箱已自动锁定，已有 SSH/SFTP 会话已冻结，输入前请重新输入主密码解锁', 'info', 5200);
      ctx.loadConnections();
      ctx.renderWelcome();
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
          await ctx.loadConnections();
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
          await ctx.loadConnections();
          var unlockTime = formatAutoLockTime(res.data);
          UI.toast('保险箱已解锁，' + (unlockTime ? '下次自动锁定时间：' + unlockTime : '12 小时后自动锁定'), 'success', 3600);
          finish(true);
        }
        submitBtn.addEventListener('click', function () { submit(); });
        cancelBtn.addEventListener('click', function () { finish(false); });
        input.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
        var content = el('div', { className: 'vault-unlock-box' }, [
          el('div', { className: 'alert alert-info', text: '保险箱已锁定，需要输入主密码解锁后才能继续。' }),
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
            ? (current.vaultLocked ? '主密码（保险箱当前已锁定，打开保险箱连接时输入主密码解密）' : '主密码（保险箱已解锁，' + autoLockText(current) + '）')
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
        await ctx.loadConnections();
      });
      modal = UI.showModal({
        title: '批量设置连接',
        content: content,
        footer: [reloadBtn, cancelBtn, saveBtn],
        dismissible: true,
        className: 'modal-wide modal-batch'
      });
    }

    ctx.isSecureLevel = isSecureLevel;
    ctx.securityLevelLabel = securityLevelLabel;
    ctx.modeDetail = modeDetail;
    ctx.updateVaultPill = updateVaultPill;
    ctx.onUnlocked = onUnlocked;
    ctx.resetWorkspace = resetWorkspace;
    ctx.lockVault = lockVault;
    ctx.onVaultAutoLocked = onVaultAutoLocked;
    ctx.ensureVaultUnlocked = ensureVaultUnlocked;
    ctx.ensureConnectionUnlocked = ensureConnectionUnlocked;
    ctx.showUnlockModal = showUnlockModal;
    ctx.openSecurityModal = openSecurityModal;
    ctx.openBatchConnectionsModal = openBatchConnectionsModal;
  });
})();
