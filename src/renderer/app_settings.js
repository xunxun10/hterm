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

    var updateVaultPill = ctx.updateVaultPill;
    var isSecureLevel = ctx.isSecureLevel;
    var securityLevelLabel = ctx.securityLevelLabel;
    var modeDetail = ctx.modeDetail;
    var ensureVaultUnlocked = ctx.ensureVaultUnlocked;
    var openSecurityModal = ctx.openSecurityModal;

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

    function rightClickOption(key, title, desc) {
      var current = App.terminalRightClick === 'copy' ? 'copy' : 'menu';
      var active = current === key;
      var btn = el('button', {
        className: 'choice-option' + (active ? ' active' : ''), type: 'button', role: 'radio',
        'aria-checked': active ? 'true' : 'false', dataset: { terminalRightClick: key }
      }, [
        el('span', { className: 'choice-option-text' }, [
          el('span', { className: 'choice-option-title', text: title }),
          el('span', { className: 'choice-option-desc', text: desc })
        ]),
        el('span', { className: 'choice-option-check', text: '✓', 'aria-hidden': 'true' })
      ]);
      btn.addEventListener('click', function () { App.setTerminalRightClick(key); });
      return btn;
    }

    function buildSettingsGeneral(goSecurity) {
      var info = App.appInfo || {};
      var st = App.vaultStatus || {};
      var locked = !!st.locked;
      var vaultLocked = !locked && !!st.vaultLocked;
      var statusText = locked ? '已锁定' : (st.hasMaster && vaultLocked ? '保险箱已锁定' : '已解锁');
      return el('div', { className: 'settings-content' }, [
        el('div', { className: 'settings-heading', text: '通用' }),
        el('p', { className: 'settings-lead', text: '切换主题皮肤与终端右键行为，查看保险箱状态，以及应用数据和日志的保存位置。' }),

        el('div', { className: 'settings-block-title', text: '外观' }),
        el('div', { className: 'settings-card' }, [
          el('div', { className: 'theme-options', role: 'radiogroup', 'aria-label': '主题皮肤' }, [
            themeOption('dark', '深色', '默认 · 深邃蓝黑'),
            themeOption('light', '淡色', '清爽浅色，柔和护眼')
          ])
        ]),

        el('div', { className: 'settings-block-title', text: '终端右键功能' }),
        el('div', { className: 'settings-card' }, [
          el('div', { className: 'choice-options', role: 'radiogroup', 'aria-label': '终端右键功能' }, [
            rightClickOption('menu', '弹出菜单', '右键显示粘贴、上传文件、下载文件'),
            rightClickOption('copy', '复制/粘贴', '有选中文本时复制，否则粘贴')
          ]),
          el('p', { className: 'muted small', text: '终端中键始终粘贴剪贴板内容；选中文本自动复制保持不变。' })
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
          helpFaq('传输时遇到同名文件怎么办？', '传输队列会弹出冲突处理窗口，可以逐项选择跳过、自动重命名或覆盖；窗口默认勾选“对本任务后续所有冲突使用相同处理方式”，取消勾选后才会逐个询问。'),
          helpFaq('标签栏右侧的搜索框和 ⇅ 图标有什么用？', '直接在搜索框输入名称、主机、用户名、分组或端口，下方实时列出匹配的连接（点击后列出全部，不弹出额外输入框），输入数字时优先显示主机末段数字完全匹配的连接，点击或按 Enter 即可打开连接（已有终端标签时直接切换）；⇅ 图标为当前 SSH 标签在终端下方打开并同步当前目录的文件传输面板。原标签下方的信息条已省略，右键标签可以清屏、重连或关闭标签。'),
          helpFaq('如何切换主题皮肤？', '打开“设置 → 通用”，在“外观”中选择“深色”或“淡色”即可立即切换；选择会保存到数据目录的 ui-state.json，重启后自动恢复，终端配色也会同步切换。'),
          helpFaq('终端的复制粘贴和右键菜单怎么用？', '选中文本后会自动复制，中键点击终端可粘贴剪贴板内容；右键默认弹出菜单（粘贴、上传文件、下载文件），可在“设置 → 通用 → 终端右键功能”中切换为“复制/粘贴”模式（有选区时复制，无选区时粘贴）。Ctrl+Shift+C/V 与 Shift+Insert 快捷键始终可用。'),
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

    ctx.openSettingsModal = openSettingsModal;
    ctx.openSystemDir = openSystemDir;
  });
})();
