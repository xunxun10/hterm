'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const core = require('./vault_core');
const { AppError } = require('../util/errors');
const deviceKey = require('../util/device_key');
const MyLog = require('../util/my_log');
const connectionBatch = require('./connection_batch');
const hostRange = require('./host_range');

function rangeSuffixes(hosts) {
  // 同一 /24 的 IPv4 范围用末段数字作名称后缀，其他情况用 1..N 序号
  var octets = [];
  var prefix = null;
  var samePrefix = hosts.length > 1;
  for (var i = 0; i < hosts.length; i++) {
    var m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})$/.exec(hosts[i]);
    if (!m) { samePrefix = false; break; }
    if (prefix === null) prefix = m[1];
    else if (prefix !== m[1]) { samePrefix = false; break; }
    octets.push(m[2]);
  }
  if (samePrefix && new Set(octets).size === hosts.length) return octets;
  return hosts.map(function (_, idx) { return String(idx + 1); });
}

const VAULT_FORMAT = 1;
const MIN_MASTER_LEN = 8;
const PROTOCOLS = ['ssh', 'vnc', 'rdp'];
const DEFAULT_PORTS = { ssh: 22, vnc: 5900, rdp: 3389 };

function normalizeProtocol(value, fallback) {
  var p = String(value === undefined || value === null || value === '' ? (fallback || 'ssh') : value).trim().toLowerCase();
  return PROTOCOLS.indexOf(p) >= 0 ? p : '';
}

/**
 * 凭据保险库：
 * - 随机 DEK 加密全部连接与凭据（AES-256-GCM）
 * - DEK 可用主密码、系统安全存储、设备绑定三种方式包装
 * - 设置主密码后只保留主密码包装，启动必须输入主密码
 * - 明文只存在于主进程内存，不暴露明文读取接口给渲染进程
 */
class Vault {
  constructor(options) {
    this.file = options.file;
    this.safeStorage = options.safeStorage || null;
    this.platform = options.platform || process.platform;
    this.getMaterial = options.getMaterial || deviceKey.collectDeviceMaterial;
    this.scrypt = options.scrypt || core.SCRYPT;
    this.dek = null;
    this.wraps = null;
    this.payload = null;
    this.unlockMode = null;
    this.safeBackend = 'unavailable';
    this.lastAutoError = '';
  }

  _safeAvailable() {
    if (!this.safeStorage) return false;
    try {
      if (!this.safeStorage.isEncryptionAvailable()) return false;
      if (this.platform === 'linux' && typeof this.safeStorage.getSelectedStorageBackend === 'function') {
        var backend = String(this.safeStorage.getSelectedStorageBackend() || 'unknown');
        this.safeBackend = backend;
        if (backend === 'basic_text' || backend === 'unknown' || backend === 'unavailable') return false;
      } else if (this.platform === 'linux') {
        this.safeBackend = 'unknown';
        return false;
      } else {
        this.safeBackend = this.platform === 'win32' ? 'dpapi' : 'system';
      }
      return true;
    } catch (e) {
      this.safeBackend = 'unavailable';
      return false;
    }
  }

  _material() {
    try {
      return this.getMaterial();
    } catch (e) {
      return 'hterm-device-fallback:' + process.platform + ':' + process.arch;
    }
  }

  async _makeSafeWrap(dek) {
    if (!this._safeAvailable()) return null;
    try {
      var encrypted = this.safeStorage.encryptString((dek || this.dek).toString('base64'));
      return { data: Buffer.from(encrypted).toString('base64'), backend: this.safeBackend };
    } catch (e) {
      MyLog.warn('safeStorage wrap failed', e.message);
      return null;
    }
  }

  async _makeDeviceWrap(dek) {
    var salt = crypto.randomBytes(16);
    var kek = await deviceKey.deriveDeviceKek(this._material(), salt, core);
    try {
      var box = core.wrapDekWithKey(dek || this.dek, kek);
      return { salt: salt.toString('base64'), iv: box.iv, tag: box.tag, data: box.data };
    } finally {
      core.zero(kek);
    }
  }

  async _buildAutoWraps(dek) {
    var key = dek || this.dek;
    var auto = {};
    var safe = await this._makeSafeWrap(key);
    if (safe) auto.safeStorage = safe;
    auto.device = await this._makeDeviceWrap(key);
    return auto;
  }

  _newPayload() {
    return { connections: [], secrets: {}, settings: {} };
  }

  _writeFile(opts) {
    opts = opts || {};
    if (!this.dek || !this.payload) throw new AppError('VAULT_LOCKED', '保险库尚未解锁');
    var doc = {
      format: VAULT_FORMAT,
      updatedAt: new Date().toISOString(),
      wraps: this.wraps,
      payload: core.encryptPayload(this.dek, this.payload)
    };
    var dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    var bak = this.file + '.bak';
    if (fs.existsSync(this.file) && !opts.dropBackup) {
      try {
        fs.copyFileSync(this.file, bak);
        try { fs.chmodSync(bak, 0o600); } catch (e) {}
      } catch (e) {}
    }
    var tmp = this.file + '.tmp-' + process.pid + '-' + Date.now();
    var fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(doc, null, 2), 'utf8');
      try { fs.fsyncSync(fd); } catch (e) {}
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch (e) {}
    this._currentDoc = doc;
    if (opts.dropBackup) {
      // 主密码/自动解锁状态变更后，不能保留旧包装（例如仍可用系统安全存储或设备绑定的 .bak）
      try {
        if (fs.existsSync(bak)) fs.unlinkSync(bak);
      } catch (e) {
        try {
          fs.writeFileSync(bak, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
        } catch (e2) {}
      }
    }
  }

  _dropAutoBackup() {
    var bak = this.file + '.bak';
    try {
      if (!fs.existsSync(bak)) return;
      var doc = null;
      try { doc = JSON.parse(fs.readFileSync(bak, 'utf8')); } catch (e) {}
      if (doc && doc.wraps && doc.wraps.master) return;
      // 已设置主密码时，清理仍带自动解锁包装（或无法识别）的旧备份
      try {
        fs.unlinkSync(bak);
      } catch (e) {
        try {
          fs.copyFileSync(this.file, bak);
          try { fs.chmodSync(bak, 0o600); } catch (e2) {}
        } catch (e3) {}
      }
    } catch (e) {}
  }

  _readFile() {
    var raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      throw new AppError('VAULT_READ_FAILED', '读取保险库失败: ' + e.message);
    }
    var doc;
    try {
      doc = JSON.parse(raw);
    } catch (e) {
      throw new AppError('VAULT_CORRUPT', '保险库文件已损坏，无法解析');
    }
    if (!doc || doc.format !== VAULT_FORMAT || !doc.wraps || !doc.payload) {
      throw new AppError('VAULT_CORRUPT', '保险库文件格式不受支持');
    }
    return doc;
  }

  async init() {
    if (!fs.existsSync(this.file)) {
      this.dek = core.newDataKey();
      this.payload = this._newPayload();
      this.wraps = { auto: await this._buildAutoWraps() };
      this.unlockMode = this.wraps.auto.safeStorage ? 'safe_storage' : 'device';
      this._writeFile();
      MyLog.info('vault created, auto unlock mode:', this.unlockMode);
      return this.status();
    }
    var doc = this._readFile();
    this.wraps = doc.wraps;
    if (this.wraps.master) {
      this._lockState();
      this._dropAutoBackup();
      return this.status();
    }
    var unlocked = await this.unlockAuto();
    if (!unlocked) {
      MyLog.warn('vault auto unlock failed:', this.lastAutoError);
    }
    return this.status();
  }

  _lockState() {
    if (this.dek) core.zero(this.dek);
    this.dek = null;
    this.payload = null;
    this.unlockMode = null;
  }

  lock() {
    this._lockState();
    return this.status();
  }

  status() {
    var hasMaster = !!(this.wraps && this.wraps.master);
    var hasAuto = !!(this.wraps && this.wraps.auto && (this.wraps.auto.safeStorage || this.wraps.auto.device));
    return {
      exists: fs.existsSync(this.file),
      locked: !this.payload,
      hasMaster: hasMaster,
      canAutoUnlock: !this.payload && !hasMaster && hasAuto,
      autoModes: (this.wraps && this.wraps.auto) ? Object.keys(this.wraps.auto) : [],
      unlockMode: this.unlockMode,
      safeBackend: this.safeBackend,
      lastAutoError: this.lastAutoError || ''
    };
  }

  _unwrapPayload(dek) {
    var payload;
    try {
      payload = core.decryptPayload(dek, this._currentDoc.payload);
    } catch (e) {
      throw new AppError('VAULT_DECRYPT_FAILED', '保险库解密失败，文件可能已损坏');
    }
    if (!payload || typeof payload !== 'object') throw new AppError('VAULT_CORRUPT', '保险库内容格式错误');
    payload.connections = Array.isArray(payload.connections) ? payload.connections : [];
    payload.secrets = payload.secrets && typeof payload.secrets === 'object' ? payload.secrets : {};
    payload.settings = payload.settings && typeof payload.settings === 'object' ? payload.settings : {};
    return payload;
  }

  async unlockAuto() {
    this.lastAutoError = '';
    if (!this.wraps || this.wraps.master) {
      this.lastAutoError = '已设置主密码，需要输入主密码解锁';
      return false;
    }
    var doc = this._readFile();
    this._currentDoc = doc;
    this.wraps = doc.wraps;
    var auto = doc.wraps.auto || {};
    if (auto.safeStorage && this._safeAvailable()) {
      try {
        var b64 = this.safeStorage.decryptString(Buffer.from(auto.safeStorage.data, 'base64'));
        var dek = Buffer.from(b64, 'base64');
        if (dek.length === core.KEY_LEN) {
          var payload = this._unwrapPayload(dek);
          this.dek = dek;
          this.payload = payload;
          this.unlockMode = 'safe_storage';
          return true;
        }
      } catch (e) {
        MyLog.warn('safeStorage auto unlock failed:', e.message);
      }
    }
    if (auto.device) {
      try {
        var salt = Buffer.from(auto.device.salt, 'base64');
        var kek = await deviceKey.deriveDeviceKek(this._material(), salt, core);
        try {
          var dek2 = core.unwrapDekWithKey(auto.device, kek);
          var payload2 = this._unwrapPayload(dek2);
          this.dek = dek2;
          this.payload = payload2;
          this.unlockMode = 'device';
          return true;
        } finally {
          core.zero(kek);
        }
      } catch (e) {
        MyLog.warn('device auto unlock failed:', e.message);
      }
    }
    this.lastAutoError = '自动解锁失败：系统安全存储或设备环境已变化';
    return false;
  }

  async unlockWithMaster(password) {
    if (typeof password !== 'string' || !password) {
      throw new AppError('INVALID_MASTER', '请输入主密码');
    }
    var doc = this._readFile();
    if (!doc.wraps.master) throw new AppError('NO_MASTER', '未设置主密码');
    var dek;
    try {
      dek = await core.unwrapDekWithSecret(doc.wraps.master, password);
    } catch (e) {
      throw new AppError('INVALID_MASTER', '主密码不正确');
    }
    this._currentDoc = doc;
    var payload;
    try {
      payload = this._unwrapPayload(dek);
    } catch (e) {
      core.zero(dek);
      throw e;
    }
    if (this.dek) core.zero(this.dek);
    this.wraps = doc.wraps;
    this.dek = dek;
    this.payload = payload;
    this.unlockMode = 'master';
    this.lastAutoError = '';
    return this.status();
  }

  _requireUnlocked() {
    if (!this.payload) throw new AppError('VAULT_LOCKED', '保险库已锁定，请先解锁');
  }

  async setMasterPassword(currentPassword, newPassword) {
    this._requireUnlocked();
    if (typeof newPassword !== 'string' || newPassword.length < MIN_MASTER_LEN) {
      throw new AppError('WEAK_MASTER', '主密码至少需要 ' + MIN_MASTER_LEN + ' 个字符');
    }
    if (newPassword.length > 256) throw new AppError('WEAK_MASTER', '主密码过长');
    if (this.wraps.master) {
      await this._verifyMaster(currentPassword);
    }
    // 更换解锁方式时轮换 DEK，使旧文件副本中的旧 DEK 无法解密后续写入的载荷
    var oldDek = this.dek;
    var oldWraps = this.wraps;
    var newDek = core.newDataKey();
    var wrap;
    try {
      wrap = await core.wrapDekWithSecret(newDek, newPassword, this.scrypt);
    } catch (e) {
      core.zero(newDek);
      throw e;
    }
    this.dek = newDek;
    this.wraps = { master: wrap };
    try {
      this._writeFile({ dropBackup: true });
    } catch (e) {
      core.zero(newDek);
      this.dek = oldDek;
      this.wraps = oldWraps;
      throw e;
    }
    core.zero(oldDek);
    this.unlockMode = 'master';
    return this.status();
  }

  async removeMasterPassword(currentPassword) {
    this._requireUnlocked();
    if (!this.wraps.master) throw new AppError('NO_MASTER', '当前未设置主密码');
    await this._verifyMaster(currentPassword);
    var oldDek = this.dek;
    var oldWraps = this.wraps;
    var newDek = core.newDataKey();
    var auto;
    try {
      auto = await this._buildAutoWraps(newDek);
    } catch (e) {
      core.zero(newDek);
      throw e;
    }
    this.dek = newDek;
    this.wraps = { auto: auto };
    try {
      this._writeFile({ dropBackup: true });
    } catch (e) {
      core.zero(newDek);
      this.dek = oldDek;
      this.wraps = oldWraps;
      throw e;
    }
    core.zero(oldDek);
    this.unlockMode = this.wraps.auto.safeStorage ? 'safe_storage' : 'device';
    return this.status();
  }

  async _verifyMaster(password) {
    if (typeof password !== 'string' || !password) throw new AppError('INVALID_MASTER', '请输入当前主密码');
    try {
      var dek = await core.unwrapDekWithSecret(this.wraps.master, password);
      core.zero(dek);
    } catch (e) {
      throw new AppError('INVALID_MASTER', '当前主密码不正确');
    }
  }

  // ---------------- 连接配置与凭据 ----------------

  listConnections() {
    this._requireUnlocked();
    var self = this;
    return this.payload.connections.map(function (c) { return self._sanitizeConnection(c); });
  }

  /**
   * 计算某个连接最终生效的密码：
   * - 设置了 passwordFrom 时沿来源链查找（带环路保护），忽略自身的密码
   * - 未设置来源时读取自己的凭据；rememberPassword=false 视为未保存
   */
  _passwordFor(connection, visited) {
    if (!connection) return '';
    visited = visited || new Set();
    if (visited.has(connection.id)) return '';
    visited.add(connection.id);
    if (connection.authType !== 'password') return '';
    if (connection.passwordFrom) {
      var source = this.payload.connections.find(function (c) { return c.id === connection.passwordFrom; });
      return source ? this._passwordFor(source, visited) : '';
    }
    if (connection.rememberPassword === false) return '';
    var secret = this.payload.secrets[connection.id];
    return secret && typeof secret.password === 'string' ? secret.password : '';
  }

  _sanitizeConnection(c) {
    var secret = this.payload.secrets[c.id] || {};
    var hasPassword = false;
    if ((c.authType || 'password') === 'password') {
      if (c.passwordFrom) hasPassword = !!this._passwordFor(c);
      else hasPassword = typeof secret.password === 'string' && secret.password.length > 0;
    }
    var protocol = c.protocol || 'ssh';
    return {
      id: c.id,
      name: c.name || '',
      group: c.group || '',
      protocol: protocol,
      domain: c.domain || '',
      host: c.host || '',
      port: c.port || DEFAULT_PORTS[protocol] || 22,
      username: c.username || '',
      authType: c.authType || 'password',
      privateKeyPath: c.privateKeyPath || '',
      agent: c.agent || '',
      rememberPassword: c.rememberPassword !== false,
      rememberPassphrase: c.rememberPassphrase !== false,
      hasPassword: hasPassword,
      hasPassphrase: typeof secret.passphrase === 'string' && secret.passphrase.length > 0,
      passwordFrom: c.passwordFrom || '',
      createdAt: c.createdAt || '',
      updatedAt: c.updatedAt || ''
    };
  }

  _cleanProfile(input, previous) {
    var prev = previous || {};
    function str(v, fallback) {
      if (v === undefined || v === null) return fallback;
      return String(v).trim();
    }
    var name = str(input.name, prev.name || '');
    var host = str(input.host, prev.host || '');
    var protocol = normalizeProtocol(input.protocol, prev.protocol || 'ssh');
    if (!protocol) throw new AppError('INVALID_PROFILE', '不支持的连接类型');
    var username = str(input.username, prev.username || '');
    var defaultPort = DEFAULT_PORTS[protocol] || 22;
    var port = input.port === undefined || input.port === '' ? (input.protocol !== undefined && input.protocol !== prev.protocol ? defaultPort : (prev.port || defaultPort)) : parseInt(input.port, 10);
    var authType = str(input.authType, prev.authType || 'password');
    var domain = protocol === 'rdp' ? str(input.domain, prev.domain || '') : '';
    if (!host) throw new AppError('INVALID_PROFILE', '主机地址不能为空');
    if (/[\s\u0000-\u001f]/.test(host)) throw new AppError('INVALID_PROFILE', '主机地址包含非法字符');
    if (!username && protocol !== 'vnc') throw new AppError('INVALID_PROFILE', '用户名不能为空');
    if (/\s/.test(username)) throw new AppError('INVALID_PROFILE', '用户名不能包含空格');
    if (host.charAt(0) === '-' || username.charAt(0) === '-') throw new AppError('INVALID_PROFILE', '主机名和用户名不能以 - 开头');
    if (/\s/.test(host)) throw new AppError('INVALID_PROFILE', '主机地址不能包含空格');
    if (domain && /[\s\u0000-\u001f]/.test(domain)) throw new AppError('INVALID_PROFILE', '域包含非法字符');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AppError('INVALID_PROFILE', '端口必须在 1-65535 之间');
    if (['password', 'key', 'agent'].indexOf(authType) < 0) throw new AppError('INVALID_PROFILE', '不支持的认证方式');
    if (protocol !== 'ssh' && authType !== 'password') throw new AppError('INVALID_PROFILE', 'VNC 和远程桌面连接仅支持密码认证');
    if (!name) name = (username ? username + '@' : '') + host;
    var id = prev.id || (typeof input.id === 'string' && input.id ? input.id : crypto.randomUUID());
    var passwordFrom = authType === 'password' ? str(input.passwordFrom, prev.passwordFrom || '') : '';
    if (passwordFrom === id) throw new AppError('INVALID_PROFILE', '密码来源不能是连接自身');
    return {
      id: id,
      name: name,
      group: str(input.group, prev.group || ''),
      protocol: protocol,
      domain: domain,
      host: host,
      port: port,
      username: username,
      authType: authType,
      privateKeyPath: str(input.privateKeyPath, prev.privateKeyPath || ''),
      agent: str(input.agent, prev.agent || ''),
      rememberPassword: input.rememberPassword === undefined ? (prev.rememberPassword !== false) : !!input.rememberPassword,
      rememberPassphrase: input.rememberPassphrase === undefined ? (prev.rememberPassphrase !== false) : !!input.rememberPassphrase,
      passwordFrom: passwordFrom,
      createdAt: prev.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  _validatePasswordSource(id, passwordFrom, protocol) {
    if (!passwordFrom) return;
    if (passwordFrom === id) throw new AppError('INVALID_PROFILE', '密码来源不能是连接自身');
    var byId = {};
    this.payload.connections.forEach(function (c) { byId[c.id] = c; });
    var seen = {};
    var cur = passwordFrom;
    while (cur) {
      if (cur === id) throw new AppError('INVALID_PROFILE', '密码来源不能形成循环引用');
      if (seen[cur]) throw new AppError('INVALID_PROFILE', '密码来源存在循环引用');
      seen[cur] = true;
      var source = byId[cur];
      if (!source) throw new AppError('INVALID_PROFILE', '密码来源连接不存在');
      if ((source.authType || 'password') !== 'password') throw new AppError('INVALID_PROFILE', '只能共用密码认证方式的连接密码');
      if (protocol && (source.protocol || 'ssh') !== protocol) throw new AppError('INVALID_PROFILE', '只能共用相同连接类型的密码');
      cur = source.passwordFrom || '';
    }
  }

  /**
   * @param {object} input 连接字段
   * @param {object} secretUpdate { password?: undefined保持 | null清除 | string设置, passphrase同理 }
   */
  upsertConnection(input, secretUpdate) {
    this._requireUnlocked();
    input = input || {};
    var secretInput = secretUpdate || {};
    if (!this.payload.secrets) this.payload.secrets = {};
    var idx = -1;
    if (input.id) {
      idx = this.payload.connections.findIndex(function (c) { return c.id === input.id; });
      if (idx < 0) throw new AppError('NOT_FOUND', '连接不存在或已被删除');
    }
    var prev = idx >= 0 ? this.payload.connections[idx] : null;
    var rawHost = input.host === undefined || input.host === null ? (prev ? prev.host : '') : input.host;
    var hosts = hostRange.expandHosts(rawHost);
    if (hosts.length > 1) {
      var rangeProtocol = normalizeProtocol(input.protocol, prev ? prev.protocol : 'ssh');
      if (rangeProtocol && rangeProtocol !== 'ssh') throw new AppError('INVALID_HOST_RANGE', '仅 SSH 连接支持主机地址范围');
      if (input.id) throw new AppError('INVALID_HOST_RANGE', '编辑已有连接时主机地址不支持范围格式，请使用“新建连接”批量创建');
      return this._createRangeConnections(input, hosts, secretInput);
    }
    input = Object.assign({}, input, { host: hosts[0] });
    var profile = this._cleanProfile(input, prev);
    this._validatePasswordSource(profile.id, profile.passwordFrom, profile.protocol);
    var secret = Object.assign({}, this.payload.secrets[profile.id] || {});

    // 在单连接编辑中直接输入新密码时自动解除“共用密码”
    if (profile.authType === 'password' && profile.passwordFrom && typeof secretInput.password === 'string' && secretInput.password.length > 0) {
      profile.passwordFrom = '';
    }

    if (profile.authType === 'password') {
      delete secret.passphrase;
      if (profile.passwordFrom) {
        delete secret.password;
      } else if (!profile.rememberPassword) {
        delete secret.password;
      } else if (secretInput.password !== undefined) {
        if (typeof secretInput.password === 'string' && secretInput.password.length > 0) secret.password = secretInput.password;
        else delete secret.password;
      }
    } else if (profile.authType === 'key') {
      delete secret.password;
      if (!profile.rememberPassphrase) {
        delete secret.passphrase;
      } else if (secretInput.passphrase !== undefined) {
        if (typeof secretInput.passphrase === 'string' && secretInput.passphrase.length > 0) secret.passphrase = secretInput.passphrase;
        else delete secret.passphrase;
      }
    } else {
      delete secret.password;
      delete secret.passphrase;
    }

    if (idx >= 0) this.payload.connections[idx] = profile;
    else this.payload.connections.push(profile);

    if (Object.keys(secret).length > 0) this.payload.secrets[profile.id] = secret;
    else delete this.payload.secrets[profile.id];

    this._writeFile();
    return this._sanitizeConnection(profile);
  }

  /**
   * 把主机地址范围（如 192.168.1.1-30）展开成多个连接，校验全部通过后一次性写入。
   * 每个连接拥有独立 id 与凭据副本；名称自动追加末段数字（非 /24 范围用序号）。
   */
  _createRangeConnections(input, hosts, secretInput) {
    var self = this;
    var baseName = String(input.name === undefined || input.name === null ? '' : input.name).trim();
    var suffixes = rangeSuffixes(hosts);
    var profiles = hosts.map(function (host, i) {
      var itemInput = Object.assign({}, input, { host: host, name: baseName ? baseName + '-' + suffixes[i] : '' });
      delete itemInput.id;
      return self._cleanProfile(itemInput, null);
    });
    profiles.forEach(function (profile) { self._validatePasswordSource(profile.id, profile.passwordFrom, profile.protocol); });
    var secrets = profiles.map(function (profile) {
      var secret = {};
      if (profile.authType === 'password') {
        if (!profile.passwordFrom && profile.rememberPassword && typeof secretInput.password === 'string' && secretInput.password.length > 0) {
          secret.password = secretInput.password;
        }
      } else if (profile.authType === 'key') {
        if (profile.rememberPassphrase && typeof secretInput.passphrase === 'string' && secretInput.passphrase.length > 0) {
          secret.passphrase = secretInput.passphrase;
        }
      }
      return secret;
    });
    profiles.forEach(function (profile, i) {
      self.payload.connections.push(profile);
      if (Object.keys(secrets[i]).length > 0) self.payload.secrets[profile.id] = secrets[i];
      else delete self.payload.secrets[profile.id];
    });
    this._writeFile();
    return {
      created: profiles.length,
      hosts: hosts.slice(),
      connections: profiles.map(function (p) { return self._sanitizeConnection(p); })
    };
  }

  deleteConnection(id) {
    this._requireUnlocked();
    this.deleteConnections([id]);
    return true;
  }

  /**
   * 批量删除连接：校验通过后一次性删除，清理密码/口令与指向它们的“共用密码”引用。
   * 不存在的 id 会被忽略；全部不存在时报错。
   */
  deleteConnections(ids) {
    this._requireUnlocked();
    if (!Array.isArray(ids) || !ids.length) throw new AppError('INVALID_ARGUMENT', '请选择要删除的连接');
    var seen = {};
    var unique = [];
    ids.forEach(function (id) {
      if (typeof id !== 'string' || !id) throw new AppError('INVALID_ARGUMENT', '连接 ID 不合法');
      if (!seen[id]) { seen[id] = true; unique.push(id); }
    });
    var existing = {};
    this.payload.connections.forEach(function (c) { existing[c.id] = true; });
    var targets = unique.filter(function (id) { return existing[id]; });
    if (!targets.length) throw new AppError('NOT_FOUND', '连接不存在或已被删除');
    var del = {};
    targets.forEach(function (id) { del[id] = true; });
    this.payload.connections = this.payload.connections.filter(function (c) { return !del[c.id]; });
    targets.forEach(function (id) { delete this.payload.secrets[id]; }, this);
    // 解除指向被删除连接的密码共用，避免留下失效引用
    this.payload.connections.forEach(function (c) {
      if (c.passwordFrom && del[c.passwordFrom]) c.passwordFrom = '';
    });
    this._writeFile();
    return { deleted: targets.length, ids: targets };
  }

  // ---------------- 批量设置连接 ----------------

  exportConnectionsText() {
    this._requireUnlocked();
    return connectionBatch.serialize(this.listConnections());
  }

  /**
   * 按文本批量新增 / 更新 / 删除连接，全部校验通过后一次性写入保险库。
   * @param {string} text 文本格式连接列表
   * @param {object} opts { deleteMissing?: boolean }
   */
  applyConnectionBatch(text, opts) {
    this._requireUnlocked();
    opts = opts || {};
    var plan = connectionBatch.parse(text, this.listConnections(), { deleteMissing: !!opts.deleteMissing });
    if (plan.errors.length) {
      var preview = plan.errors.slice(0, 12).join('\n') + (plan.errors.length > 12 ? '\n… 共 ' + plan.errors.length + ' 条错误' : '');
      throw new AppError('BATCH_INVALID', preview, { errors: plan.errors });
    }

    var existingById = {};
    this.payload.connections.forEach(function (c) { existingById[c.id] = c; });

    var finalIds = plan.items.map(function (item) { return item.id || crypto.randomUUID(); });
    // 预校验“密码同”引用与循环（基于最终 id）
    var itemIndexByFinalId = {};
    finalIds.forEach(function (id, i) { itemIndexByFinalId[id] = i; });
    var refFinalIds = plan.items.map(function (item, i) {
      if (item.refItemIndex !== null && item.refItemIndex !== undefined) return finalIds[item.refItemIndex];
      if (item.refExistingId) return item.refExistingId;
      return '';
    });
    var state = {};
    function visitRef(i) {
      if (state[i] === 2) return false;
      if (state[i] === 1) return true;
      state[i] = 1;
      var refId = refFinalIds[i];
      var nextIdx = refId ? itemIndexByFinalId[refId] : undefined;
      if (nextIdx !== undefined && nextIdx !== i && visitRef(nextIdx)) return true;
      state[i] = 2;
      return false;
    }
    for (var v = 0; v < plan.items.length; v++) {
      if (refFinalIds[v] && visitRef(v)) {
        throw new AppError('BATCH_INVALID', '第 ' + plan.items[v].line + ' 行：“密码同”存在循环引用', { errors: ['第 ' + plan.items[v].line + ' 行：“密码同”存在循环引用'] });
      }
      if (refFinalIds[v] === finalIds[v]) {
        throw new AppError('BATCH_INVALID', '第 ' + plan.items[v].line + ' 行：“密码同”不能指向自身', { errors: ['第 ' + plan.items[v].line + ' 行：“密码同”不能指向自身'] });
      }
    }

    // 在副本上完成全部修改，校验无误后再替换并只写一次文件
    var connections = this.payload.connections.map(function (c) { return Object.assign({}, c); });
    var secrets = {};
    var oldSecrets = this.payload.secrets || {};
    Object.keys(oldSecrets).forEach(function (id) {
      secrets[id] = Object.assign({}, oldSecrets[id]);
    });

    var counts = { created: 0, updated: 0, deleted: 0, items: plan.items.length };
    plan.items.forEach(function (item, i) {
      var prev = item.id ? existingById[item.id] : null;
      var input = Object.assign({}, item.profile, {
        id: finalIds[i],
        passwordFrom: refFinalIds[i] || ''
      });
      var profile = this._cleanProfile(input, prev);
      var secret = Object.assign({}, secrets[profile.id] || {});
      if (profile.authType === 'password') {
        delete secret.passphrase;
        if (profile.passwordFrom) {
          delete secret.password;
        } else if (item.passwordRaw === '-') {
          delete secret.password;
        } else if (item.passwordRaw) {
          secret.password = item.passwordRaw;
        } else if (!profile.rememberPassword) {
          delete secret.password;
        }
      } else if (profile.authType === 'key') {
        delete secret.password;
        if (!profile.rememberPassphrase) delete secret.passphrase;
      } else {
        delete secret.password;
        delete secret.passphrase;
      }
      if (Object.keys(secret).length > 0) secrets[profile.id] = secret;
      else delete secrets[profile.id];

      if (prev) {
        var idx = connections.findIndex(function (c) { return c.id === profile.id; });
        if (idx >= 0) connections[idx] = profile; else connections.push(profile);
        counts.updated++;
      } else {
        connections.push(profile);
        counts.created++;
      }
    }, this);

    if (plan.deleteIds.length) {
      var delSet = {};
      plan.deleteIds.forEach(function (id) { delSet[id] = true; });
      connections = connections.filter(function (c) { return !delSet[c.id]; });
      plan.deleteIds.forEach(function (id) { delete secrets[id]; });
      counts.deleted = plan.deleteIds.length;
    }

    // 清理失效的共用引用（被删除的来源、非密码认证或来源不存在）
    var finalById = {};
    connections.forEach(function (c) { finalById[c.id] = c; });
    connections.forEach(function (c) {
      if (!c.passwordFrom) return;
      var src = finalById[c.passwordFrom];
      if (!src || src.id === c.id || src.authType !== 'password') c.passwordFrom = '';
    });

    this.payload.connections = connections;
    this.payload.secrets = secrets;
    this._writeFile();
    MyLog.info('connections batch applied', counts);
    return counts;
  }

  /** 仅主进程内部使用，用于建立 SSH 连接 */
  getConnectionForConnect(id) {
    this._requireUnlocked();
    var c = this.payload.connections.find(function (x) { return x.id === id; });
    if (!c) throw new AppError('NOT_FOUND', '连接不存在或已被删除');
    var profile = Object.assign({}, c);
    var secret = Object.assign({}, this.payload.secrets[c.id] || {});
    if (profile.authType === 'password' && profile.passwordFrom) {
      var shared = this._passwordFor(profile);
      if (shared) secret.password = shared;
    }
    return { profile: profile, secret: secret };
  }

  /**
   * 在终端中手工 ssh 到其他主机时，按主机/端口/用户名匹配已保存的连接以复用认证方式与凭据。
   * 优先精确匹配用户名，其次匹配同主机同端口的第一个连接；找不到返回 null。
   */
  matchConnectionForTarget(host, port, username) {
    this._requireUnlocked();
    var normHost = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    var normPort = parseInt(port, 10) || 22;
    var normUser = String(username || '').trim();
    if (!normHost) return null;
    var matches = this.payload.connections.filter(function (c) {
      if ((c.protocol || 'ssh') !== 'ssh') return false;
      var h = String(c.host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
      return h === normHost && (parseInt(c.port, 10) || 22) === normPort;
    });
    if (!matches.length) return null;
    var exact = matches.find(function (c) { return String(c.username || '').trim() === normUser; });
    var picked = exact || matches[0];
    return this.getConnectionForConnect(picked.id);
  }
}

module.exports = { Vault, VAULT_FORMAT, MIN_MASTER_LEN };
