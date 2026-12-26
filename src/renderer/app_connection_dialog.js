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
    var supportsRdp = ctx.supportsRdp;
    var isWindowsPlatform = ctx.isWindowsPlatform;
    var loadConnections = ctx.loadConnections;
    var ensureVaultUnlocked = ctx.ensureVaultUnlocked;

    function copyConnectionName(baseName, connections) {
      var raw = String(baseName || '').trim() || '连接';
      var match = /^(.*?)(?: 副本(?: (\d+))?)?$/.exec(raw);
      var root = match && match[1] ? match[1] : raw;
      var names = {};
      (connections || []).forEach(function (c) {
        names[String((c && c.name) || '').trim()] = true;
      });
      var candidate = root + ' 副本';
      var seq = 2;
      while (names[candidate]) {
        candidate = root + ' 副本 ' + seq;
        seq++;
      }
      return candidate;
    }

    async function openConnectionDialog(existing, onSaved, prefill, onClosed, options) {
      options = options || {};
      var copySource = options.copySource || null;
      var isCopy = !!copySource;
      if (isCopy) existing = null;
      if (!App.vaultStatus || App.vaultStatus.locked) { UI.toast('请先解锁保险箱', 'info'); return; }
      var unlockTarget = isCopy ? copySource : existing;
      if (unlockTarget && connectionNeedsVault(unlockTarget) && App.vaultStatus.vaultLocked) {
        var unlocked = await ensureVaultUnlocked();
        if (!unlocked) return;
        if (isCopy) copySource = (App.connections || []).find(function (x) { return x.id === copySource.id; }) || copySource;
        else existing = (App.connections || []).find(function (x) { return x.id === existing.id; }) || existing;
      }
      var isEdit = !!existing;
      var src = isCopy
        ? Object.assign({}, copySource, { name: copyConnectionName(copySource.name, App.connections) })
        : (existing || { name: '', group: '', protocol: 'ssh', domain: '', host: '', port: 22, username: '', authType: 'password', privateKeyPath: '', agent: '', rememberPassword: true, rememberPassphrase: true, inVault: true, jumpConnectionId: '', x11Forward: false, x11Display: '' });
      if (!isEdit && !isCopy && prefill && typeof prefill === 'object') {
        src.host = prefill.host || '';
        src.port = prefill.port || 22;
        src.username = prefill.username || '';
      }
      function defaultPortFor(p) {
        if (p === 'vnc') return 5900;
        if (p === 'rdp') return 3389;
        return 22;
      }
      var fromSshLink = !isEdit && !isCopy && !!prefill;
      var sshLinkNotice = fromSshLink ? '来自 ssh:// 链接：仅预填主机、端口和用户名，不会自动连接或执行链接中的任何路径与命令。' : '';
      var closedBySave = false;
      var form = el('form', { className: 'form-box', id: 'conn-form', autocomplete: 'off' });
      var saveBtn = null;
      function field(label, input, hint) {
        // 字段说明不直接占用界面空间，改为悬停在标题上时显示
        var labelEl = el('span', { className: 'field-label', text: label, title: hint || undefined });
        return el('label', { className: 'field' }, [labelEl, input]);
      }
      var errBox = el('div', { className: 'form-error conn-form-error' });
      var groupInput = el('input', { className: 'input', type: 'text', value: src.group || '', placeholder: '例如 生产 / 测试（可选）' });
      var nameInput = el('input', { className: 'input', type: 'text', value: src.name || '', placeholder: '例如 生产服务器（可选）' });
      var initialProtocol = connProtocol(src);
      var protocolOptions = [
        el('option', { value: 'ssh', text: 'SSH（终端与文件传输）' }),
        el('option', { value: 'vnc', text: 'VNC（远程画面）' })
      ];
      if (supportsRdp() || initialProtocol === 'rdp') protocolOptions.push(el('option', { value: 'rdp', text: 'Windows 远程桌面（RDP）' }));
      var protocolSelect = el('select', { className: 'input' }, protocolOptions);
      protocolSelect.value = initialProtocol;
      var protocolField = field('连接类型', protocolSelect);
      var protocolLabelEl = protocolField.querySelector('.field-label');
      form.appendChild(el('div', { className: 'form-grid two protocol-row' }, [protocolField]));

      var inVaultCheck = el('input', { type: 'checkbox' });
      inVaultCheck.checked = (isEdit || isCopy) ? !!src.inVault : true;
      var inVaultLabel = el('label', { className: 'checkline' }, [
        inVaultCheck,
        el('span', { text: '放入保险箱' })
      ]);

      var hostInput = el('input', { className: 'input mono', type: 'text', value: src.host || '', placeholder: 'IP/域名/范围，如 192.168.1.1-30', required: 'required', 'data-autofocus': '' });
      var portInput = el('input', { className: 'input mono', type: 'number', min: '1', max: '65535', value: String(src.port || defaultPortFor(initialProtocol)) });
      var userInput = el('input', { className: 'input mono', type: 'text', value: src.username || '', placeholder: '例如 root', required: 'required' });
      var userField = field('用户名 *', userInput);
      var userLabelEl = userField.querySelector('.field-label');

      // 第一行主机地址/用户名/端口，第二行认证方式/密码，第三行分组/名称；保持列宽对齐
      var hostField = field('主机地址 *', hostInput);
      var hostLabelEl = hostField.querySelector('.field-label');
      form.appendChild(el('div', { className: 'form-grid host-grid' }, [
        hostField,
        userField,
        field('端口', portInput)
      ]));
      // 下方仅在范围写法错误时显示提示，其余说明放在字段标题的 title 中
      var hostHint = el('div', { className: 'field-hint host-range-hint hidden' });
      form.appendChild(hostHint);

      // 跳板机（仅 SSH）：选择一个已保存的 SSH 连接作为跳板，跳板机自身可继续配置形成多级链
      var selfConnId = isEdit ? String(src.id || '') : '';
      function jumpLeadsToSelf(candidate) {
        var cur = candidate;
        var seen = {};
        while (cur) {
          var cid = String(cur.id || '');
          if (!cid || seen[cid]) break;
          seen[cid] = true;
          if (selfConnId && cid === selfConnId) return true;
          var nextId = String(cur.jumpConnectionId || '');
          if (!nextId) break;
          cur = (App.connections || []).find(function (x) { return x.id === nextId; }) || null;
        }
        return false;
      }
      var jumpCandidates = (App.connections || []).filter(function (x) {
        return connProtocol(x) === 'ssh' && !jumpLeadsToSelf(x);
      });
      var jumpOptions = [el('option', { value: '', text: '不使用跳板机' })].concat(jumpCandidates.map(function (x) {
        var label = (x.name || x.host || '') + '（' + (x.username || '') + '@' + (x.host || '') + ':' + (x.port || 22) + '）';
        return el('option', { value: x.id, text: label });
      }));
      var jumpSelect = el('select', { className: 'input' }, jumpOptions);
      jumpSelect.value = src.jumpConnectionId && jumpCandidates.some(function (x) { return x.id === src.jumpConnectionId; }) ? src.jumpConnectionId : '';
      var jumpField = field('跳板机（可选）', jumpSelect, '先连接到选中的已保存 SSH 连接，再通过 direct-tcpip 转发到当前目标；跳板机自身也可继续配置跳板机，形成多级跳板。需要先信任跳板机的主机密钥。');
      var jumpRow = el('div', { className: 'form-grid jump-row' }, [jumpField]);
      form.appendChild(jumpRow);

      // 认证方式与密码区
      function shareRefOf(x) {
        var ref = String((x && x.username) || '') + '@' + String((x && x.host) || '');
        return /^[^@\s]+@[^@\s]+$/.test(ref) ? ref : '';
      }
      var otherShareRefCounts = {};
      (App.connections || []).forEach(function (x) {
        if (isEdit && x.id === src.id) return;
        var ref = shareRefOf(x);
        if (ref) otherShareRefCounts[ref] = (otherShareRefCounts[ref] || 0) + 1;
      });
      var srcShareRef = shareRefOf(src);
      var passwordCandidates = (App.connections || []).filter(function (x) {
        if (x.id === src.id) return false;
        if (connProtocol(x) !== 'ssh') return false;
        if ((x.authType || 'password') !== 'password') return false;
        var ref = shareRefOf(x);
        var comparable = !!ref && ref !== srcShareRef && otherShareRefCounts[ref] === 1;
        if (!comparable && !(src.passwordFrom && x.id === src.passwordFrom)) return false;
        return !!x.hasPassword || !!(src.passwordFrom && x.id === src.passwordFrom);
      });
      var linkedSource = src.passwordFrom ? (App.connections || []).find(function (x) { return x.id === src.passwordFrom; }) : null;
      var linkedName = linkedSource ? (linkedSource.name || linkedSource.host) : '';
      var authSelect = el('select', { className: 'input' }, [
        el('option', { value: 'password', text: '密码' }),
        el('option', { value: 'share', text: '使用其他主机密码', disabled: !passwordCandidates.length }),
        el('option', { value: 'key', text: '私钥文件' }),
        el('option', { value: 'agent', text: 'ssh-agent' })
      ]);
      authSelect.value = src.authType === 'password' && linkedSource ? 'share' : (src.authType || 'password');

      var pwdPlaceholder = (isEdit || isCopy) && src.hasPassword && !src.passwordFrom
        ? (isCopy ? '已保存密码，留空则复制原连接密码' : '已保存密码，留空则保持不变')
        : '输入密码（留空则不保存）';
      var pwdInput = el('input', { className: 'input', type: 'password', placeholder: pwdPlaceholder, autocomplete: 'new-password' });
      var pwdField = field('密码', pwdInput);
      var pwdLabelEl = pwdField.querySelector('.field-label');
      var shareSelect = el('select', { className: 'input' }, passwordCandidates.map(function (x) {
        var baseLabel = x.name || x.host;
        var target = x.username + '@' + x.host;
        return el('option', {
          value: x.id,
          text: baseLabel === target ? target + ':' + x.port : baseLabel + '（' + target + ':' + x.port + '）'
        });
      }));
      if (src.passwordFrom && passwordCandidates.some(function (x) { return x.id === src.passwordFrom; })) shareSelect.value = src.passwordFrom;
      var shareField = field('来源主机', shareSelect);
      var shareLabelEl = shareField.querySelector('.field-label');
      var authField = field('认证方式', authSelect);
      var domainInput = el('input', { className: 'input mono', type: 'text', value: src.domain || '', placeholder: '可选，例如 CONTOSO' });
      var domainField = field('域（可选）', domainInput);
      var authRow = el('div', { className: 'form-grid two auth-row' }, [
        authField,
        pwdField,
        shareField,
        domainField
      ]);
      form.appendChild(authRow);
      var clearPwd = el('input', { type: 'checkbox' });
      var pwdSection = el('div', { className: 'auth-section' });
      var pwdChecks = el('div', { className: 'check-row' }, [
        (isEdit || isCopy) && src.hasPassword && !src.passwordFrom ? el('label', { className: 'checkline' }, [clearPwd, isCopy ? ' 不复制已保存的密码' : ' 清除已保存的密码']) : null
      ]);
      pwdSection.appendChild(pwdChecks);
      form.appendChild(pwdSection);

      // 私钥区
      var keyInput = el('input', { className: 'input mono', type: 'text', value: src.privateKeyPath || '', placeholder: '例如 ~/.ssh/id_ed25519' });
      var pickBtn = el('button', { className: 'btn btn-sm', type: 'button', text: '选择文件…' });
      pickBtn.addEventListener('click', async function () {
        var r = await call('dialog:pick-key');
        if (r.ok && r.data.path) keyInput.value = r.data.path;
      });
      var keyRow = el('div', { className: 'input-with-btn' }, [keyInput, pickBtn]);
      var passPlaceholder = (isEdit || isCopy) && src.hasPassphrase
        ? (isCopy ? '已保存口令，留空则复制原连接口令' : '已保存口令，留空则保持不变')
        : '私钥口令（未加密可留空）';
      var passInput = el('input', { className: 'input', type: 'password', placeholder: passPlaceholder, autocomplete: 'new-password' });
      var clearPass = el('input', { type: 'checkbox' });
      var keySection = el('div', { className: 'auth-section' });
      keySection.appendChild(field('私钥文件', keyRow, '支持 OpenSSH 格式的 RSA / ECDSA / Ed25519 私钥；文件本身不会被复制。'));
      var passField = field('私钥口令', passInput);
      var passLabelEl = passField.querySelector('.field-label');
      keySection.appendChild(passField);
      var keyChecks = el('div', { className: 'check-row' }, [
        (isEdit || isCopy) && src.hasPassphrase ? el('label', { className: 'checkline' }, [clearPass, isCopy ? ' 不复制已保存的口令' : ' 清除已保存的口令']) : null
      ]);
      keySection.appendChild(keyChecks);

      // Agent 区
      var agentInput = el('input', { className: 'input mono', type: 'text', value: src.agent || '', placeholder: App.appInfo && App.appInfo.agentPath ? App.appInfo.agentPath : '默认 agent（未检测到 SSH_AUTH_SOCK）' });
      var agentHint = (App.appInfo && App.appInfo.agentPath
        ? '留空使用默认 agent：' + App.appInfo.agentPath
        : '未检测到默认 agent，请确认 ssh-agent 已运行（设置 SSH_AUTH_SOCK）或手动填写路径。') + ' 使用 ssh-agent 中已加载的密钥认证，不需要在软件内保存密码或私钥口令。';
      var agentSection = el('div', { className: 'auth-section' });
      agentSection.appendChild(field('Agent 路径（可选）', agentInput, agentHint));
      var agentChecks = el('div', { className: 'check-row' });
      agentSection.appendChild(agentChecks);

      // X11 转发区（仅 SSH）：由主进程通过 x11 通道把远端图形程序转接到隔离或本机 X 服务器
      var hasManagedX11 = !!(App.appInfo && App.appInfo.supportsManagedX11);
      var x11Check = el('input', { type: 'checkbox' });
      x11Check.checked = !!src.x11Forward;
      var x11Label = el('label', { className: 'checkline' }, [x11Check, el('span', { text: '启用 X11 转发' })]);
      var x11DisplayInput = el('input', {
        className: 'input mono', type: 'text', value: src.x11Display || '',
        placeholder: hasManagedX11 ? '留空使用 HTerm 隔离 X 显示（内置 X 服务器）' : '留空使用系统 DISPLAY；例如 :0 或 127.0.0.1:0',
        spellcheck: 'false'
      });
      var x11DisplayHint = hasManagedX11
        ? '留空时由 HTerm 为当前 SSH 会话启动独立隔离的 X 服务器：随机认证 cookie、会话结束自动关闭、默认禁用剪贴板共享；请保持系统防火墙开启，不要放行外部入站。填写 :0 等则改用本机已有 X 服务器，隔离较弱。'
        : '留空使用环境变量 DISPLAY，未设置时默认 :0；也可填写 :0、127.0.0.1:0、[::1]:0 等。常见 Linux 桌面（X11 或带 Xwayland 的 Wayland）通常已自带 X 服务器，无需额外安装；无图形界面的环境需自行准备。端口按 6000+显示编号计算，Linux/macOS 优先连接本地 Unix socket。';
      var x11DisplayField = field('本地 X 显示（可选）', x11DisplayInput, x11DisplayHint);
      var x11Hint = el('div', { className: 'field-hint', text: x11DisplayHint });
      var x11Section = el('div', { className: 'auth-section' });
      var x11Checks = el('div', { className: 'check-row' }, [x11Label]);
      x11Section.appendChild(x11Checks);
      x11Section.appendChild(x11DisplayField);
      x11Section.appendChild(x11Hint);
      function updateX11Fields() {
        x11DisplayField.classList.toggle('hidden', !x11Check.checked);
        x11Hint.classList.toggle('hidden', !x11Check.checked);
      }
      x11Check.addEventListener('change', updateX11Fields);
      x11Label.title = hasManagedX11
        ? '通过 SSH 将远端图形程序连接到 HTerm 内置的隔离 X 服务器（每个会话独立实例、随机认证 cookie、禁用剪贴板共享）；也可填写本机 X 显示地址改用已有 X 服务器。仅建议对可信服务器启用。'
        : '通过 SSH 将远端图形程序连接到本机 X 服务器（如 VcXsrv、Xming、XQuartz 或 Linux 桌面 X 服务）。常见 Linux 桌面（X11 或带 Xwayland 的 Wayland）通常已自带，无需额外安装；无图形界面的环境需自行准备并确保 X 服务器已启动。X11 协议隔离较弱，不建议对不信任的服务器启用。';
      x11Check.title = x11Label.title;
      updateX11Fields();

      form.appendChild(keySection);
      form.appendChild(agentSection);
      form.appendChild(x11Section);
      form.appendChild(el('div', { className: 'form-grid two conn-name-row' }, [
        field('分组', groupInput),
        field('名称', nameInput)
      ]));
      form.appendChild(errBox);

      function updateVaultChoiceUI() {
        var inVault = inVaultCheck.checked;
        var st = App.vaultStatus || {};
        var text;
        if (inVault) {
          if (!st.hasMaster) text = '当前未设置主密码，保险箱使用系统自动解锁；设置主密码后，打开保险箱连接才需要输入主密码。';
          else if (st.vaultLocked) text = '保险箱当前已锁定，保存时需要输入主密码解锁。';
          else text = '保险箱中的连接与凭据使用主密码保护，打开时需先输入主密码解锁（12 小时后自动锁定）。';
        } else {
          text = '普通连接使用系统自动解锁加密保存凭据；勾选后放入保险箱，打开时需输入主密码解密（12 小时后自动锁定）。';
        }
        inVaultLabel.title = text;
        inVaultCheck.title = text;
      }
      inVaultCheck.addEventListener('change', updateVaultChoiceUI);

      function updateAuthSections() {
        var proto = protocolSelect.value;
        var isSsh = proto === 'ssh';
        var t = isSsh ? authSelect.value : 'password';
        var isPassword = t === 'password';
        var isShare = isSsh && t === 'share';
        var isRdp = proto === 'rdp';
        var isVnc = proto === 'vnc';
        var isWinRdp = isRdp && isWindowsPlatform();
        authField.classList.toggle('hidden', !isSsh);
        pwdField.classList.toggle('hidden', !isPassword || isWinRdp);
        shareField.classList.toggle('hidden', !isShare);
        domainField.classList.toggle('hidden', !isRdp);
        authRow.classList.toggle('single-col', (!isSsh) ? (isVnc || isWinRdp) : (t === 'key' || t === 'agent'));
        pwdSection.classList.toggle('hidden', !(isPassword || isShare));
        keySection.classList.toggle('hidden', !isSsh || t !== 'key');
        agentSection.classList.toggle('hidden', !isSsh || t !== 'agent');
        jumpRow.classList.toggle('hidden', !isSsh);
        x11Section.classList.toggle('hidden', !isSsh);
        // “放入保险箱”复选框放在原“加密保存密码”位置，并随认证方式切换所在区域
        if (isPassword || isShare) pwdChecks.insertBefore(inVaultLabel, pwdChecks.firstChild);
        else if (isSsh && t === 'key') keyChecks.insertBefore(inVaultLabel, keyChecks.firstChild);
        else if (isSsh && t === 'agent') agentChecks.appendChild(inVaultLabel);
        userInput.required = !isVnc;
        userInput.placeholder = isVnc ? '可选（VNC 通常只使用密码）' : (isRdp ? '远程桌面用户名' : '例如 root');
        userLabelEl.textContent = isVnc ? '用户名（可选）' : '用户名 *';
        var pwdTitle = '';
        if (isSsh) {
          if (isPassword) {
            if ((isEdit || isCopy) && src.passwordFrom) {
              pwdInput.placeholder = isCopy ? '输入新密码可单独加密保存（留空则不保存密码）' : '输入新密码以解除共用（留空则不保存）';
              pwdTitle = isCopy
                ? '原连接使用共用密码；输入新密码可单独加密保存，留空则不保存密码。'
                : '已解除与其他主机的密码共用；输入新密码可单独加密保存，留空则不保存。';
            } else if ((isEdit || isCopy) && src.hasPassword) {
              pwdInput.placeholder = isCopy ? '已保存密码，留空则复制原连接密码' : '已保存密码，留空则保持不变';
              pwdTitle = isCopy
                ? '已保存密码，留空则复制原连接密码；输入新密码可覆盖；勾选“不复制已保存的密码”可不复制。'
                : '已保存密码，留空则保持不变；输入新密码可更新；勾选“清除已保存的密码”可移除。';
            } else {
              pwdInput.placeholder = '输入密码（留空则不保存）';
              pwdTitle = '输入密码后自动加密保存；留空则不保存密码，连接时再询问。';
            }
          }
          if (isShare) {
            var shareTarget = (App.connections || []).find(function (x) { return x.id === shareSelect.value; });
            var shareName = shareTarget ? (shareTarget.name || shareTarget.host) : '';
            shareLabelEl.title = ((isEdit || isCopy) && linkedSource)
              ? '共用「' + linkedName + '」密码，来源修改后自动同步；不单独保存本连接密码。'
              : (shareName
                ? '共用「' + shareName + '」密码，来源修改后自动同步；不单独保存本连接密码。'
                : '共用所选主机密码，来源修改后自动同步；不单独保存本连接密码。');
          }
        } else if (isWinRdp) {
          pwdTitle = 'Windows 远程桌面的登录密码由系统 mstsc.exe 提示输入，不会在本应用中保存。';
        } else {
          if ((isEdit || isCopy) && src.hasPassword) pwdInput.placeholder = isCopy ? '已保存密码，留空则复制原连接密码' : '已保存密码，留空则保持不变';
          else pwdInput.placeholder = isVnc ? '输入 VNC 密码（如服务器无需密码可留空）' : '输入远程桌面密码';
          pwdTitle = isVnc
            ? '输入密码后自动加密保存；留空则不保存密码，VNC 服务器要求认证时再询问。'
            : '输入密码后自动加密保存；留空则不保存密码，打开远程桌面时再询问。';
        }
        pwdLabelEl.title = pwdTitle;
        passLabelEl.title = (isEdit || isCopy) && src.hasPassphrase
          ? (isCopy
            ? '已保存口令，留空则复制原连接口令；输入新口令可覆盖；勾选“不复制已保存的口令”可不复制。'
            : '已保存口令，留空则保持不变；输入新口令可更新；勾选“清除已保存的口令”可移除。')
          : '输入口令后自动加密保存；留空则不保存口令，每次连接在需要时询问。';
      }
      function updateProtocolSections(prevProtocol) {
        var proto = protocolSelect.value;
        if (prevProtocol && prevProtocol !== proto) {
          var curPort = parseInt(portInput.value, 10);
          if (!portInput.value || curPort === defaultPortFor(prevProtocol)) portInput.value = String(defaultPortFor(proto));
        }
        var protocolHintText = proto === 'vnc'
          ? 'VNC 远程画面，默认端口 5900，支持密码加密保存或放入保险箱。'
          : (proto === 'rdp'
            ? (isWindowsPlatform()
              ? 'Windows 远程桌面，默认端口 3389；将调用系统自带 mstsc.exe 打开独立窗口，登录密码由系统远程桌面提示输入。'
              : 'Windows 远程桌面，默认端口 3389；Linux 版本内置远程桌面（无需安装 xfreerdp）。')
            : 'SSH 终端与文件传输，默认端口 22，支持密码、密钥与 ssh-agent 认证。');
        protocolLabelEl.title = protocolHintText;
        protocolSelect.title = protocolHintText;
        updateAuthSections();
        applyHostPreview();
        if (proto === 'ssh') refreshHostPreview();
      }
      authSelect.addEventListener('change', updateAuthSections);
      shareSelect.addEventListener('change', updateAuthSections);
      protocolSelect.addEventListener('change', function () {
        var prev = protocolSelect.dataset.prev || initialProtocol;
        protocolSelect.dataset.prev = protocolSelect.value;
        updateProtocolSections(prev);
      });
      protocolSelect.dataset.prev = initialProtocol;
      updateAuthSections();

      var HOST_HINT_DEFAULT = '主机地址支持范围写法，如 192.168.1.1-30（从 192.168.1.1 到 192.168.1.30），保存时自动创建多个连接。';
      var hostPreview = { count: 0, hosts: [], error: '' };
      var previewSeq = 0;
      function applyHostPreview() {
        var proto = protocolSelect.value;
        var title = '';
        var errorText = '';
        if (proto !== 'ssh') {
          title = proto === 'vnc'
            ? 'VNC 连接默认端口 5900，仅支持单个主机地址。'
            : '远程桌面连接默认端口 3389，仅支持单个主机地址。';
          if (saveBtn) saveBtn.textContent = isEdit ? '保存修改' : '保存连接';
        } else {
          var isRangeError = !!hostPreview.error;
          if (isRangeError) {
            errorText = '主机地址范围错误：' + hostPreview.error;
            title = HOST_HINT_DEFAULT;
          } else if (hostPreview.count > 1) {
            if (isEdit) {
              errorText = '编辑已有连接时主机地址不支持范围格式，请使用“新建连接”批量创建。';
              title = errorText;
            } else {
              title = '将创建 ' + hostPreview.count + ' 个连接：' + hostPreview.hosts[0] + ' … ' + hostPreview.hosts[hostPreview.count - 1];
            }
          } else {
            title = isEdit
              ? '编辑已有连接时仅保存单个地址；如需使用 192.168.1.1-30 等范围批量创建，请点击“新建连接”。'
              : HOST_HINT_DEFAULT;
          }
          if (saveBtn) {
            if (!isEdit && hostPreview.count > 1 && !isRangeError) saveBtn.textContent = '创建 ' + hostPreview.count + ' 个连接';
            else saveBtn.textContent = isEdit ? '保存修改' : '保存连接';
          }
        }
        if (fromSshLink) title += ' ' + sshLinkNotice;
        hostLabelEl.title = title;
        hostHint.textContent = errorText;
        hostHint.classList.toggle('error', !!errorText);
        hostHint.classList.toggle('hidden', !errorText);
      }
      var refreshHostPreview = debounce(async function () {
        if (protocolSelect.value !== 'ssh') { hostPreview = { count: 0, hosts: [], error: '' }; applyHostPreview(); return; }
        var raw = hostInput.value.trim();
        var seq = ++previewSeq;
        if (!raw) { hostPreview = { count: 0, hosts: [], error: '' }; applyHostPreview(); return; }
        var r = await call('connections:expand-hosts', { host: raw });
        if (seq !== previewSeq) return;
        if (!r.ok) {
          hostPreview = { count: 0, hosts: [], error: (r.error && r.error.message) || '解析失败' };
        } else if (r.data && r.data.error) {
          hostPreview = { count: 0, hosts: [], error: r.data.error };
        } else {
          hostPreview = { count: (r.data && r.data.count) || 0, hosts: (r.data && r.data.hosts) || [], error: '' };
        }
        applyHostPreview();
      }, 160);
      hostInput.addEventListener('input', refreshHostPreview);

      async function save() {
        errBox.textContent = '';
        var protocol = protocolSelect.value;
        var authChoice = protocol === 'ssh' ? authSelect.value : 'password';
        var effectiveAuth = authChoice === 'share' ? 'password' : authChoice;
        var profile = {
          id: isEdit ? src.id : undefined,
          name: nameInput.value.trim(), group: groupInput.value.trim(),
          protocol: protocol,
          domain: protocol === 'rdp' ? domainInput.value.trim() : '',
          host: hostInput.value.trim(), port: parseInt(portInput.value, 10),
          username: userInput.value.trim(), authType: effectiveAuth,
          privateKeyPath: keyInput.value.trim(), agent: agentInput.value.trim(),
          // 凭据默认加密保存；不填写密码/口令即不保存，连接时再询问
          rememberPassword: true, rememberPassphrase: true,
          inVault: inVaultCheck.checked,
          jumpConnectionId: protocol === 'ssh' ? jumpSelect.value : '',
          x11Forward: protocol === 'ssh' ? !!x11Check.checked : false,
          x11Display: protocol === 'ssh' ? x11DisplayInput.value.trim() : ''
        };
        if (!profile.host) { errBox.textContent = '请输入主机地址'; hostInput.focus(); return; }
        if (!profile.username && protocol !== 'vnc') { errBox.textContent = '请输入用户名'; userInput.focus(); return; }
        if (!Number.isInteger(profile.port) || profile.port < 1 || profile.port > 65535) { errBox.textContent = '端口必须在 1-65535 之间'; portInput.focus(); return; }
        if (effectiveAuth === 'key' && !profile.privateKeyPath) { errBox.textContent = '私钥认证需要填写私钥文件路径'; keyInput.focus(); return; }
        if (protocol === 'ssh' && profile.x11Display && /[\s\u0000-\u001f\u007f]/.test(profile.x11Display)) { errBox.textContent = '本地 X 显示地址不能包含空白或控制字符'; x11DisplayInput.focus(); return; }
        if (protocol === 'ssh' && profile.x11Display.length > 255) { errBox.textContent = '本地 X 显示地址过长'; x11DisplayInput.focus(); return; }
        if (/^-/.test(profile.host) || /^-/.test(profile.username)) { errBox.textContent = '主机名和用户名不能以 - 开头'; return; }
        var secretUpdate = {};
        if (effectiveAuth === 'password') {
          if (protocol === 'ssh' && authChoice === 'share') {
            if (!shareSelect.value) { errBox.textContent = '请选择要共用密码的来源主机'; shareSelect.focus(); return; }
            profile.passwordFrom = shareSelect.value;
          } else {
            profile.passwordFrom = '';
            if ((isEdit || isCopy) && !src.passwordFrom && clearPwd.checked) secretUpdate.password = null;
            else if (pwdInput.value !== '') secretUpdate.password = pwdInput.value;
          }
        } else if (effectiveAuth === 'key') {
          if ((isEdit || isCopy) && clearPass.checked) secretUpdate.passphrase = null;
          else if (passInput.value !== '') secretUpdate.passphrase = passInput.value;
        }
        if (isCopy) secretUpdate.copySecretFromId = src.id;
        saveBtn.disabled = true;
        var copyWillReadSecret = isCopy && (
          (effectiveAuth === 'password' && !profile.passwordFrom && secretUpdate.password === undefined && src.hasPassword) ||
          (effectiveAuth === 'key' && secretUpdate.passphrase === undefined && src.hasPassphrase)
        );
        if ((profile.inVault || (copyWillReadSecret && src.inVault)) && App.vaultStatus && App.vaultStatus.vaultLocked) {
          var unlocked = await ensureVaultUnlocked();
          if (!unlocked) { saveBtn.disabled = false; return; }
        }
        var res = await call('connections:save', { profile: profile, secretUpdate: secretUpdate });
        saveBtn.disabled = false;
        if (!res.ok) { errBox.textContent = res.error.message || '保存失败'; return; }
        closedBySave = true;
        modal.close();
        var createdData = res.data || {};
        if (!isEdit && createdData.created > 1 && Array.isArray(createdData.hosts) && createdData.hosts.length) {
          UI.toast('已创建 ' + createdData.created + ' 个连接（' + createdData.hosts[0] + ' … ' + createdData.hosts[createdData.hosts.length - 1] + '）', 'success');
        } else if (isCopy) {
          UI.toast(profile.inVault ? '连接副本已保存到保险箱' : '连接副本已保存', 'success');
        } else {
          UI.toast(isEdit ? '连接已更新' : (profile.inVault ? '连接已保存到保险箱' : '连接已保存'), 'success');
        }
        await loadConnections();
        if (typeof onSaved === 'function') onSaved(res.data);
        if (typeof onClosed === 'function') onClosed();
      }

      form.addEventListener('submit', function (e) { e.preventDefault(); save(); });

      var delBtn = el('button', { className: 'btn btn-ghost-danger', type: 'button', text: '删除连接' });
      var cancelBtn = el('button', { className: 'btn', type: 'button', text: '取消' });
      saveBtn = el('button', { className: 'btn btn-primary', type: 'submit', form: 'conn-form', text: isEdit ? '保存修改' : '保存连接' });
      cancelBtn.addEventListener('click', function () { modal.close(); });
      if (isEdit) {
        delBtn.addEventListener('click', async function () {
          var ok = await UI.confirmDialog({
            title: '删除连接', message: '删除“' + (src.name || src.host) + '”？',
            detail: '已保存的密码或私钥口令也会一并从保险箱中删除。已打开的会话不受影响。',
            confirmText: '删除', danger: true
          });
          if (!ok) return;
          var res = await call('connections:delete', { id: src.id });
          if (!res.ok) { errBox.textContent = res.error.message; return; }
          modal.close();
          UI.toast('连接已删除', 'success');
          await loadConnections();
        });
      }
      var modal = UI.showModal({
        title: isCopy ? '复制连接' : (isEdit ? '编辑连接' : '新建连接'), content: form, className: 'modal-wide',
        footer: [delBtn, cancelBtn, saveBtn],
        onClose: function () {
          if (closedBySave) return;
          if (typeof onClosed === 'function') onClosed();
        }
      });
      if (!isEdit) delBtn.style.display = 'none';
      updateVaultChoiceUI();
      updateProtocolSections(initialProtocol);
    }

    ctx.openConnectionDialog = openConnectionDialog;
  });
})();
