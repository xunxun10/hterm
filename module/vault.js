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

const VAULT_FORMAT = 2;
const MIN_MASTER_LEN = 8;
// 主密码模式解锁后 12 小时自动锁定
const DEFAULT_MASTER_AUTO_LOCK_MS = 12 * 60 * 60 * 1000;
const PROTOCOLS = ['ssh', 'vnc', 'rdp'];
const DEFAULT_PORTS = { ssh: 22, vnc: 5900, rdp: 3389 };
const DATA_ENTRY_LIMIT = 5000;
const DATA_NAME_MAX = 200;
const DATA_VALUE_MAX = 1024 * 1024;
const DATA_REMARK_MAX = 4000;

function normalizeDataEntries(list) {
  if (!Array.isArray(list)) return [];
  var out = [];
  var seen = new Set();
  for (var i = 0; i < list.length; i++) {
    var e = list[i];
    if (!e || typeof e !== 'object') continue;
    var id = typeof e.id === 'string' ? e.id : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id: id,
      name: typeof e.name === 'string' ? e.name : (e.name === undefined || e.name === null ? '' : String(e.name)),
      remark: typeof e.remark === 'string' ? e.remark : (e.remark === undefined || e.remark === null ? '' : String(e.remark)),
      hasValue: !!e.hasValue,
      createdAt: typeof e.createdAt === 'string' ? e.createdAt : '',
      updatedAt: typeof e.updatedAt === 'string' ? e.updatedAt : ''
    });
  }
  return out;
}

function cloneDataEntry(entry) {
  return {
    id: entry.id,
    name: entry.name,
    remark: entry.remark,
    hasValue: !!entry.hasValue,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt
  };
}

function normalizeDataValues(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
  var out = {};
  Object.keys(map).forEach(function (id) {
    if (id && typeof map[id] === 'string') out[id] = map[id];
  });
  return out;
}

function dataEntryText(value, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', field + '格式错误');
  return value;
}

function normalizeProtocol(value, fallback) {
  var p = String(value === undefined || value === null || value === '' ? (fallback || 'ssh') : value).trim().toLowerCase();
  return PROTOCOLS.indexOf(p) >= 0 ? p : '';
}

/**
 * 凭据保险箱：
 * - 连接配置与普通凭据始终保存在自动解锁区域（系统安全存储 / 设备绑定）
 * - 勾选“放入保险箱”的连接，其密码 / 私钥口令保存在保险箱区，设置主密码后由主密码保护
 * - 设置主密码后启动时不要求输入，打开保险箱连接时才按需解锁
 * - 明文只存在于主进程内存，不暴露明文读取接口给渲染进程
 */
class Vault {
  constructor(options) {
    this.file = options.file;
    this.safeStorage = options.safeStorage || null;
    this.platform = options.platform || process.platform;
    this.getMaterial = options.getMaterial || deviceKey.collectDeviceMaterial;
    this.scrypt = options.scrypt || core.SCRYPT;
    this.autoLockMs = options.autoLockMs > 0 ? options.autoLockMs : DEFAULT_MASTER_AUTO_LOCK_MS;
    this.autoLockAt = 0;
    this.onAutoLock = typeof options.onAutoLock === 'function' ? options.onAutoLock : null;
    this._now = typeof options.now === 'function' ? options.now : function () { return Date.now(); };
    this._setTimeout = typeof options.setTimeout === 'function' ? options.setTimeout : function (fn, ms) { return setTimeout(fn, ms); };
    this._clearTimeout = typeof options.clearTimeout === 'function' ? options.clearTimeout : function (handle) { clearTimeout(handle); };
    this._autoLockTimer = null;

    this.normalDek = null;
    this.normalWraps = null;
    this.normalPayload = null;
    this.normalUnlockMode = null;

    this.vaultDek = null;
    this.vaultWraps = null;
    this.vaultPayload = null;
    this.vaultUnlockMode = null;

    this._currentDoc = null;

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
      var encrypted = this.safeStorage.encryptString(dek.toString('base64'));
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
      var box = core.wrapDekWithKey(dek, kek);
      return { salt: salt.toString('base64'), iv: box.iv, tag: box.tag, data: box.data };
    } finally {
      core.zero(kek);
    }
  }

  async _buildAutoWraps(dek) {
    var auto = {};
    var safe = await this._makeSafeWrap(dek);
    if (safe) auto.safeStorage = safe;
    auto.device = await this._makeDeviceWrap(dek);
    return auto;
  }

  _modeForAutoWraps(auto) {
    return auto && auto.safeStorage ? 'safe_storage' : 'device';
  }

  _newPayload() {
    return { connections: [], secrets: {}, settings: {}, dataEntries: [] };
  }

  _newVaultPayload() {
    return { secrets: {}, dataValues: {} };
  }

  _purgeOrphanDataValues() {
    if (!this.vaultPayload || !this.normalPayload) return false;
    if (!this.vaultPayload.dataValues || typeof this.vaultPayload.dataValues !== 'object') {
      this.vaultPayload.dataValues = {};
      return false;
    }
    var valid = new Set();
    var metas = Array.isArray(this.normalPayload.dataEntries) ? this.normalPayload.dataEntries : [];
    metas.forEach(function (m) { if (m && m.id && m.hasValue) valid.add(m.id); });
    var values = this.vaultPayload.dataValues;
    var changed = false;
    Object.keys(values).forEach(function (id) {
      if (!valid.has(id)) { delete values[id]; changed = true; }
    });
    return changed;
  }

  _purgeOrphanDataValuesAndWrite() {
    if (!this.vaultPayload || !this.normalPayload) return;
    try {
      if (this._purgeOrphanDataValues()) this._writeFile();
    } catch (e) {
      MyLog.warn('purge orphan data values failed', e && e.message);
    }
  }

  _writeFile() {
    if (!this.normalDek || !this.normalPayload) throw new AppError('VAULT_LOCKED', '保险箱尚未解锁');
    var vaultDoc;
    if (this.vaultDek && this.vaultPayload) {
      this._purgeOrphanDataValues();
      var vaultWraps = this.vaultWraps && this.vaultWraps.master
        ? { master: this.vaultWraps.master }
        : { auto: this.vaultWraps && this.vaultWraps.auto ? this.vaultWraps.auto : null };
      if (!vaultWraps.master && !vaultWraps.auto) throw new AppError('VAULT_CORRUPT', '保险箱缺少解锁信息');
      vaultDoc = {
        wraps: vaultWraps,
        payload: core.encryptPayload(this.vaultDek, this.vaultPayload)
      };
    } else if (this._currentDoc && this._currentDoc.format === VAULT_FORMAT && this._currentDoc.vault) {
      // 保险箱锁定时只改普通区，原样保留已加密的保险箱数据
      vaultDoc = this._currentDoc.vault;
    } else {
      throw new AppError('VAULT_LOCKED', '保险箱尚未解锁');
    }
    var doc = {
      format: VAULT_FORMAT,
      updatedAt: new Date().toISOString(),
      normal: {
        wraps: { auto: this.normalWraps },
        payload: core.encryptPayload(this.normalDek, this.normalPayload)
      },
      vault: vaultDoc
    };
    var dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    var tmp = this.file + '.tmp-' + process.pid + '-' + Date.now();
    var fd = fs.openSync(tmp, 'w', 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(doc, null, 2), 'utf8');
        try { fs.fsyncSync(fd); } catch (e) {}
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.file);
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) {}
      throw e;
    }
    try { fs.chmodSync(this.file, 0o600); } catch (e) {}
    this._currentDoc = doc;
  }

  _readFile() {
    var raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      throw new AppError('VAULT_READ_FAILED', '读取保险箱失败: ' + e.message);
    }
    var doc;
    try {
      doc = JSON.parse(raw);
    } catch (e) {
      throw new AppError('VAULT_CORRUPT', '保险箱文件已损坏，无法解析');
    }
    if (!doc || typeof doc !== 'object' || doc.format !== VAULT_FORMAT) throw new AppError('VAULT_CORRUPT', '保险箱文件格式不受支持');
    if (!doc.normal || !doc.normal.wraps || !doc.normal.payload || !doc.vault || !doc.vault.wraps || !doc.vault.payload) {
      throw new AppError('VAULT_CORRUPT', '保险箱文件格式不受支持');
    }
    return doc;
  }

  _unwrapNormalPayload(dek, box) {
    var payload;
    try {
      payload = core.decryptPayload(dek, box);
    } catch (e) {
      throw new AppError('VAULT_DECRYPT_FAILED', '保险箱解密失败，文件可能已损坏');
    }
    if (!payload || typeof payload !== 'object') throw new AppError('VAULT_CORRUPT', '保险箱内容格式错误');
    payload.connections = Array.isArray(payload.connections) ? payload.connections : [];
    payload.secrets = payload.secrets && typeof payload.secrets === 'object' ? payload.secrets : {};
    payload.settings = payload.settings && typeof payload.settings === 'object' ? payload.settings : {};
    payload.dataEntries = normalizeDataEntries(payload.dataEntries);
    return payload;
  }

  _unwrapVaultPayload(dek, box) {
    var payload;
    try {
      payload = core.decryptPayload(dek, box);
    } catch (e) {
      throw new AppError('VAULT_DECRYPT_FAILED', '保险箱解密失败，文件可能已损坏');
    }
    if (!payload || typeof payload !== 'object') throw new AppError('VAULT_CORRUPT', '保险箱内容格式错误');
    payload.secrets = payload.secrets && typeof payload.secrets === 'object' ? payload.secrets : {};
    payload.dataValues = normalizeDataValues(payload.dataValues);
    if ('dataEntries' in payload) delete payload.dataEntries;
    return payload;
  }

  async _tryUnlockAuto(wraps, payloadBox, kind) {
    var auto = wraps && wraps.auto;
    if (!auto) return null;
    if (auto.safeStorage && this._safeAvailable()) {
      try {
        var b64 = this.safeStorage.decryptString(Buffer.from(auto.safeStorage.data, 'base64'));
        var dek = Buffer.from(b64, 'base64');
        if (dek.length === core.KEY_LEN) {
          var payload = kind === 'vault'
            ? this._unwrapVaultPayload(dek, payloadBox)
            : this._unwrapNormalPayload(dek, payloadBox);
          return { dek: dek, payload: payload, mode: 'safe_storage' };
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
          var payload2 = kind === 'vault'
            ? this._unwrapVaultPayload(dek2, payloadBox)
            : this._unwrapNormalPayload(dek2, payloadBox);
          return { dek: dek2, payload: payload2, mode: 'device' };
        } finally {
          core.zero(kek);
        }
      } catch (e) {
        MyLog.warn('device auto unlock failed:', e.message);
      }
    }
    this.lastAutoError = '自动解锁失败：系统安全存储或设备环境已变化';
    return null;
  }

  async _createNewFile() {
    this.normalDek = core.newDataKey();
    this.normalPayload = this._newPayload();
    this.normalWraps = await this._buildAutoWraps(this.normalDek);
    this.normalUnlockMode = this._modeForAutoWraps(this.normalWraps);
    this.vaultDek = core.newDataKey();
    this.vaultPayload = this._newVaultPayload();
    this.vaultWraps = { auto: await this._buildAutoWraps(this.vaultDek) };
    this.vaultUnlockMode = this._modeForAutoWraps(this.vaultWraps.auto);
    this._writeFile();
  }

  async init() {
    this.lastAutoError = '';
    if (!fs.existsSync(this.file)) {
      await this._createNewFile();
      MyLog.info('vault created, auto unlock mode:', this.normalUnlockMode);
      return this.status();
    }
    var doc = this._readFile();
    this._currentDoc = doc;
    this.normalWraps = doc.normal.wraps.auto || {};
    this.vaultWraps = doc.vault.wraps;
    this.normalDek = null;
    this.normalPayload = null;
    this.normalUnlockMode = null;
    this.vaultDek = null;
    this.vaultPayload = null;
    this.vaultUnlockMode = null;

    var normal = await this._tryUnlockAuto(doc.normal.wraps, doc.normal.payload, 'normal');
    if (!normal) return this.status();
    this.normalDek = normal.dek;
    this.normalPayload = normal.payload;
    this.normalUnlockMode = normal.mode;

    if (!(this.vaultWraps && this.vaultWraps.master)) {
      // 保险箱使用主密码保护时启动保持锁定，打开保险箱连接时再按需解锁
      var vault = await this._tryUnlockAuto(doc.vault.wraps, doc.vault.payload, 'vault');
      if (vault) {
        this.vaultDek = vault.dek;
        this.vaultPayload = vault.payload;
        this.vaultUnlockMode = vault.mode;
        this._purgeOrphanDataValuesAndWrite();
      }
    }
    return this.status();
  }

  _clearAutoLock() {
    if (this._autoLockTimer !== null) {
      try { this._clearTimeout(this._autoLockTimer); } catch (e) {}
      this._autoLockTimer = null;
    }
    this.autoLockAt = 0;
  }

  _armAutoLock() {
    if (!this.autoLockAt || !this.vaultPayload) return;
    var delay = this.autoLockAt - this._now();
    if (delay <= 0) {
      this._fireAutoLock();
      return;
    }
    var self = this;
    this._autoLockTimer = this._setTimeout(function () {
      self._autoLockTimer = null;
      if (!self.autoLockAt || !self.vaultPayload) return;
      if (self._now() >= self.autoLockAt) self._fireAutoLock();
      else self._armAutoLock();
    }, Math.min(delay, 0x7fffffff));
    if (this._autoLockTimer && typeof this._autoLockTimer.unref === 'function') {
      try { this._autoLockTimer.unref(); } catch (e) {}
    }
  }

  _scheduleMasterAutoLock() {
    this._clearAutoLock();
    if (!this.vaultPayload || !this.vaultWraps || !this.vaultWraps.master) return;
    if (this.vaultUnlockMode !== 'master') return;
    this.autoLockAt = this._now() + this.autoLockMs;
    this._armAutoLock();
  }

  _fireAutoLock() {
    this._autoLockTimer = null;
    if (!this.autoLockAt) return;
    this.autoLockAt = 0;
    var status = this.lockVault();
    MyLog.info('vault area auto locked after master password timeout');
    if (this.onAutoLock) {
      try { this.onAutoLock(status); } catch (e) { MyLog.warn('vault auto lock callback failed', e && e.message); }
    }
  }

  _lockVaultState() {
    this._clearAutoLock();
    if (this.vaultDek) core.zero(this.vaultDek);
    this.vaultDek = null;
    this.vaultPayload = null;
    this.vaultUnlockMode = null;
  }

  _lockNormalState() {
    if (this.normalDek) core.zero(this.normalDek);
    this.normalDek = null;
    this.normalPayload = null;
    this.normalUnlockMode = null;
  }

  /** 仅锁定保险箱区域：普通连接仍可使用 */
  lockVault() {
    this._lockVaultState();
    return this.status();
  }

  /** 完整锁定（模拟重启） */
  lock() {
    this._lockVaultState();
    this._lockNormalState();
    return this.status();
  }

  isVaultLocked() {
    return !this.vaultPayload;
  }

  status() {
    var hasMaster = !!(this.vaultWraps && this.vaultWraps.master);
    var normalAuto = this.normalWraps || (this._currentDoc && this._currentDoc.normal && this._currentDoc.normal.wraps ? this._currentDoc.normal.wraps.auto : null);
    var autoSource = (this.vaultWraps && this.vaultWraps.auto) || normalAuto || null;
    var hasAuto = !!(autoSource && (autoSource.safeStorage || autoSource.device));
    var vaultCount = 0;
    if (this.normalPayload) {
      this.normalPayload.connections.forEach(function (c) { if (c && c.inVault) vaultCount++; });
    }
    return {
      exists: fs.existsSync(this.file),
      locked: !this.normalPayload,
      vaultLocked: !this.vaultPayload,
      unlocked: !!this.normalPayload,
      vaultUnlocked: !!this.vaultPayload,
      hasMaster: hasMaster,
      canAutoUnlock: !this.normalPayload && !hasMaster && hasAuto,
      autoModes: autoSource ? Object.keys(autoSource) : [],
      unlockMode: this.vaultUnlockMode || this.normalUnlockMode,
      normalUnlockMode: this.normalUnlockMode,
      vaultUnlockMode: this.vaultUnlockMode,
      safeBackend: this.safeBackend,
      lastAutoError: this.lastAutoError || '',
      autoLockMs: this.autoLockMs,
      autoLockAt: this.autoLockAt ? new Date(this.autoLockAt).toISOString() : '',
      autoLockRemainingMs: this.autoLockAt ? Math.max(0, this.autoLockAt - this._now()) : 0,
      vaultCount: vaultCount
    };
  }

  _decryptVaultWithMasterDoc(doc, password, wrongMessage) {
    if (!doc || doc.format !== VAULT_FORMAT || !doc.vault || !doc.vault.wraps || !doc.vault.wraps.master) {
      throw new AppError('NO_MASTER', '未设置主密码');
    }
    if (typeof password !== 'string' || !password) throw new AppError('INVALID_MASTER', '请输入主密码');
    var promise = core.unwrapDekWithSecret(doc.vault.wraps.master, password).then(function (dek) {
      var payload;
      try {
        payload = this._unwrapVaultPayload(dek, doc.vault.payload);
      } catch (e) {
        core.zero(dek);
        throw e;
      }
      return { dek: dek, payload: payload };
    }.bind(this), function () {
      throw new AppError('INVALID_MASTER', wrongMessage || '主密码不正确');
    });
    return promise;
  }

  async unlockAuto() {
    this.lastAutoError = '';
    var doc = this._readFile();
    this._currentDoc = doc;
    this.normalWraps = doc.normal.wraps.auto || this.normalWraps;
    this.vaultWraps = doc.vault.wraps;
    if (!this.normalPayload) {
      var normal = await this._tryUnlockAuto(doc.normal.wraps, doc.normal.payload, 'normal');
      if (normal) {
        this.normalDek = normal.dek;
        this.normalPayload = normal.payload;
        this.normalUnlockMode = normal.mode;
      }
    }
    if (!this.vaultPayload && !(this.vaultWraps && this.vaultWraps.master)) {
      var vault = await this._tryUnlockAuto(doc.vault.wraps, doc.vault.payload, 'vault');
      if (vault) {
        this.vaultDek = vault.dek;
        this.vaultPayload = vault.payload;
        this.vaultUnlockMode = vault.mode;
        this._purgeOrphanDataValuesAndWrite();
      }
    }
    if (!this.normalPayload) {
      if (!this.lastAutoError) this.lastAutoError = '自动解锁失败：系统安全存储或设备环境已变化';
      return false;
    }
    if (this.vaultWraps && this.vaultWraps.master && !this.vaultPayload) {
      this.lastAutoError = '已设置主密码，需要输入主密码解锁保险箱';
      return false;
    }
    return true;
  }

  async unlockWithMaster(password) {
    if (typeof password !== 'string' || !password) {
      throw new AppError('INVALID_MASTER', '请输入主密码');
    }
    if (!this.normalPayload) {
      throw new AppError('VAULT_LOCKED', '普通连接区自动解锁失败，主密码无法解锁普通连接区');
    }
    var doc = this._readFile();
    if (!doc.vault.wraps.master) throw new AppError('NO_MASTER', '未设置主密码');
    var dec = await this._decryptVaultWithMasterDoc(doc, password);
    if (this.vaultDek) core.zero(this.vaultDek);
    this._currentDoc = doc;
    this.vaultWraps = doc.vault.wraps;
    this.vaultDek = dec.dek;
    this.vaultPayload = dec.payload;
    this.vaultUnlockMode = 'master';
    this.lastAutoError = '';
    this._purgeOrphanDataValuesAndWrite();
    this._scheduleMasterAutoLock();
    return this.status();
  }

  _requireUnlocked() {
    if (!this.normalPayload) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请先解锁');
  }

  _requireVaultUnlocked() {
    if (!this.vaultPayload) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请输入主密码解锁');
  }

  // ---------------- 数据保险箱 ----------------
  // 名称与备注保存在普通区（自动解锁，无需主密码）；值保存在保险箱区（需主密码解锁）

  listDataEntries() {
    this._requireUnlocked();
    var list = Array.isArray(this.normalPayload.dataEntries) ? this.normalPayload.dataEntries : [];
    return list.map(cloneDataEntry);
  }

  getDataEntryValue(id) {
    this._requireUnlocked();
    this._requireVaultUnlocked();
    id = String(id === undefined || id === null ? '' : id).trim();
    if (!id) throw new AppError('INVALID_ARGUMENT', '缺少条目 ID');
    var list = Array.isArray(this.normalPayload.dataEntries) ? this.normalPayload.dataEntries : [];
    var meta = list.find(function (e) { return e.id === id; });
    if (!meta) throw new AppError('NOT_FOUND', '条目不存在或已被删除');
    if (!meta.hasValue) return '';
    var values = this.vaultPayload.dataValues && typeof this.vaultPayload.dataValues === 'object'
      ? this.vaultPayload.dataValues
      : {};
    return typeof values[id] === 'string' ? values[id] : '';
  }

  upsertDataEntry(input) {
    this._requireUnlocked();
    input = input || {};
    if (!Array.isArray(this.normalPayload.dataEntries)) this.normalPayload.dataEntries = [];
    var list = this.normalPayload.dataEntries;
    var id = input.id === undefined || input.id === null ? '' : String(input.id).trim();
    if (id.length > 128) throw new AppError('INVALID_ARGUMENT', '条目 ID 过长');
    var idx = -1;
    if (id) {
      idx = list.findIndex(function (e) { return e.id === id; });
      if (idx < 0) throw new AppError('NOT_FOUND', '条目不存在或已被删除');
    }
    var name = dataEntryText(input.name, '名称').trim();
    if (!name) throw new AppError('INVALID_ARGUMENT', '名称不能为空');
    if (name.length > DATA_NAME_MAX) throw new AppError('INVALID_ARGUMENT', '名称不能超过 ' + DATA_NAME_MAX + ' 个字符');
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new AppError('INVALID_ARGUMENT', '名称不能包含控制字符');
    var remark = dataEntryText(input.remark, '备注');
    if (remark.length > DATA_REMARK_MAX) throw new AppError('INVALID_ARGUMENT', '备注不能超过 ' + DATA_REMARK_MAX + ' 个字符');
    var prev = idx >= 0 ? list[idx] : null;
    var setValue = input.value !== undefined;
    var newValue = '';
    if (setValue) {
      newValue = dataEntryText(input.value, '值');
      if (newValue.length > DATA_VALUE_MAX) throw new AppError('INVALID_ARGUMENT', '值不能超过 1 MB');
      // 写入或清除已有值时需要解锁保险箱区；新建空值条目无需解锁
      if (newValue.length > 0 || !!(prev && prev.hasValue)) this._requireVaultUnlocked();
    }
    if (idx < 0 && list.length >= DATA_ENTRY_LIMIT) {
      throw new AppError('INVALID_ARGUMENT', '数据保险箱条目数量已达上限');
    }
    var now = new Date().toISOString();
    var entryId = prev ? prev.id : crypto.randomUUID();
    var hasValue = setValue ? newValue.length > 0 : !!(prev && prev.hasValue);
    var entry = {
      id: entryId,
      name: name,
      remark: remark,
      hasValue: hasValue,
      createdAt: prev && prev.createdAt ? prev.createdAt : now,
      updatedAt: now
    };
    if (idx >= 0) list[idx] = entry;
    else list.push(entry);
    if (setValue && this.vaultPayload) {
      if (!this.vaultPayload.dataValues || typeof this.vaultPayload.dataValues !== 'object') {
        this.vaultPayload.dataValues = {};
      }
      if (newValue.length > 0) this.vaultPayload.dataValues[entryId] = newValue;
      else delete this.vaultPayload.dataValues[entryId];
    }
    this._writeFile();
    return cloneDataEntry(entry);
  }

  deleteDataEntry(id) {
    this._requireUnlocked();
    // 删除需要同时移除值，未解锁保险箱区时不允许删除，避免留下孤立密文
    this._requireVaultUnlocked();
    id = String(id === undefined || id === null ? '' : id).trim();
    if (!id) throw new AppError('INVALID_ARGUMENT', '缺少条目 ID');
    var list = Array.isArray(this.normalPayload.dataEntries) ? this.normalPayload.dataEntries : [];
    var idx = list.findIndex(function (e) { return e.id === id; });
    if (idx < 0) throw new AppError('NOT_FOUND', '条目不存在或已被删除');
    list.splice(idx, 1);
    if (this.vaultPayload && this.vaultPayload.dataValues) delete this.vaultPayload.dataValues[id];
    this._writeFile();
    return { deleted: true, id: id };
  }

  _snapshotVaultState() {
    return {
      dek: this.vaultDek,
      wraps: this.vaultWraps,
      payload: this.vaultPayload,
      mode: this.vaultUnlockMode
    };
  }

  _ensureVaultStateCurrent(snapshot, message) {
    if (!this.vaultPayload || !this.vaultDek ||
        this.vaultPayload !== snapshot.payload ||
        this.vaultDek !== snapshot.dek ||
        this.vaultWraps !== snapshot.wraps ||
        this.vaultUnlockMode !== snapshot.mode) {
      throw new AppError('VAULT_LOCKED', message || '保险箱已锁定，请重新解锁后再操作');
    }
  }

  _restoreVaultState(snapshot) {
    this.vaultDek = snapshot.dek;
    this.vaultWraps = snapshot.wraps;
    this.vaultPayload = snapshot.payload;
    this.vaultUnlockMode = snapshot.mode;
  }

  _scheduleMasterAutoLockAfterFailedChange(ready) {
    if (ready.wasLocked && this.vaultPayload && this.vaultWraps && this.vaultWraps.master && this.vaultUnlockMode === 'master') {
      this._scheduleMasterAutoLock();
    }
  }

  async _ensureVaultReadyForMasterChange(currentPassword) {
    if (this.vaultPayload) return { wasLocked: false };
    if (this.vaultWraps && this.vaultWraps.master) {
      var doc = this._readFile();
      var dec = await this._decryptVaultWithMasterDoc(doc, currentPassword, '当前主密码不正确');
      if (this.vaultDek) core.zero(this.vaultDek);
      this._currentDoc = doc;
      this.vaultWraps = doc.vault.wraps;
      this.vaultDek = dec.dek;
      this.vaultPayload = dec.payload;
      this.vaultUnlockMode = 'master';
      return { wasLocked: true, alreadyVerified: true };
    }
    await this.unlockAuto();
    if (!this.vaultPayload) throw new AppError('VAULT_LOCKED', '保险箱尚未解锁');
    return { wasLocked: true, alreadyVerified: false };
  }

  async setMasterPassword(currentPassword, newPassword) {
    this._requireUnlocked();
    if (typeof newPassword !== 'string' || newPassword.length < MIN_MASTER_LEN) {
      throw new AppError('WEAK_MASTER', '主密码至少需要 ' + MIN_MASTER_LEN + ' 个字符');
    }
    if (newPassword.length > 256) throw new AppError('WEAK_MASTER', '主密码过长');
    var ready = await this._ensureVaultReadyForMasterChange(currentPassword);
    var snapshot = this._snapshotVaultState();
    try {
      if (!snapshot.payload || !snapshot.dek) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请先解锁');
      var wasMaster = !!(snapshot.wraps && snapshot.wraps.master);
      if (wasMaster && !ready.alreadyVerified) {
        await this._verifyMaster(currentPassword);
        this._ensureVaultStateCurrent(snapshot, '保险箱已锁定，请重新解锁后再修改主密码');
      }
      // 更换解锁方式时轮换保险箱 DEK，使旧文件副本中的旧 DEK 无法解密后续写入的保险箱载荷
      var newDek = core.newDataKey();
      var wrap;
      try {
        wrap = await core.wrapDekWithSecret(newDek, newPassword, this.scrypt);
        this._ensureVaultStateCurrent(snapshot, '保险箱已锁定，请重新解锁后再修改主密码');
      } catch (e) {
        core.zero(newDek);
        throw e;
      }
      this.vaultDek = newDek;
      this.vaultWraps = { master: wrap };
      this.vaultUnlockMode = 'master';
      try {
        this._writeFile();
      } catch (e) {
        core.zero(newDek);
        this._restoreVaultState(snapshot);
        throw e;
      }
      core.zero(snapshot.dek);
      // 从自动解锁切换到主密码模式或刚解锁时开始 12 小时倒计时；已解锁的主密码模式沿用原解锁时间
      if (!wasMaster || ready.wasLocked) this._scheduleMasterAutoLock();
      return this.status();
    } catch (e) {
      this._scheduleMasterAutoLockAfterFailedChange(ready);
      throw e;
    }
  }

  async removeMasterPassword(currentPassword) {
    this._requireUnlocked();
    if (!this.vaultWraps || !this.vaultWraps.master) throw new AppError('NO_MASTER', '当前未设置主密码');
    var ready = await this._ensureVaultReadyForMasterChange(currentPassword);
    var snapshot = this._snapshotVaultState();
    try {
      if (!snapshot.payload || !snapshot.dek) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请先解锁');
      if (!snapshot.wraps || !snapshot.wraps.master) throw new AppError('NO_MASTER', '当前未设置主密码');
      if (!ready.alreadyVerified) {
        await this._verifyMaster(currentPassword);
        this._ensureVaultStateCurrent(snapshot, '保险箱已锁定，请重新解锁后再移除主密码');
      }
      var newDek = core.newDataKey();
      var auto;
      try {
        auto = await this._buildAutoWraps(newDek);
        this._ensureVaultStateCurrent(snapshot, '保险箱已锁定，请重新解锁后再移除主密码');
      } catch (e) {
        core.zero(newDek);
        throw e;
      }
      this.vaultDek = newDek;
      this.vaultWraps = { auto: auto };
      this.vaultUnlockMode = this._modeForAutoWraps(auto);
      try {
        this._writeFile();
      } catch (e) {
        core.zero(newDek);
        this._restoreVaultState(snapshot);
        throw e;
      }
      core.zero(snapshot.dek);
      this._clearAutoLock();
      return this.status();
    } catch (e) {
      this._scheduleMasterAutoLockAfterFailedChange(ready);
      throw e;
    }
  }

  async _verifyMaster(password) {
    if (typeof password !== 'string' || !password) throw new AppError('INVALID_MASTER', '请输入当前主密码');
    try {
      var dek = await core.unwrapDekWithSecret(this.vaultWraps.master, password);
      core.zero(dek);
    } catch (e) {
      throw new AppError('INVALID_MASTER', '当前主密码不正确');
    }
  }

  // ---------------- 连接配置与凭据 ----------------

  listConnections() {
    this._requireUnlocked();
    var self = this;
    return this.normalPayload.connections.map(function (c) { return self._sanitizeConnection(c); });
  }

  _findConnection(id) {
    if (!this.normalPayload) return null;
    return this.normalPayload.connections.find(function (c) { return c.id === id; }) || null;
  }

  _requiresVault(connection, visited) {
    if (!connection) return false;
    visited = visited || new Set();
    if (visited.has(connection.id)) return false;
    visited.add(connection.id);
    if (connection.inVault) return true;
    if (connection.jumpConnectionId && this.normalPayload) {
      var jump = this.normalPayload.connections.find(function (c) { return c.id === connection.jumpConnectionId; });
      if (jump && this._requiresVault(jump, visited)) return true;
    }
    if ((connection.authType || 'password') === 'password' && connection.passwordFrom && this.normalPayload) {
      var source = this.normalPayload.connections.find(function (c) { return c.id === connection.passwordFrom; });
      return source ? this._requiresVault(source, visited) : false;
    }
    return false;
  }

  _secretMapFor(connection, create) {
    if (connection && connection.inVault) {
      this._requireVaultUnlocked();
      if (create && !this.vaultPayload.secrets) this.vaultPayload.secrets = {};
      return this.vaultPayload.secrets;
    }
    if (create && !this.normalPayload.secrets) this.normalPayload.secrets = {};
    return this.normalPayload.secrets;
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
    if ((connection.authType || 'password') !== 'password') return '';
    if (connection.passwordFrom) {
      var source = this.normalPayload.connections.find(function (c) { return c.id === connection.passwordFrom; });
      return source ? this._passwordFor(source, visited) : '';
    }
    if (connection.rememberPassword === false) return '';
    var map = this._secretMapFor(connection, false);
    var secret = map[connection.id];
    return secret && typeof secret.password === 'string' ? secret.password : '';
  }

  _sanitizeConnection(c) {
    var secret = {};
    try {
      var map = this._secretMapFor(c, false);
      secret = map[c.id] || {};
    } catch (e) {
      if (!(e instanceof AppError && e.code === 'VAULT_LOCKED')) throw e;
    }
    var hasPassword = false;
    if ((c.authType || 'password') === 'password') {
      if (c.passwordFrom) {
        try { hasPassword = !!this._passwordFor(c); } catch (e) {
          if (!(e instanceof AppError && e.code === 'VAULT_LOCKED')) throw e;
          hasPassword = false;
        }
      } else {
        hasPassword = typeof secret.password === 'string' && secret.password.length > 0;
      }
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
      inVault: !!c.inVault,
      jumpConnectionId: c.jumpConnectionId || '',
      x11Forward: !!c.x11Forward,
      x11Display: c.x11Display || '',
      requiresVault: this._requiresVault(c),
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
    var jumpConnectionId = protocol === 'ssh' ? str(input.jumpConnectionId, prev.jumpConnectionId || '') : '';
    if (jumpConnectionId === id) throw new AppError('INVALID_PROFILE', '跳板机不能是连接自身');
    var x11Forward = protocol === 'ssh' ? (input.x11Forward === undefined ? !!prev.x11Forward : !!input.x11Forward) : false;
    var x11Display = protocol === 'ssh' ? str(input.x11Display, prev.x11Display || '') : '';
    if (x11Display && /[\s\u0000-\u001f\u007f]/.test(x11Display)) throw new AppError('INVALID_PROFILE', '本地 X 显示地址不能包含空白或控制字符');
    if (x11Display.length > 255) throw new AppError('INVALID_PROFILE', '本地 X 显示地址过长');
    var inVault = input.inVault === undefined ? !!prev.inVault : !!input.inVault;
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
      jumpConnectionId: jumpConnectionId,
      x11Forward: x11Forward,
      x11Display: x11Display,
      inVault: inVault,
      createdAt: prev.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  _validatePasswordSource(id, passwordFrom, protocol) {
    if (!passwordFrom) return;
    if (passwordFrom === id) throw new AppError('INVALID_PROFILE', '密码来源不能是连接自身');
    var byId = {};
    this.normalPayload.connections.forEach(function (c) { byId[c.id] = c; });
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

  _shareRefOf(connection) {
    return connectionBatch.shareRefFor(connection);
  }

  _validateShareRefs(connections) {
    var byId = {};
    var refCounts = {};
    connections.forEach(function (c) {
      byId[c.id] = c;
      var ref = this._shareRefOf(c);
      if (ref) refCounts[ref] = (refCounts[ref] || 0) + 1;
    }, this);
    connections.forEach(function (c) {
      if (!c.passwordFrom) return;
      var source = byId[c.passwordFrom];
      if (!source) throw new AppError('INVALID_PROFILE', '密码来源连接不存在');
      var ref = this._shareRefOf(source);
      if (!ref) throw new AppError('INVALID_PROFILE', '共用密码的来源连接必须使用“用户名@主机”格式，且用户名和主机不能为空或包含 @');
      if (refCounts[ref] > 1) throw new AppError('INVALID_PROFILE', '共用密码的来源“' + ref + '”不唯一，请调整用户名或主机');
    }, this);
  }

  /** 校验所有连接的跳板机引用：来源必须为 SSH 连接、不能指向自身且不得形成循环 */
  _validateJumpRefs(connections) {
    var byId = {};
    (connections || []).forEach(function (c) { byId[c.id] = c; });
    (connections || []).forEach(function (c) {
      var seen = {};
      var cur = c;
      while (cur && cur.jumpConnectionId) {
        if (seen[cur.id]) throw new AppError('INVALID_PROFILE', '跳板机配置存在循环引用');
        seen[cur.id] = true;
        var jumpId = cur.jumpConnectionId;
        if (jumpId === cur.id) throw new AppError('INVALID_PROFILE', '跳板机不能是连接自身');
        var src = byId[jumpId];
        if (!src) throw new AppError('INVALID_PROFILE', '跳板机连接不存在');
        if ((src.protocol || 'ssh') !== 'ssh') throw new AppError('INVALID_PROFILE', '跳板机必须是 SSH 连接');
        cur = src;
      }
    });
  }

  /**
   * 新建连接时从指定来源连接复制已保存凭据（用于“复制连接”弹框保存）。
   * 仅当用户未填写对应字段（undefined）时继承；null 或新值表示清除 / 覆盖。
   */
  _copySecretForNew(profile, secretInput) {
    var out = {};
    if (!profile || !secretInput || typeof secretInput.copySecretFromId !== 'string' || !secretInput.copySecretFromId) return out;
    var needPassword = profile.authType === 'password' && !profile.passwordFrom && profile.rememberPassword && secretInput.password === undefined;
    var needPassphrase = profile.authType === 'key' && profile.rememberPassphrase && secretInput.passphrase === undefined;
    if (!needPassword && !needPassphrase) return out;
    var src = this._findConnection(secretInput.copySecretFromId);
    if (!src) throw new AppError('NOT_FOUND', '原连接不存在，无法复制已保存的凭据');
    var map;
    if (src.inVault) {
      this._requireVaultUnlocked();
      map = (this.vaultPayload && this.vaultPayload.secrets) || {};
    } else {
      map = this.normalPayload.secrets || {};
    }
    var stored = map[src.id] || {};
    if (needPassword && typeof stored.password === 'string' && stored.password.length > 0) out.password = stored.password;
    if (needPassphrase && typeof stored.passphrase === 'string' && stored.passphrase.length > 0) out.passphrase = stored.passphrase;
    return out;
  }

  /**
   * @param {object} input 连接字段
   * @param {object} secretUpdate { password?: undefined保持 | null清除 | string设置, passphrase同理 }
   */
  upsertConnection(input, secretUpdate) {
    this._requireUnlocked();
    input = input || {};
    var secretInput = secretUpdate || {};
    if (!this.normalPayload.secrets) this.normalPayload.secrets = {};
    var idx = -1;
    if (input.id) {
      idx = this.normalPayload.connections.findIndex(function (c) { return c.id === input.id; });
      if (idx < 0) throw new AppError('NOT_FOUND', '连接不存在或已被删除');
    }
    var prev = idx >= 0 ? this.normalPayload.connections[idx] : null;
    if (prev && prev.inVault) this._requireVaultUnlocked();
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
    if (profile.inVault) this._requireVaultUnlocked();
    this._validatePasswordSource(profile.id, profile.passwordFrom, profile.protocol);
    var secret = {};
    if (prev) {
      var prevMap = prev.inVault
        ? (this.vaultPayload && this.vaultPayload.secrets) || {}
        : (this.normalPayload.secrets || {});
      secret = Object.assign({}, prevMap[prev.id] || {});
    } else {
      secret = this._copySecretForNew(profile, secretInput);
    }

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

    var nextConnections;
    if (idx >= 0) {
      nextConnections = this.normalPayload.connections.slice();
      nextConnections[idx] = profile;
    } else {
      nextConnections = this.normalPayload.connections.concat([profile]);
    }
    this._validateShareRefs(nextConnections);
    this._validateJumpRefs(nextConnections);
    if (idx >= 0) this.normalPayload.connections[idx] = profile;
    else this.normalPayload.connections.push(profile);

    var targetMap = profile.inVault
      ? (this.vaultPayload.secrets || (this.vaultPayload.secrets = {}))
      : (this.normalPayload.secrets || (this.normalPayload.secrets = {}));
    var otherMap = null;
    if (profile.inVault) otherMap = this.normalPayload.secrets;
    else if (prev && prev.inVault) otherMap = this.vaultPayload.secrets;
    if (Object.keys(secret).length > 0) targetMap[profile.id] = secret;
    else delete targetMap[profile.id];
    if (otherMap) delete otherMap[profile.id];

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
    var anyVault = profiles.some(function (p) { return !!p.inVault; });
    if (anyVault) this._requireVaultUnlocked();
    this._validateShareRefs(this.normalPayload.connections.concat(profiles));
    this._validateJumpRefs(this.normalPayload.connections.concat(profiles));
    var secrets = profiles.map(function (profile) {
      var secret = self._copySecretForNew(profile, secretInput);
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
      self.normalPayload.connections.push(profile);
      if (Object.keys(secrets[i]).length > 0) {
        if (profile.inVault) {
          if (!self.vaultPayload.secrets) self.vaultPayload.secrets = {};
          self.vaultPayload.secrets[profile.id] = secrets[i];
        } else {
          if (!self.normalPayload.secrets) self.normalPayload.secrets = {};
          self.normalPayload.secrets[profile.id] = secrets[i];
        }
      } else {
        if (self.normalPayload.secrets) delete self.normalPayload.secrets[profile.id];
        if (self.vaultPayload && self.vaultPayload.secrets) delete self.vaultPayload.secrets[profile.id];
      }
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
    this.normalPayload.connections.forEach(function (c) { existing[c.id] = c; });
    var targets = unique.filter(function (id) { return existing[id]; });
    if (!targets.length) throw new AppError('NOT_FOUND', '连接不存在或已被删除');
    if (targets.some(function (id) { return existing[id].inVault; })) this._requireVaultUnlocked();
    var del = {};
    targets.forEach(function (id) { del[id] = true; });
    this.normalPayload.connections = this.normalPayload.connections.filter(function (c) { return !del[c.id]; });
    targets.forEach(function (id) {
      var c = existing[id];
      if (c && c.inVault) {
        if (this.vaultPayload && this.vaultPayload.secrets) delete this.vaultPayload.secrets[id];
      } else if (this.normalPayload.secrets) {
        delete this.normalPayload.secrets[id];
      }
    }, this);
    // 解除指向被删除连接的密码共用与跳板机引用，避免留下失效引用
    this.normalPayload.connections.forEach(function (c) {
      if (c.passwordFrom && del[c.passwordFrom]) c.passwordFrom = '';
      if (c.jumpConnectionId && del[c.jumpConnectionId]) c.jumpConnectionId = '';
    });
    this._writeFile();
    return { deleted: targets.length, ids: targets };
  }

  /**
   * 重命名分组：把原分组下的全部连接改为新分组（不修改密码与共用关系）。
   * 原分组为空字符串表示“未分组”；新分组与已有分组同名时自动合并。
   * 分组内含保险箱连接时需要先解锁保险箱。
   */
  renameGroup(fromGroup, toGroup) {
    this._requireUnlocked();
    if (typeof fromGroup !== 'string' || typeof toGroup !== 'string') {
      throw new AppError('INVALID_ARGUMENT', '分组名称不合法');
    }
    var from = fromGroup.trim();
    var to = toGroup.trim();
    if (!to) throw new AppError('INVALID_ARGUMENT', '分组名称不能为空');
    if (to.length > 100) throw new AppError('INVALID_ARGUMENT', '分组名称不能超过 100 个字符');
    if (/[\u0000-\u001f\u007f]/.test(to)) throw new AppError('INVALID_ARGUMENT', '分组名称包含非法字符');
    if (to === '未分组') throw new AppError('INVALID_ARGUMENT', '“未分组”是保留名称，请换一个分组名');
    if (from === to) return { renamed: 0, group: to, merged: false };
    function groupKey(c) {
      var g = c.group || '';
      return g === '未分组' ? '' : g;
    }
    if (from === '未分组') from = '';
    var connections = this.normalPayload.connections;
    var targets = connections.filter(function (c) { return groupKey(c) === from; });
    if (!targets.length) throw new AppError('NOT_FOUND', '分组不存在或已被删除');
    if (targets.some(function (c) { return !!c.inVault; })) this._requireVaultUnlocked();
    var merged = connections.some(function (c) { return groupKey(c) === to; });
    var now = new Date().toISOString();
    targets.forEach(function (c) {
      c.group = to;
      c.updatedAt = now;
    });
    this._writeFile();
    return { renamed: targets.length, group: to, merged: merged };
  }

  // ---------------- 批量设置连接 ----------------

  exportConnectionsText() {
    this._requireUnlocked();
    this._validateShareRefs(this.normalPayload.connections);
    return connectionBatch.serialize(this.listConnections());
  }

  /**
   * 按文本批量新增 / 更新 / 删除连接，全部校验通过后一次性写入保险箱。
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
    this.normalPayload.connections.forEach(function (c) { existingById[c.id] = c; });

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

    var touchesVault = plan.items.some(function (item) {
      var prev = item.id ? existingById[item.id] : null;
      return !!(prev && prev.inVault) || !!(item.profile && item.profile.inVault);
    }) || plan.deleteIds.some(function (id) {
      return !!(existingById[id] && existingById[id].inVault);
    });
    if (touchesVault) this._requireVaultUnlocked();

    // 在副本上完成全部修改，校验无误后再替换并只写一次文件
    var connections = this.normalPayload.connections.map(function (c) { return Object.assign({}, c); });
    var secretsNormal = {};
    var oldSecretsNormal = this.normalPayload.secrets || {};
    Object.keys(oldSecretsNormal).forEach(function (id) {
      secretsNormal[id] = Object.assign({}, oldSecretsNormal[id]);
    });
    var secretsVault = null;
    if (this.vaultPayload) {
      secretsVault = {};
      var oldSecretsVault = this.vaultPayload.secrets || {};
      Object.keys(oldSecretsVault).forEach(function (id) {
        secretsVault[id] = Object.assign({}, oldSecretsVault[id]);
      });
    }

    var counts = { created: 0, updated: 0, deleted: 0, items: plan.items.length };
    plan.items.forEach(function (item, i) {
      var prev = item.id ? existingById[item.id] : null;
      var input = Object.assign({}, item.profile, {
        id: finalIds[i],
        passwordFrom: refFinalIds[i] || ''
      });
      var profile = this._cleanProfile(input, prev);
      var isVault = !!profile.inVault;
      if (isVault && !secretsVault) throw new AppError('VAULT_LOCKED', '保险箱已锁定，请输入主密码解锁');
      var sourceMap = isVault ? secretsVault : secretsNormal;
      var secret;
      if (prev) {
        // 在保险箱与普通区之间移动时，凭据跟随连接一起迁移
        var prevMap = prev.inVault ? secretsVault : secretsNormal;
        secret = Object.assign({}, (prevMap && prevMap[profile.id]) || {});
      } else {
        secret = Object.assign({}, sourceMap[profile.id] || {});
      }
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
      if (Object.keys(secret).length > 0) sourceMap[profile.id] = secret;
      else delete sourceMap[profile.id];
      if (isVault) delete secretsNormal[profile.id];
      else if (secretsVault) delete secretsVault[profile.id];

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
      plan.deleteIds.forEach(function (id) {
        delete secretsNormal[id];
        if (secretsVault) delete secretsVault[id];
      });
      counts.deleted = plan.deleteIds.length;
    }

    // 清理失效的共用引用与跳板机引用（被删除的来源、类型不符或来源不存在）
    var finalById = {};
    connections.forEach(function (c) { finalById[c.id] = c; });
    connections.forEach(function (c) {
      if (!c.passwordFrom) return;
      var src = finalById[c.passwordFrom];
      if (!src || src.id === c.id || src.authType !== 'password') c.passwordFrom = '';
    });
    connections.forEach(function (c) {
      if (!c.jumpConnectionId) return;
      var jump = finalById[c.jumpConnectionId];
      if (!jump || jump.id === c.id || (jump.protocol || 'ssh') !== 'ssh') c.jumpConnectionId = '';
    });
    try {
      this._validateShareRefs(connections);
      this._validateJumpRefs(connections);
    } catch (e) {
      if (e instanceof AppError) throw new AppError('BATCH_INVALID', e.message, { errors: [e.message] });
      throw e;
    }

    this.normalPayload.connections = connections;
    this.normalPayload.secrets = secretsNormal;
    if (secretsVault && this.vaultPayload) this.vaultPayload.secrets = secretsVault;
    this._writeFile();
    MyLog.info('connections batch applied', counts);
    return counts;
  }

  /** 返回连接是否依赖保险箱数据（放入保险箱、跳板机或共用密码来源依赖保险箱） */
  connectionRequiresVault(id) {
    if (!this.normalPayload) return false;
    var c = this._findConnection(String(id || ''));
    return c ? this._requiresVault(c) : false;
  }

  /** 仅主进程内部使用，用于建立 SSH 连接 */
  getConnectionForConnect(id) {
    this._requireUnlocked();
    var c = this._findConnection(id);
    if (!c) throw new AppError('NOT_FOUND', '连接不存在或已被删除');
    if (this._requiresVault(c)) this._requireVaultUnlocked();
    var profile = Object.assign({}, c);
    var secret = Object.assign({}, this._secretMapFor(c, false)[c.id] || {});
    if ((profile.authType || 'password') === 'password' && profile.passwordFrom) {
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
    var matches = this.normalPayload.connections.filter(function (c) {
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
