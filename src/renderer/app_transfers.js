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

    function jobFileNames(job) {
      var names = [];
      (job.sources || []).forEach(function (src) {
        var s = String(src || '').replace(/[\\/]+$/, '');
        if (!s) return;
        var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        var name = i >= 0 ? s.slice(i + 1) : s;
        if (name) names.push(name);
      });
      if (names.length === 1 && job.targetName) return [job.targetName];
      return names;
    }

    function jobNameSummary(job) {
      var names = jobFileNames(job);
      if (!names.length) return '';
      if (names.length <= 2) return names.join('、');
      return names.slice(0, 2).join('、') + ' 等';
    }

    function jobNamesText(names, max) {
      if (!names.length) return '';
      if (!max || names.length <= max) return names.join('、');
      return names.slice(0, max).join('、') + ' 等 ' + names.length + ' 个';
    }

    function jobMeta(job) {
      if (job.status === 'running') {
        var remain = job.speed > 0 ? (job.totalBytes - job.doneBytes) / job.speed : Infinity;
        var names = jobFileNames(job);
        var current = job.currentFile ? String(job.currentFile) : '';
        if (current && names.length === 1 && current === names[0]) current = '';
        return UI.fmtBytes(job.doneBytes) + ' / ' + UI.fmtBytes(job.totalBytes) +
          (job.speed > 0 ? ' · ' + UI.fmtBytes(job.speed) + '/s · 剩余 ' + UI.fmtDuration(remain) : '') +
          (current ? ' · ' + current : '');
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
      var prefix = job.type === 'upload' ? '↑ 上传 ' : '↓ 下载 ';
      var names = jobFileNames(job);
      if (names.length === 1) return prefix + names[0];
      var summary = jobNameSummary(job);
      return prefix + job.sourceCount + ' 项' + (summary ? ' · ' + summary : '');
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
      var names = jobFileNames(job);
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

      var namesText = jobNamesText(names, 20);
      return el('div', {
        className: 'transfer-item status-' + job.status,
        title: (isUpload ? '上传到 ' : '下载到 ') + job.targetDir + (namesText ? ' · ' + namesText : '')
      }, [
        el('div', { className: 'transfer-line' }, [
          el('strong', { className: 'transfer-title', text: title, title: namesText || title }),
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
      // 默认勾选：同类冲突自动沿用本次处理方式，避免批量上传/下载时反复弹窗
      var applyAll = el('input', { type: 'checkbox', checked: true });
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

    ctx.loadTransfers = loadTransfers;
    ctx.onTransferUpdate = onTransferUpdate;
    ctx.renderTransferDrawer = renderTransferDrawer;
    ctx.openTransferModal = openTransferModal;
  });
})();
