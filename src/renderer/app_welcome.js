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

    var openTerminal = ctx.openTerminal;
    var openConnection = ctx.openConnection;
    var openConnectionDialog = ctx.openConnectionDialog;
    var openSecurityModal = ctx.openSecurityModal;
    var connProtocol = ctx.connProtocol;
    var protocolLabel = ctx.protocolLabel;
    var connTarget = ctx.connTarget;
    var authLabel = ctx.authLabel;
    var isSecureLevel = ctx.isSecureLevel;
    var securityLevelLabel = ctx.securityLevelLabel;
    var modeDetail = ctx.modeDetail;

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
            el('button', { className: 'btn', type: 'button', text: '数据保险箱', disabled: locked, onclick: function () { if (ctx.openDataVault) ctx.openDataVault(); } }),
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
      var lastUsed = App.connectionLastUsed || {};
      function usedTime(c) {
        var ms = Date.parse(String(lastUsed[c.id] || ''));
        return isFinite(ms) ? ms : 0;
      }
      var recent = App.connections.slice().sort(function (a, b) {
        var ua = usedTime(a), ub = usedTime(b);
        if (ua !== ub) return ub - ua;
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
        list.appendChild(el('div', {
          className: 'recent-item',
          title: '点击打开连接',
          onclick: function (e) {
            if (e.target && e.target.closest && e.target.closest('button')) return;
            openConnection(c);
          }
        }, [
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

    ctx.renderWelcome = renderWelcome;
  });
})();
