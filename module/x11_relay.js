'use strict';

/**
 * 传统 SSH X11 转发中继：
 * - SSH 服务端把远端 X11 客户端连接通过 x11 通道转发到主进程
 * - 主进程连接本机 X 服务器（TCP / Unix socket），并把客户端初始化包中的临时
 *   SSH X11 cookie 替换为本机 Xauthority 中的 cookie（若本机不需要认证则清空认证字段）
 * - 支持 DISPLAY 格式：:0、127.0.0.1:0、[::1]:0、host:0 以及 XQuartz 的 socket 路径
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { AppError } = require('../util/errors');
const MyLog = require('../util/my_log');

const X11_AUTH_NAME = 'MIT-MAGIC-COOKIE-1';

function pad4(n) {
  return (n + 3) & ~3;
}

function parseDisplay(raw, platform) {
  var text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) throw new AppError('INVALID_X11_DISPLAY', '本机 X 显示地址不能为空');
  var plat = platform || process.platform;

  // XQuartz 等使用绝对路径形式的 socket（例如 /private/tmp/.../org.xquartz:0）
  var pathMatch = /^(\/.*):(\d+)(?:\.(\d+))?$/.exec(text);
  if (pathMatch) {
    var pathDisplayNum = parseInt(pathMatch[2], 10);
    if (pathDisplayNum < 0 || pathDisplayNum > 65535) {
      throw new AppError('INVALID_X11_DISPLAY', '本机 X 显示编号无效');
    }
    return {
      display: text,
      host: '',
      displayNumber: pathDisplayNum,
      screen: pathMatch[3] === undefined ? 0 : parseInt(pathMatch[3], 10),
      isLocal: true,
      candidates: [{ type: 'unix', path: pathMatch[1] + ':' + pathDisplayNum }]
    };
  }

  var match = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) {
    throw new AppError('INVALID_X11_DISPLAY', '本机 X 显示地址格式无效，应为 :0、127.0.0.1:0 或 [::1]:0');
  }
  var host = match[1] || match[2] || '';
  var displayNumber = parseInt(match[3], 10);
  var screen = match[4] === undefined ? 0 : parseInt(match[4], 10);
  if (displayNumber < 0 || displayNumber > 65535) {
    throw new AppError('INVALID_X11_DISPLAY', '本机 X 显示编号无效');
  }
  var normHost = host.toLowerCase();
  var isLocal = !host || normHost === 'localhost' || normHost === '127.0.0.1' || normHost === '::1';
  var candidates = [];
  if (isLocal && plat !== 'win32') {
    candidates.push({ type: 'unix', path: '/tmp/.X11-unix/X' + displayNumber });
    if (plat === 'linux') {
      // Xwayland / 部分发行版使用抽象命名空间 socket
      candidates.push({ type: 'unix', path: '\0/tmp/.X11-unix/X' + displayNumber });
    }
  }
  var tcpHost = normHost === 'localhost' ? '127.0.0.1' : (host || '127.0.0.1');
  candidates.push({ type: 'tcp', host: tcpHost, port: 6000 + displayNumber });
  return {
    display: text,
    host: host,
    displayNumber: displayNumber,
    screen: screen,
    isLocal: isLocal,
    candidates: candidates
  };
}

function parseXauthority(buf) {
  var entries = [];
  if (!Buffer.isBuffer(buf)) return entries;
  var off = 0;
  function need(n) {
    if (off + n > buf.length) throw new Error('Xauthority 文件不完整');
  }
  function readString() {
    need(2);
    var len = buf.readUInt16BE(off);
    off += 2;
    need(len);
    var value = buf.subarray(off, off + len);
    off += len;
    return value;
  }
  while (off < buf.length) {
    need(2);
    var family = buf.readUInt16BE(off);
    off += 2;
    entries.push({
      family: family,
      address: readString(),
      number: readString(),
      name: readString(),
      data: readString()
    });
  }
  return entries;
}

function parseIpv4Bytes(text) {
  var parts = String(text === undefined || text === null ? '' : text).trim().split('.');
  if (parts.length !== 4) return null;
  var out = Buffer.alloc(4);
  for (var i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    var n = parseInt(parts[i], 10);
    if (n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIpv6Bytes(text) {
  var s = String(text === undefined || text === null ? '' : text).trim().toLowerCase();
  if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') s = s.slice(1, -1);
  var zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s) return null;
  if (s.indexOf('.') >= 0) {
    var colon = s.lastIndexOf(':');
    if (colon < 0) return null;
    var tail = parseIpv4Bytes(s.slice(colon + 1));
    if (!tail) return null;
    s = s.slice(0, colon + 1) +
      ((tail[0] << 8) | tail[1]).toString(16) + ':' + ((tail[2] << 8) | tail[3]).toString(16);
  }
  var pieces = s.split('::');
  if (pieces.length > 2) return null;
  var head = pieces[0] ? pieces[0].split(':') : [];
  var rest = pieces.length === 2 && pieces[1] ? pieces[1].split(':') : [];
  var explicit = head.length + rest.length;
  if (explicit > 8) return null;
  if (pieces.length === 1 && explicit !== 8) return null;
  if (pieces.length === 2 && explicit > 7) return null;
  var missing = 8 - explicit;
  for (var i = 0; i < missing; i++) head.push('0');
  var groups = head.concat(rest);
  var out = Buffer.alloc(16);
  for (var j = 0; j < 8; j++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[j])) return null;
    out.writeUInt16BE(parseInt(groups[j], 16), j * 2);
  }
  return out;
}

function selectCookie(entries, displayInfo, opts) {
  opts = opts || {};
  var number = String(displayInfo.displayNumber);
  var hostname = String(opts.hostname || os.hostname() || '').toLowerCase();
  var hostLower = String(displayInfo.host || '').trim().toLowerCase();
  if (hostLower.charAt(0) === '[' && hostLower.charAt(hostLower.length - 1) === ']') {
    hostLower = hostLower.slice(1, -1);
  }
  var isLocalDisplay = !!displayInfo.isLocal || !hostLower || (!!hostname && hostLower === hostname);
  var ipv4Expected = (!hostLower || hostLower === 'localhost')
    ? Buffer.from([127, 0, 0, 1])
    : parseIpv4Bytes(hostLower);
  var ipv4Loopback = Buffer.from([127, 0, 0, 1]);
  var ipv6Expected = parseIpv6Bytes(hostLower);
  var ipv6Loopback = parseIpv6Bytes('::1');
  var candidates = (entries || []).filter(function (e) {
    return e && e.name && e.name.toString('latin1') === X11_AUTH_NAME && e.number && e.number.toString('latin1') === number;
  });
  if (!candidates.length) return null;
  function score(e) {
    var raw = Buffer.isBuffer(e.address) ? e.address : Buffer.from(e.address ? String(e.address) : '', 'latin1');
    var text = raw.toString('latin1').trim().toLowerCase();
    if (e.family === 65535) return 20; // FamilyWild
    if (e.family === 256) { // FamilyLocal：仅本机显示时优先
      if (!isLocalDisplay) return 10;
      if (hostname && text === hostname) return 65;
      if (!text || text === 'localhost') return 50;
      if (hostLower && text === hostLower) return 55;
      return 15;
    }
    if (e.family === 0) { // FamilyInternet（原始 4 字节 IPv4）
      if (raw.length === 4) {
        if (ipv4Expected && raw.equals(ipv4Expected)) return 60;
        if (isLocalDisplay && raw.equals(ipv4Loopback)) return 45;
      }
      return 10;
    }
    if (e.family === 6) { // FamilyInternet6（原始 16 字节 IPv6）
      if (raw.length === 16) {
        if (ipv6Expected && raw.equals(ipv6Expected)) return 60;
        if (isLocalDisplay && raw.equals(ipv6Loopback)) return 45;
      }
      return 10;
    }
    return 5;
  }
  candidates.sort(function (a, b) { return score(b) - score(a); });
  return { name: X11_AUTH_NAME, data: Buffer.from(candidates[0].data) };
}

function authFilePath(opts) {
  opts = opts || {};
  if (opts.authFile) return String(opts.authFile);
  var env = opts.env || process.env;
  var envPath = env && env.XAUTHORITY ? String(env.XAUTHORITY).trim() : '';
  var home = opts.homedir || os.homedir();
  if (envPath) {
    if (envPath === '~') return home;
    if (envPath.indexOf('~/') === 0 || envPath.indexOf('~\\') === 0) return path.join(home, envPath.slice(2));
    return envPath;
  }
  return path.join(home, '.Xauthority');
}

function readCookie(displayInfo, opts) {
  opts = opts || {};
  var file = authFilePath(opts);
  var raw;
  try {
    raw = fs.readFileSync(file);
  } catch (e) {
    return null;
  }
  try {
    var entries = parseXauthority(raw);
    return selectCookie(entries, displayInfo, opts);
  } catch (e) {
    MyLog.warn('failed to parse Xauthority', { file: file, error: e && e.message });
    return null;
  }
}

/**
 * 缓冲远端 X11 客户端的第一段连接初始化请求，并把认证协议/数据替换为本机 cookie。
 * 认证字段替换后，后续字节原样透传。
 */
class X11SetupRewriter {
  constructor(auth) {
    this.auth = auth || null;
    this.buf = Buffer.alloc(0);
    this.done = false;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return Buffer.alloc(0);
    if (this.done) return chunk;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    if (this.buf.length < 12) return Buffer.alloc(0);

    var order = this.buf[0];
    var little = order === 0x6c;
    var big = order === 0x42;
    if (!little && !big) {
      // 非标准字节序：无法安全改写，原样交给 X 服务器/远端处理
      this.done = true;
      var invalid = this.buf;
      this.buf = Buffer.alloc(0);
      return invalid;
    }
    var nameLen = little ? this.buf.readUInt16LE(6) : this.buf.readUInt16BE(6);
    var dataLen = little ? this.buf.readUInt16LE(8) : this.buf.readUInt16BE(8);
    var total = 12 + pad4(nameLen) + pad4(dataLen);
    if (this.buf.length < total) return Buffer.alloc(0);

    var rest = Buffer.from(this.buf.subarray(total));
    var head = Buffer.from(this.buf.subarray(0, 12));
    this.buf = Buffer.alloc(0);
    this.done = true;

    var authName = this.auth && this.auth.name ? Buffer.from(String(this.auth.name), 'latin1') : Buffer.alloc(0);
    var authData = this.auth && this.auth.data ? Buffer.from(this.auth.data) : Buffer.alloc(0);
    if (authName.length > 65535) authName = authName.subarray(0, 65535);
    if (authData.length > 65535) authData = authData.subarray(0, 65535);
    var out = Buffer.alloc(12 + pad4(authName.length) + pad4(authData.length) + rest.length);
    head.copy(out, 0, 0, 6);
    out[1] = 0;
    if (little) {
      out.writeUInt16LE(authName.length, 6);
      out.writeUInt16LE(authData.length, 8);
    } else {
      out.writeUInt16BE(authName.length, 6);
      out.writeUInt16BE(authData.length, 8);
    }
    out[10] = 0;
    out[11] = 0;
    authName.copy(out, 12);
    authData.copy(out, 12 + pad4(authName.length));
    rest.copy(out, 12 + pad4(authName.length) + pad4(authData.length));
    return out;
  }
}

function connectEndpoint(candidate, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var opts = candidate.type === 'unix' ? { path: candidate.path } : { host: candidate.host, port: candidate.port };
    var socket = net.createConnection(opts);
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (e) {}
      reject(Object.assign(new Error('连接超时'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') {
      try { timer.unref(); } catch (e) {}
    }
    socket.once('connect', function () {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once('error', function (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch (e) {}
      reject(err);
    });
  });
}

async function connectLocalX11(displayInfo, timeoutMs) {
  var errors = [];
  for (var i = 0; i < displayInfo.candidates.length; i++) {
    var candidate = displayInfo.candidates[i];
    try {
      var socket = await connectEndpoint(candidate, timeoutMs);
      return { socket: socket, endpoint: candidate };
    } catch (e) {
      var label = candidate.type === 'unix'
        ? (candidate.path.charAt(0) === '\0' ? 'abstract:' + candidate.path.slice(1) : candidate.path)
        : candidate.host + ':' + candidate.port;
      errors.push(label + '（' + ((e && (e.code || e.message)) || e) + '）');
    }
  }
  throw new Error(errors.join('；'));
}

function endpointLabel(endpoint) {
  if (!endpoint) return '';
  if (endpoint.type === 'unix') return endpoint.path.charAt(0) === '\0' ? 'abstract:' + endpoint.path.slice(1) : endpoint.path;
  return endpoint.host + ':' + endpoint.port;
}

class X11Relay {
  constructor(options) {
    options = options || {};
    this.sessionId = options.sessionId || '';
    this.connectionId = options.connectionId || '';
    this.display = String(options.display || '').trim();
    this.authFile = options.authFile || '';
    this.env = options.env || process.env;
    this.homedir = options.homedir || os.homedir();
    this.platform = options.platform || process.platform;
    this.timeoutMs = parseInt(options.timeoutMs, 10) || 4000;
    this.emit = options.emit || function () {};
    this.xserverManager = options.xserverManager || null;
    this.client = null;
    this.channels = new Set();
    this.closed = false;
    this._errorReported = false;
    this._managedNotified = false;
  }

  attach(client) {
    var self = this;
    this.client = client;
    client.on('x11', function (info, accept, reject) {
      if (self.closed || typeof accept !== 'function') {
        try { if (typeof reject === 'function') reject(); } catch (e) {}
        return;
      }
      var stream;
      try {
        stream = accept();
      } catch (e) {
        try { if (typeof reject === 'function') reject(); } catch (e2) {}
        return;
      }
      if (!stream) return;
      self._serveChannel(stream, info || {});
    });
  }

  _reportError(message) {
    MyLog.warn('x11 relay error', {
      sessionId: this.sessionId,
      connectionId: this.connectionId,
      display: this.display,
      message: message
    });
    if (this.closed || this._errorReported) return;
    this._errorReported = true;
    try {
      this.emit('ssh:x11', {
        sessionId: this.sessionId,
        connectionId: this.connectionId,
        state: 'error',
        level: 'error',
        message: message
      });
    } catch (e) {}
  }

  async _serveChannel(remote, info) {
    var self = this;
    var entry = { remote: remote, socket: null, rewriter: null, closed: false, aborted: false };
    this.channels.add(entry);

    function cleanup(destroyRemote) {
      if (entry.closed) return;
      entry.closed = true;
      self.channels.delete(entry);
      if (entry.socket) {
        var sock = entry.socket;
        entry.socket = null;
        try { sock.destroy(); } catch (e) {}
      }
      try { remote.removeListener('data', onRemoteData); } catch (e) {}
      try {
        if (destroyRemote) remote.destroy();
        else remote.end();
      } catch (e) {}
    }
    function onRemoteData(chunk) {
      if (entry.closed) return;
      var out;
      try {
        out = entry.rewriter.push(chunk);
      } catch (e) {
        cleanup(true);
        return;
      }
      if (out && out.length) {
        try { entry.socket.write(out); } catch (e) { cleanup(true); }
      }
    }

    remote.on('error', function () {
      if (!entry.closed) {
        if (!entry.socket) entry.aborted = true;
        cleanup(true);
      }
    });
    remote.on('close', function () {
      if (!entry.closed) {
        if (!entry.socket) entry.aborted = true;
        cleanup(true);
      }
    });
    remote.on('end', function () {
      if (!entry.closed) {
        if (!entry.socket) entry.aborted = true;
        cleanup(true);
      }
    });
    try { remote.pause(); } catch (e) {}

    var rawDisplay = this.display;
    var displayInfo;
    var auth = null;
    try {
      if (!rawDisplay && this.xserverManager && typeof this.xserverManager.ensure === 'function') {
        // 留空“本地 X 显示”时优先使用每个 SSH 会话独立的隔离 X 服务器
        var managed = await this.xserverManager.ensure(this.sessionId);
        if (this.closed) {
          try { this.xserverManager.release(this.sessionId); } catch (e) {}
          cleanup(true);
          return;
        }
        rawDisplay = managed.display;
        displayInfo = parseDisplay(rawDisplay, this.platform);
        auth = { name: managed.auth.name, data: Buffer.from(managed.auth.data) };
        if (!this._managedNotified) {
          this._managedNotified = true;
          try {
            this.emit('ssh:x11', {
              sessionId: this.sessionId,
              connectionId: this.connectionId,
              state: 'managed',
              level: 'info',
              message: '已启动隔离 X 显示（:' + managed.displayNumber + '），仅当前会话可用，剪贴板共享已禁用'
            });
          } catch (e) {}
        }
      } else {
        rawDisplay = String(rawDisplay || (this.env && this.env.DISPLAY) || ':0').trim();
        displayInfo = parseDisplay(rawDisplay, this.platform);
        auth = readCookie(displayInfo, {
          authFile: this.authFile,
          env: this.env,
          homedir: this.homedir,
          hostname: os.hostname()
        });
      }
    } catch (e) {
      // 会话关闭/退出时取消内置 X 服务器启动，不再向界面弹出过期错误
      if (!this.closed) this._reportError((e && e.message) || '本机 X 显示地址格式无效');
      cleanup(true);
      return;
    }

    var connected;
    try {
      connected = await connectLocalX11(displayInfo, this.timeoutMs);
    } catch (e) {
      var connectHint = (!this.display && this.xserverManager)
        ? '。内置隔离 X 服务器连接失败，请重试或查看日志。'
        : '。请确认本机已启动 X 服务器（Windows 如 VcXsrv/Xming，macOS 如 XQuartz，Linux 使用桌面 X 服务），并检查连接设置中的“本地 X 显示”或 DISPLAY 环境变量。';
      this._reportError('无法连接本机 X 服务器（' + rawDisplay + '）：' + ((e && e.message) || e) + connectHint);
      cleanup(true);
      return;
    }

    if (entry.closed || entry.aborted || this.closed) {
      try { connected.socket.destroy(); } catch (e) {}
      cleanup(true);
      return;
    }

    var socket = connected.socket;
    entry.socket = socket;
    entry.rewriter = new X11SetupRewriter(auth);

    socket.on('data', function (chunk) {
      if (entry.closed) return;
      try { remote.write(chunk); } catch (e) { cleanup(true); }
    });
    socket.on('error', function (err) {
      MyLog.warn('x11 local socket error', { error: err && err.message });
      cleanup(true);
    });
    socket.on('close', function () {
      if (!entry.closed) cleanup(false);
    });

    remote.on('data', onRemoteData);
    try { remote.resume(); } catch (e) {}

    MyLog.info('x11 relay connected', {
      sessionId: this.sessionId,
      connectionId: this.connectionId,
      display: rawDisplay,
      endpoint: endpointLabel(connected.endpoint),
      hasCookie: !!auth,
      origin: info && info.originAddr ? String(info.originAddr) : ''
    });
  }

  close() {
    this.closed = true;
    var self = this;
    Array.from(this.channels).forEach(function (entry) {
      if (!entry || entry.closed) return;
      entry.closed = true;
      if (entry.socket) {
        try { entry.socket.destroy(); } catch (e) {}
        entry.socket = null;
      }
      try { entry.remote.destroy(); } catch (e) {}
      self.channels.delete(entry);
    });
    this.channels.clear();
    if (this.xserverManager && typeof this.xserverManager.release === 'function') {
      try { this.xserverManager.release(this.sessionId); } catch (e) {}
    }
  }
}

module.exports = {
  X11Relay,
  X11SetupRewriter,
  parseDisplay,
  parseXauthority,
  selectCookie,
  readCookie,
  authFilePath,
  connectLocalX11,
  endpointLabel,
  X11_AUTH_NAME
};
