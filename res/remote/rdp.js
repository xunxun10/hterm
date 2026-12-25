import '../../lib/ironrdp/iron-remote-desktop.js';
import { init, Backend, credentialsCallback, displayControl } from '../../lib/ironrdp/iron-remote-desktop-rdp.js';

const titleEl = document.getElementById('rdp-title');
const statusEl = document.getElementById('rdp-status');
const dotEl = document.getElementById('rdp-dot');
const screenEl = document.getElementById('rdp-screen');
const overlayEl = document.getElementById('rdp-overlay');
const overlayTitleEl = document.getElementById('rdp-overlay-title');
const overlayDetailEl = document.getElementById('rdp-overlay-detail');
const retryBtn = document.getElementById('btn-retry');
const cadBtn = document.getElementById('btn-cad');
const fullscreenBtn = document.getElementById('btn-fullscreen');
const reconnectBtn = document.getElementById('btn-reconnect');
const closeBtn = document.getElementById('btn-close');

let config = null;
let interaction = null;
let component = null;
let connecting = false;
let connected = false;

function setStatus(text, state) {
  statusEl.textContent = text || '';
  dotEl.className = 'rdp-dot' + (state ? ' ' + state : '');
}

function showOverlay(title, detail, isError) {
  overlayTitleEl.textContent = title || '';
  overlayTitleEl.classList.toggle('error', !!isError);
  overlayDetailEl.textContent = detail || '';
  overlayEl.classList.remove('hidden');
  retryBtn.classList.toggle('hidden', !isError);
}

function hideOverlay() {
  overlayEl.classList.add('hidden');
}

function splitCredentials(cfg) {
  let username = String(cfg.username || '');
  let domain = String(cfg.domain || '');
  if (!domain) {
    const idx = username.indexOf('\\');
    if (idx > 0 && idx < username.length - 1) {
      domain = username.slice(0, idx);
      username = username.slice(idx + 1);
    }
  }
  return { username: username, password: String(cfg.password || ''), domain: domain };
}

function formatError(err) {
  let kind = -1;
  try { if (err && typeof err.kind === 'function') kind = err.kind(); } catch (e) {}
  let backtrace = '';
  try { if (err && typeof err.backtrace === 'function') backtrace = String(err.backtrace() || ''); } catch (e) {}
  const map = {
    0: '远程桌面连接失败',
    1: '用户名或密码错误',
    2: '登录失败，请检查用户名、域或密码',
    3: '访问被拒绝',
    4: 'RDCleanPath 代理协商失败',
    5: '无法连接本机 RDP 转发代理',
    6: 'RDP 协议协商失败'
  };
  let base = map[kind] || (err && err.message) || String(err || '未知错误');
  if (backtrace) {
    const lines = backtrace.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean).slice(0, 4);
    if (lines.length) base += '\n' + lines.join('\n');
  }
  return base;
}

function handleResize() {
  if (!interaction || !connected) return;
  try { interaction.resize(window.innerWidth, Math.max(200, window.innerHeight - 38)); } catch (e) {}
}

async function connectSession() {
  if (connecting || !interaction || !config) return;
  connecting = true;
  connected = false;
  setStatus('正在连接…', 'connecting');
  showOverlay('正在连接远程桌面…', config.destination || '', false);
  try {
    interaction.setEnableClipboard(true);
    interaction.setEnableAutoClipboard(true);
    interaction.onWarningCallback(function (msg) {
      if (msg) setStatus(String(msg), 'connecting');
    });
    const creds = splitCredentials(config);
    const cfg = interaction.configBuilder()
      .withDestination(config.destination)
      .withProxyAddress(config.proxyAddress)
      .withAuthToken(config.authToken)
      .withExtension(credentialsCallback(function () { return creds; }))
      .withExtension(displayControl(true))
      .build();
    await interaction.connect(cfg);
    connected = true;
    interaction.setVisibility(true);
    hideOverlay();
    setStatus('已连接', 'connected');
    handleResize();
  } catch (err) {
    connected = false;
    setStatus('连接失败', 'error');
    showOverlay('远程桌面连接失败', formatError(err), true);
  } finally {
    connecting = false;
  }
}

function onComponentReady(event) {
  interaction = event && event.detail && event.detail.irgUserInteraction;
  if (!interaction) {
    showOverlay('远程桌面组件初始化失败', '未获取到交互接口', true);
    return;
  }
  connectSession();
}

async function bootstrap() {
  setStatus('正在初始化…', 'connecting');
  showOverlay('正在初始化远程桌面组件…', '', false);
  if (!window.htermRdp) {
    showOverlay('无法读取远程桌面配置', '预加载接口不可用', true);
    return;
  }
  let res;
  try {
    res = await window.htermRdp.getConfig();
  } catch (e) {
    showOverlay('无法读取远程桌面配置', (e && e.message) || String(e), true);
    return;
  }
  if (!res || !res.ok || !res.data) {
    showOverlay('无法读取远程桌面配置', (res && res.error && res.error.message) || '后台返回错误', true);
    return;
  }
  config = res.data;
  titleEl.textContent = '远程桌面 · ' + (config.domain ? config.domain + '\\' : '') + config.username + '@' + config.host + ':' + config.port;
  try {
    await init('warn');
  } catch (e) {
    showOverlay('初始化 IronRDP 失败', (e && e.message) || String(e), true);
    return;
  }
  component = document.createElement('iron-remote-desktop');
  component.setAttribute('scale', 'fit');
  component.setAttribute('flexcenter', 'true');
  component.module = Backend;
  component.addEventListener('ready', onComponentReady);
  screenEl.appendChild(component);
}

retryBtn.addEventListener('click', function () { window.location.reload(); });
reconnectBtn.addEventListener('click', function () { window.location.reload(); });
closeBtn.addEventListener('click', function () {
  if (window.htermRdp) window.htermRdp.close();
});
fullscreenBtn.addEventListener('click', function () {
  if (window.htermRdp) window.htermRdp.toggleFullscreen();
});
cadBtn.addEventListener('click', function () {
  if (!interaction || !connected) return;
  try { interaction.ctrlAltDel(); } catch (e) {}
});
window.addEventListener('resize', handleResize);
window.addEventListener('beforeunload', function () {
  if (interaction) {
    try { interaction.shutdown(); } catch (e) {}
  }
});

bootstrap();
