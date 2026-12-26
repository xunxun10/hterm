'use strict';

/**
 * 内置隔离 X 服务器管理（Windows 版使用随安装包分发的 VcXsrv）。
 *
 * 安全约束：
 * - 每个 SSH 会话按需启动独立 X 服务器实例，互不共享显示、剪贴板和输入；
 * - 生成独立的随机 MIT-MAGIC-COOKIE-1 写入临时 Xauthority 文件，通过 -auth 传给 VcXsrv；
 * - 禁止使用 -ac 关闭访问控制，强制 -noclipboard / -noprimary 禁用剪贴板桥接；
 * - 会话关闭或应用退出时结束进程并清理临时认证文件。
 *
 * 注意：VcXsrv 的 Windows 端口只支持 TCP 传输并默认监听所有网卡，因此访问控制依赖
 * 高强度随机 cookie；HTerm 不会修改系统防火墙规则，请保持系统防火墙开启，不要为
 * 该程序放行外部入站连接。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const childProcess = require('child_process');
const { AppError } = require('../util/errors');
const MyLog = require('../util/my_log');

const X11_AUTH_NAME = 'MIT-MAGIC-COOKIE-1';
const DEFAULT_TIMEOUT_MS = 8000;
const DISPLAY_MIN = 100;
const DISPLAY_MAX = 999;
const TEMP_PREFIX = 'hterm-x11-';

function u16(n) {
  var b = Buffer.alloc(2);
  b.writeUInt16BE(n & 0xffff, 0);
  return b;
}

function xauthString(value) {
  var b = Buffer.isBuffer(value) ? value : Buffer.from(String(value === undefined || value === null ? '' : value), 'latin1');
  return Buffer.concat([u16(b.length), b]);
}

/** 按 Xauthority 二进制格式编码一条认证记录 */
function encodeXauthorityEntry(family, address, number, name, data) {
  return Buffer.concat([
    u16(family),
    xauthString(address),
    xauthString(number),
    xauthString(name),
    xauthString(data)
  ]);
}

/** 生成适用于指定 display 编号的 MIT-MAGIC-COOKIE-1 认证文件内容（FamilyWild） */
function buildXauthorityCookie(displayNumber, cookie) {
  return encodeXauthorityEntry(65535, Buffer.alloc(0), String(displayNumber), X11_AUTH_NAME, cookie);
}

function resolveXServerExecutable(options) {
  options = options || {};
  if (Object.prototype.hasOwnProperty.call(options, 'executable')) {
    return options.executable ? String(options.executable) : '';
  }
  var candidates = [];
  if (options.resourcesPath) candidates.push(path.join(String(options.resourcesPath), 'xserver', 'vcxsrv.exe'));
  if (options.appRoot) candidates.push(path.join(String(options.appRoot), 'vendor', 'vcxsrv', 'vcxsrv.exe'));
  candidates.push(path.join(__dirname, '..', 'vendor', 'vcxsrv', 'vcxsrv.exe'));
  for (var i = 0; i < candidates.length; i++) {
    try {
      if (fs.existsSync(candidates[i])) return candidates[i];
    } catch (e) {}
  }
  return '';
}

function checkPortFree(port, host) {
  return new Promise(function (resolve) {
    var server = net.createServer();
    var done = false;
    function finish(free) {
      if (done) return;
      done = true;
      try { server.close(); } catch (e) {}
      resolve(free);
    }
    server.once('error', function () { finish(false); });
    try {
      server.listen({ port: port, host: host || '127.0.0.1', exclusive: true }, function () { finish(true); });
    } catch (e) {
      finish(false);
    }
  });
}

function probePort(port, host) {
  return new Promise(function (resolve) {
    var socket = net.createConnection({ port: port, host: host || '127.0.0.1' });
    var done = false;
    function finish(ok) {
      if (done) return;
      done = true;
      try { socket.destroy(); } catch (e) {}
      resolve(ok);
    }
    socket.setTimeout(300, function () { finish(false); });
    socket.once('connect', function () { finish(true); });
    socket.once('error', function () { finish(false); });
  });
}

function removeDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch (e) {
    try { MyLog.warn('x11 temp cleanup failed', { dir: dir, error: e && e.message }); } catch (err) {}
  }
}

class XServerManager {
  constructor(options) {
    options = options || {};
    this.platform = options.platform || process.platform;
    this.tempRoot = options.tempRoot || path.join(os.tmpdir(), 'hterm-x11');
    this.timeoutMs = parseInt(options.timeoutMs, 10) || DEFAULT_TIMEOUT_MS;
    this.spawn = typeof options.spawn === 'function' ? options.spawn : childProcess.spawn;
    var resolvedExecutable = resolveXServerExecutable(options);
    this.executable = resolvedExecutable ? path.resolve(resolvedExecutable) : '';
    this.servers = new Map();
    // 显示编号 -> 占用令牌（启动中的 slot 或已启动记录的 claimOwner）
    this.claimedDisplays = new Map();
    // 同一 SSH 会话并发 ensure 共用一次启动流程
    this.pendingStarts = new Map();
  }

  supportsManaged() {
    return this.platform === 'win32';
  }

  isAvailable() {
    if (!this.supportsManaged() || !this.executable) return false;
    try { return fs.existsSync(this.executable); } catch (e) { return false; }
  }

  /** 清理上次异常退出遗留的临时目录，仅处理本管理器自己的前缀目录 */
  cleanStale() {
    var entries;
    try { entries = fs.readdirSync(this.tempRoot); } catch (e) { return; }
    var self = this;
    entries.forEach(function (name) {
      if (name.indexOf(TEMP_PREFIX) !== 0) return;
      removeDir(path.join(self.tempRoot, name));
    });
  }

  _removeRecord(record) {
    if (!record || record.closed) return;
    record.closed = true;
    if (this.servers.get(record.sessionId) === record) this.servers.delete(record.sessionId);
    if (record.displayNumber !== undefined &&
        this.claimedDisplays.get(record.displayNumber) === record.claimOwner) {
      this.claimedDisplays.delete(record.displayNumber);
    }
    if (record.auth && record.auth.data && Buffer.isBuffer(record.auth.data)) {
      try { record.auth.data.fill(0); } catch (e) {}
    }
    if (record.child && record.child.exitCode === null) {
      try { record.child.kill(); } catch (e) {}
    }
    removeDir(record.tempDir);
  }

  _canceledError() {
    return new AppError('X11_SERVER_START_CANCELED', '内置 X 服务器启动已取消');
  }

  _cancelPendingStart(key) {
    var slot = this.pendingStarts.get(key);
    if (!slot) return;
    slot.canceled = true;
    if (this.pendingStarts.get(key) === slot) this.pendingStarts.delete(key);
    var record = slot.record;
    slot.record = null;
    if (record) this._removeRecord(record);
  }

  async _pickDisplay(slot) {
    var owner = slot ? slot.claimOwner : {};
    for (var attempt = 0; attempt < 120; attempt++) {
      if (slot && slot.canceled) throw this._canceledError();
      var n = DISPLAY_MIN + crypto.randomInt(DISPLAY_MAX - DISPLAY_MIN + 1);
      if (this.claimedDisplays.has(n)) continue;
      // 先占住编号再等待端口检查，避免并发 ensure 选中同一个显示编号
      this.claimedDisplays.set(n, owner);
      var port = 6000 + n;
      var free = await checkPortFree(port, '127.0.0.1');
      if (slot && slot.canceled) {
        if (this.claimedDisplays.get(n) === owner) this.claimedDisplays.delete(n);
        throw this._canceledError();
      }
      if (free) return n;
      if (this.claimedDisplays.get(n) === owner) this.claimedDisplays.delete(n);
    }
    throw new AppError('X11_SERVER_START_FAILED', '没有可用的本机 X 显示编号');
  }

  async _waitReady(record, slot) {
    var started = Date.now();
    while (Date.now() - started < this.timeoutMs) {
      if (slot && slot.canceled) throw this._canceledError();
      if (record.startError) throw record.startError;
      if (record.exited || record.closed || (record.child && record.child.exitCode !== null)) {
        throw new AppError('X11_SERVER_START_FAILED', '启动内置 X 服务器失败（进程已退出）');
      }
      if (await probePort(record.port, '127.0.0.1')) {
        if (slot && slot.canceled) throw this._canceledError();
        if (record.exited || record.closed) {
          throw new AppError('X11_SERVER_START_FAILED', '启动内置 X 服务器失败（进程已退出）');
        }
        return;
      }
      await new Promise(function (resolve) { setTimeout(resolve, 60); });
    }
    throw new AppError('X11_SERVER_START_FAILED', '启动内置 X 服务器超时');
  }

  _publicInfo(record) {
    return {
      sessionId: record.sessionId,
      display: record.display,
      displayNumber: record.displayNumber,
      port: record.port,
      auth: { name: record.auth.name, data: Buffer.from(record.auth.data) },
      authFile: record.authFile,
      managed: true
    };
  }

  async ensure(sessionId) {
    var key = String(sessionId || '').trim();
    if (!key) throw new AppError('INVALID_ARGUMENT', '缺少 SSH 会话 ID');
    var existing = this.servers.get(key);
    if (existing) {
      if (!existing.closed && !existing.exited && existing.child && existing.child.exitCode === null) {
        return this._publicInfo(existing);
      }
      this._removeRecord(existing);
    }
    if (!this.supportsManaged()) {
      throw new AppError('X11_SERVER_UNAVAILABLE', '当前平台不支持内置隔离 X 服务器');
    }
    if (!this.isAvailable()) {
      throw new AppError('X11_SERVER_UNAVAILABLE', '未找到内置隔离 X 服务器，请在连接设置中填写本机 X 显示地址，或重新安装 HTerm');
    }
    var pending = this.pendingStarts.get(key);
    if (pending) return await pending.promise;

    var slot = { canceled: false, record: null, claimOwner: {}, promise: null };
    slot.promise = this._startServer(key, slot);
    this.pendingStarts.set(key, slot);
    try {
      return await slot.promise;
    } finally {
      if (this.pendingStarts.get(key) === slot) this.pendingStarts.delete(key);
    }
  }

  async _startServer(key, slot) {
    var lastError = null;
    for (var attempt = 0; attempt < 3; attempt++) {
      if (slot.canceled) throw this._canceledError();
      var displayNumber = await this._pickDisplay(slot);
      var tempDir = '';
      var child = null;
      var record = null;
      try {
        if (slot.canceled) throw this._canceledError();
        fs.mkdirSync(this.tempRoot, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(this.tempRoot, 0o700); } catch (e) {}
        tempDir = fs.mkdtempSync(path.join(this.tempRoot, TEMP_PREFIX));
        try { fs.chmodSync(tempDir, 0o700); } catch (e) {}
        var cookie = crypto.randomBytes(16);
        var authFile = path.join(tempDir, 'Xauthority');
        fs.writeFileSync(authFile, buildXauthorityCookie(displayNumber, cookie), { mode: 0o600 });
        try { fs.chmodSync(authFile, 0o600); } catch (e) {}
        var args = [
          ':' + displayNumber,
          '-multiwindow',
          '-auth', authFile,
          '-noclipboard',
          '-noprimary',
          '-notrayicon',
          '-silent-dup-error'
        ];
        var env = Object.assign({}, process.env, {
          DISPLAY: ':' + displayNumber,
          XAUTHORITY: authFile
        });
        child = this.spawn(this.executable, args, {
          cwd: path.dirname(this.executable),
          env: env,
          stdio: 'ignore',
          windowsHide: true
        });
        record = {
          sessionId: key,
          displayNumber: displayNumber,
          display: '127.0.0.1:' + displayNumber,
          port: 6000 + displayNumber,
          auth: { name: X11_AUTH_NAME, data: cookie },
          authFile: authFile,
          tempDir: tempDir,
          child: child,
          claimOwner: slot.claimOwner,
          closed: false,
          exited: false,
          startError: null
        };
        slot.record = record;
        var self = this;
        if (child && typeof child.once === 'function') {
          child.once('exit', function () {
            record.exited = true;
            self._removeRecord(record);
          });
          child.once('error', function (err) {
            record.exited = true;
            record.startError = new AppError('X11_SERVER_START_FAILED', '启动内置 X 服务器失败：' + ((err && err.message) || err));
            self._removeRecord(record);
          });
        }
        await this._waitReady(record, slot);
        if (slot.canceled || record.closed) throw this._canceledError();
        this.servers.set(key, record);
        slot.record = null;
        MyLog.info('x11 server started', { sessionId: key, display: ':' + displayNumber, port: record.port, executable: path.basename(this.executable) });
        return this._publicInfo(record);
      } catch (e) {
        lastError = e;
        if (record) {
          this._removeRecord(record);
          if (slot.record === record) slot.record = null;
        } else {
          if (this.claimedDisplays.get(displayNumber) === slot.claimOwner) {
            this.claimedDisplays.delete(displayNumber);
          }
          removeDir(tempDir);
          if (child && child.exitCode === null) { try { child.kill(); } catch (err) {} }
        }
        if (slot.canceled) throw this._canceledError();
        if (e && e.code === 'X11_SERVER_UNAVAILABLE') throw e;
        if (e && /ENOENT/.test(String(e.message || ''))) {
          throw new AppError('X11_SERVER_START_FAILED', '启动内置 X 服务器失败：未找到可执行文件');
        }
        MyLog.warn('x11 server start attempt failed', { sessionId: key, attempt: attempt + 1, error: e && e.message });
      }
    }
    throw lastError instanceof AppError
      ? lastError
      : new AppError('X11_SERVER_START_FAILED', '启动内置 X 服务器失败：' + ((lastError && lastError.message) || lastError || '未知错误'));
  }

  release(sessionId) {
    var key = String(sessionId || '').trim();
    if (!key) return;
    this._cancelPendingStart(key);
    var record = this.servers.get(key);
    if (record) this._removeRecord(record);
  }

  stopAll() {
    var self = this;
    Array.from(this.pendingStarts.keys()).forEach(function (key) { self._cancelPendingStart(key); });
    Array.from(this.servers.values()).forEach(function (record) { self._removeRecord(record); });
    this.servers.clear();
    this.pendingStarts.clear();
    this.claimedDisplays.clear();
  }

  status() {
    return {
      supported: this.supportsManaged(),
      available: this.isAvailable(),
      running: this.servers.size
    };
  }
}

module.exports = {
  XServerManager,
  resolveXServerExecutable,
  encodeXauthorityEntry,
  buildXauthorityCookie,
  X11_AUTH_NAME,
  DISPLAY_MIN,
  DISPLAY_MAX,
  TEMP_PREFIX
};
