import '../../src/renderer/vnc_client.js';

const titleEl = document.getElementById('vnc-title');
const statusEl = document.getElementById('vnc-status');
const dotEl = document.getElementById('vnc-dot');
const screenEl = document.getElementById('vnc-screen');
const stageEl = document.getElementById('vnc-stage');
const overlayEl = document.getElementById('vnc-overlay');
const overlayTitleEl = document.getElementById('vnc-overlay-title');
const overlayDetailEl = document.getElementById('vnc-overlay-detail');
const passwordForm = document.getElementById('vnc-password-form');
const passwordInput = document.getElementById('vnc-password-input');
const retryBtn = document.getElementById('btn-retry');
const cadBtn = document.getElementById('btn-cad');
const pasteBtn = document.getElementById('btn-paste');
const fullscreenBtn = document.getElementById('btn-fullscreen');
const reconnectBtn = document.getElementById('btn-reconnect');
const closeBtn = document.getElementById('btn-close');

let config = null;
let password = '';
let client = null;
let connecting = false;
let connected = false;
let awaitingCredentials = false;
let reconnectBusy = false;

function targetText(cfg) {
  return (cfg.username ? cfg.username + '@' : '') + cfg.host + ':' + cfg.port;
}

function setStatus(text, state) {
  statusEl.textContent = text || '';
  dotEl.className = 'vnc-dot' + (state ? ' ' + state : '');
}

function showOverlay(opts) {
  opts = opts || {};
  overlayTitleEl.textContent = opts.title || '';
  overlayTitleEl.classList.toggle('error', !!opts.isError);
  overlayDetailEl.textContent = opts.detail || '';
  passwordForm.classList.toggle('hidden', !opts.showPassword);
  retryBtn.classList.toggle('hidden', !opts.showRetry);
  overlayEl.classList.remove('hidden');
  if (opts.showPassword) {
    passwordInput.value = '';
    passwordInput.placeholder = opts.passwordPlaceholder || '输入 VNC 密码';
    setTimeout(function () { try { passwordInput.focus(); } catch (e) {} }, 30);
  }
}

function hideOverlay() {
  overlayEl.classList.add('hidden');
}

function teardownClient() {
  var old = client;
  client = null;
  if (old) {
    try { old.disconnect(); } catch (e) {}
  }
}

async function connectVnc() {
  if (connecting || reconnectBusy || !config) return;
  connecting = true;
  connected = false;
  awaitingCredentials = false;
  teardownClient();
  setStatus('正在连接…', 'connecting');
  showOverlay({ title: '正在连接 VNC 服务器…', detail: targetText(config) });
  var clientRef = null;
  try {
    clientRef = window.HtermVncClient.connect(screenEl, {
      url: config.wsUrl,
      password: password,
      username: config.username || '',
      background: '#0a1120',
      handlers: {
        connect: function () {
          if (client !== clientRef) return;
          connecting = false;
          connected = true;
          awaitingCredentials = false;
          setStatus('已连接', 'connected');
          hideOverlay();
          if (clientRef) clientRef.focus();
        },
        credentialsrequired: function () {
          if (client !== clientRef) return;
          connecting = false;
          awaitingCredentials = true;
          setStatus('需要认证', 'connecting');
          showOverlay({
            title: '需要 VNC 密码',
            detail: '该 VNC 服务器要求密码认证，请输入密码后点击“连接”。',
            showPassword: true,
            passwordPlaceholder: '输入 VNC 密码'
          });
        },
        securityfailure: function (detail) {
          if (client !== clientRef) return;
          connecting = false;
          connected = false;
          awaitingCredentials = false;
          teardownClient();
          setStatus('认证失败', 'error');
          var reason = detail && detail.reason ? detail.reason : ('VNC 认证失败（状态 ' + ((detail && detail.status) || '未知') + '）');
          showOverlay({
            title: 'VNC 认证失败',
            detail: reason + '\n请输入正确密码重新连接。',
            isError: true,
            showPassword: true,
            passwordPlaceholder: '重新输入 VNC 密码'
          });
        },
        disconnect: function (detail) {
          if (client !== clientRef) return;
          client = null;
          connecting = false;
          connected = false;
          awaitingCredentials = false;
          var clean = detail && detail.clean;
          if (clean) {
            setStatus('连接已关闭', 'closed');
            showOverlay({ title: 'VNC 连接已关闭', detail: '点击“重连”可重新连接。', showRetry: true });
          } else {
            setStatus('连接断开', 'error');
            showOverlay({
              title: 'VNC 连接已断开',
              detail: (detail && detail.reason) || '点击“重连”重新连接。',
              isError: true,
              showRetry: true
            });
          }
        },
        clipboard: function (detail) {
          if (detail && typeof detail.text === 'string' && window.htermVnc) {
            try { window.htermVnc.writeClipboard(detail.text); } catch (e) {}
          }
        }
      }
    });
    client = clientRef;
    if (config.password && !password) password = config.password;
  } catch (e) {
    connecting = false;
    teardownClient();
    setStatus('连接失败', 'error');
    showOverlay({
      title: 'VNC 连接失败',
      detail: (e && e.message) || String(e),
      isError: true,
      showRetry: true
    });
  }
}

async function reconnectWithPassword(newPassword) {
  if (reconnectBusy) return;
  reconnectBusy = true;
  connecting = false;
  connected = false;
  awaitingCredentials = false;
  teardownClient();
  setStatus('正在重连…', 'connecting');
  showOverlay({ title: '正在重新连接 VNC…', detail: config ? targetText(config) : '' });
  var pwd = typeof newPassword === 'string' ? newPassword : password;
  try {
    var res = await window.htermVnc.reconnect(pwd ? { password: pwd } : null);
    if (!res || !res.ok || !res.data) {
      throw new Error((res && res.error && res.error.message) || '后台返回错误');
    }
    config = res.data;
    password = typeof newPassword === 'string' ? newPassword : (config.password || pwd || '');
    reconnectBusy = false;
    await connectVnc();
  } catch (e) {
    reconnectBusy = false;
    setStatus('连接失败', 'error');
    showOverlay({
      title: 'VNC 连接失败',
      detail: (e && e.message) || String(e),
      isError: true,
      showRetry: true
    });
  }
}

passwordForm.addEventListener('submit', async function (ev) {
  ev.preventDefault();
  var val = passwordInput.value;
  if (!val) {
    overlayDetailEl.textContent = '请输入 VNC 密码。';
    try { passwordInput.focus(); } catch (e) {}
    return;
  }
  if (awaitingCredentials && client) {
    password = val;
    awaitingCredentials = false;
    overlayDetailEl.textContent = '';
    passwordForm.classList.add('hidden');
    try {
      client.sendCredentials(config.username ? { password: val, username: config.username } : { password: val });
    } catch (e) {
      await reconnectWithPassword(val);
    }
    return;
  }
  await reconnectWithPassword(val);
});

retryBtn.addEventListener('click', function () { reconnectWithPassword(password); });
reconnectBtn.addEventListener('click', function () { reconnectWithPassword(password); });
cadBtn.addEventListener('click', function () {
  if (client && connected) {
    try { client.sendCtrlAltDel(); } catch (e) {}
  }
});
pasteBtn.addEventListener('click', async function () {
  if (!client || !connected || !window.htermVnc) return;
  try {
    var res = await window.htermVnc.readClipboard();
    if (res && res.ok && typeof res.data === 'string' && res.data) client.clipboardPasteFrom(res.data);
  } catch (e) {}
});
stageEl.addEventListener('paste', function (ev) {
  if (!client || !connected) return;
  var text = ev.clipboardData && ev.clipboardData.getData('text/plain');
  if (!text) return;
  ev.preventDefault();
  client.clipboardPasteFrom(text);
});
fullscreenBtn.addEventListener('click', async function () {
  if (!window.htermVnc) return;
  try {
    var res = await window.htermVnc.toggleFullscreen();
    fullscreenBtn.textContent = res && res.ok && res.data && res.data.fullscreen ? '退出全屏' : '全屏';
  } catch (e) {}
});
closeBtn.addEventListener('click', function () {
  if (window.htermVnc) window.htermVnc.close();
});
window.addEventListener('beforeunload', function () {
  teardownClient();
});

async function bootstrap() {
  setStatus('正在准备…', 'connecting');
  showOverlay({ title: '正在初始化 VNC 窗口…' });
  if (!window.htermVnc) {
    showOverlay({ title: '无法读取 VNC 配置', detail: '预加载接口不可用', isError: true });
    return;
  }
  var res;
  try {
    res = await window.htermVnc.getConfig();
  } catch (e) {
    showOverlay({ title: '无法读取 VNC 配置', detail: (e && e.message) || String(e), isError: true });
    return;
  }
  if (!res || !res.ok || !res.data) {
    showOverlay({ title: '无法读取 VNC 配置', detail: (res && res.error && res.error.message) || '后台返回错误', isError: true });
    return;
  }
  config = res.data;
  password = config.password || '';
  titleEl.textContent = 'VNC · ' + targetText(config) + (config.name ? ' · ' + config.name : '');
  if (!window.HtermVncClient) {
    showOverlay({ title: 'VNC 组件不可用', detail: 'noVNC 客户端尚未加载', isError: true });
    return;
  }
  connectVnc();
}

bootstrap();
