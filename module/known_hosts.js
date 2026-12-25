'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

/** 将 ssh2 提供的主机密钥（OpenSSH 文本或 SSH wire blob）标准化 */
function parseHostKey(key) {
  var blob;
  if (Buffer.isBuffer(key)) {
    if (key.length >= 4) {
      var len = key.readUInt32BE(0);
      if (len > 0 && len < 64 && 4 + len <= key.length) {
        var t = key.subarray(4, 4 + len).toString('ascii');
        if (/^(ssh|ecdsa|sk)-/.test(t)) blob = Buffer.from(key);
      }
    }
    if (!blob) {
      var s = key.toString('utf8').trim();
      var m = /^(ssh-[a-z0-9-]+|ecdsa-[a-z0-9-]+|sk-[a-z0-9@.-]+)\s+([A-Za-z0-9+/=]+)/.exec(s);
      if (!m) throw new Error('无法识别的主机密钥格式');
      blob = Buffer.from(m[2], 'base64');
    }
  } else if (typeof key === 'string') {
    var m2 = /^(ssh-[a-z0-9-]+|ecdsa-[a-z0-9-]+|sk-[a-z0-9@.-]+)\s+([A-Za-z0-9+/=]+)/.exec(key.trim());
    if (!m2) throw new Error('无法识别的主机密钥格式');
    blob = Buffer.from(m2[2], 'base64');
  } else {
    throw new Error('缺少主机密钥');
  }
  if (blob.length < 4) throw new Error('主机密钥长度错误');
  var tlen = blob.readUInt32BE(0);
  if (tlen <= 0 || 4 + tlen > blob.length) throw new Error('主机密钥内容错误');
  var keyType = blob.subarray(4, 4 + tlen).toString('ascii');
  if (!/^[a-z0-9@.-]+$/.test(keyType)) throw new Error('主机密钥类型错误');
  return {
    keyType: keyType,
    blob: blob,
    base64: blob.toString('base64'),
    fingerprint: 'SHA256:' + crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')
  };
}

function hostPattern(host, port) {
  var h = String(host || '').toLowerCase();
  var p = parseInt(port, 10) || 22;
  return p === 22 ? h : '[' + h + ']:' + p;
}

function wildcardMatch(pattern, value) {
  var escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp('^' + escaped + '$', 'i').test(value);
  } catch (e) {
    return false;
  }
}

/** 检查一个主机模式（可能是哈希或通配符）是否匹配目标 host:port */
function hostEntryMatches(entry, candidates) {
  if (!entry) return false;
  if (entry.indexOf('|1|') === 0) {
    var parts = entry.split('|');
    if (parts.length !== 4) return false;
    var salt, expected;
    try {
      salt = Buffer.from(parts[2], 'base64');
      expected = Buffer.from(parts[3], 'base64');
    } catch (e) {
      return false;
    }
    for (var i = 0; i < candidates.length; i++) {
      var digest = crypto.createHmac('sha1', salt).update(candidates[i]).digest();
      if (digest.length === expected.length && crypto.timingSafeEqual(digest, expected)) return true;
    }
    return false;
  }
  var patterns = entry.split(',');
  for (var p = 0; p < patterns.length; p++) {
    var pat = patterns[p].trim().toLowerCase();
    if (!pat) continue;
    for (var j = 0; j < candidates.length; j++) {
      if (wildcardMatch(pat, candidates[j])) return true;
    }
  }
  return false;
}

function parseLine(line) {
  var trimmed = String(line || '').trim();
  if (!trimmed || trimmed.charAt(0) === '#') return null;
  var fields = trimmed.split(/\s+/);
  var marker = '';
  if (fields[0] && fields[0].charAt(0) === '@') {
    marker = fields.shift().toLowerCase();
  }
  if (fields.length < 3) return null;
  var hosts = fields[0];
  var keyType = fields[1];
  var b64 = fields[2];
  var isRevoked = marker === '@revoked';
  var isCA = marker === '@cert-authority';
  return { marker: marker, hosts: hosts, keyType: keyType, base64: b64, isRevoked: isRevoked, isCA: isCA, raw: trimmed };
}

class KnownHosts {
  constructor(filePath) {
    this.file = filePath || path.join(os.homedir(), '.ssh', 'known_hosts');
  }

  _candidates(host, port) {
    var h = String(host || '').toLowerCase();
    var p = parseInt(port, 10) || 22;
    return p === 22 ? [h] : ['[' + h + ']:' + p];
  }

  _readLines() {
    try {
      return fs.readFileSync(this.file, 'utf8').split(/\r?\n/);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  }

  /**
   * @returns {{status:'match'|'unknown'|'changed'|'revoked', keyType, fingerprint, expected?:string[], knownType?:string}}
   */
  check(host, port, key) {
    var info = parseHostKey(key);
    var candidates = this._candidates(host, port);
    var lines = this._readLines();
    var hostEntries = [];
    for (var i = 0; i < lines.length; i++) {
      var e = parseLine(lines[i]);
      if (!e || !hostEntryMatches(e.hosts, candidates)) continue;
      hostEntries.push(e);
      if (e.isRevoked) {
        var rb = null;
        try { rb = Buffer.from(e.base64, 'base64'); } catch (err) {}
        if (rb && rb.equals(info.blob)) {
          return {
            status: 'revoked', keyType: info.keyType, fingerprint: info.fingerprint,
            blob: info.base64, expected: hostEntries.map(function (x) { return x.keyType + ' ' + x.base64; })
          };
        }
      }
    }
    var usable = hostEntries.filter(function (x) { return !x.isCA && !x.isRevoked; });
    for (var j = 0; j < usable.length; j++) {
      if (usable[j].base64 === info.base64) {
        return { status: 'match', keyType: info.keyType, fingerprint: info.fingerprint };
      }
    }
    if (usable.length > 0) {
      return {
        status: 'changed',
        keyType: info.keyType,
        fingerprint: info.fingerprint,
        blob: info.base64,
        knownType: usable[0].keyType,
        expected: usable.slice(0, 5).map(function (x) { return x.keyType + ' ' + x.base64; }),
        expectedFingerprints: usable.slice(0, 5).map(function (x) {
          try { return parseHostKey(x.keyType + ' ' + x.base64).fingerprint; } catch (e) { return '未知指纹'; }
        })
      };
    }
    return { status: 'unknown', keyType: info.keyType, fingerprint: info.fingerprint, blob: info.base64 };
  }

  /** 用户确认后写入/替换 known_hosts */
  trust(host, port, keyInfo, replace) {
    if (!host || /[\s\u0000-\u001f]/.test(String(host))) throw new Error('主机名不合法');
    var info;
    if (typeof keyInfo === 'string' || Buffer.isBuffer(keyInfo)) info = parseHostKey(keyInfo);
    else if (keyInfo && keyInfo.keyType && keyInfo.blob) {
      info = parseHostKey(keyInfo.keyType + ' ' + keyInfo.blob);
      if (info.keyType !== keyInfo.keyType) throw new Error('主机密钥类型与内容不一致');
    } else {
      throw new Error('缺少主机密钥信息');
    }
    var candidates = this._candidates(host, port);
    var line = hostPattern(host, port) + ' ' + info.keyType + ' ' + info.base64;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    if (replace) {
      var kept = [];
      var lines = this._readLines();
      for (var i = 0; i < lines.length; i++) {
        var e = parseLine(lines[i]);
        if (e && hostEntryMatches(e.hosts, candidates)) continue;
        kept.push(lines[i]);
      }
      while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
      kept.push(line);
      fs.writeFileSync(this.file, kept.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(this.file, 0o600); } catch (err) {}
    } else {
      var prefix = '';
      try {
        var stat = fs.statSync(this.file);
        if (stat.size > 0) {
          var fd = fs.openSync(this.file, 'r');
          var last = Buffer.alloc(1);
          fs.readSync(fd, last, 0, 1, stat.size - 1);
          fs.closeSync(fd);
          if (last.toString('utf8') !== '\n') prefix = '\n';
        }
      } catch (err) {}
      fs.appendFileSync(this.file, prefix + line + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    return { keyType: info.keyType, fingerprint: info.fingerprint };
  }
}

module.exports = { KnownHosts, parseHostKey, hostPattern, hostEntryMatches, parseLine };
