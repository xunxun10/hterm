'use strict';

const fs = require('fs');
const path = require('path');

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function normalizeFingerprint(fp) {
  return String(fp || '').replace(/[^a-fA-F0-9]/g, '').toLowerCase();
}

function keyOf(host, port) {
  var p = parseInt(port, 10) || 3389;
  return normalizeHost(host) + ':' + p;
}

/**
 * 远程桌面 TLS 证书信任存储（首次信任 + 变更检测）。
 */
class RdpTrustStore {
  constructor(file) {
    this.file = file;
    this.entries = {};
    this._load();
  }

  _load() {
    this.entries = {};
    if (!this.file) return;
    try {
      var raw = fs.readFileSync(this.file, 'utf8');
      var doc = JSON.parse(raw);
      if (doc && doc.hosts && typeof doc.hosts === 'object') this.entries = doc.hosts;
    } catch (e) {
      this.entries = {};
    }
  }

  _save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      var tmp = this.file + '.tmp-' + process.pid + '-' + Date.now();
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, hosts: this.entries }, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try { fs.chmodSync(this.file, 0o600); } catch (e) {}
    } catch (e) {}
  }

  check(host, port, fingerprint) {
    var key = keyOf(host, port);
    var entry = this.entries[key] || null;
    var fp = normalizeFingerprint(fingerprint);
    if (!entry) return { status: 'unknown', key: key, entry: null };
    if (normalizeFingerprint(entry.fingerprint256) === fp) return { status: 'match', key: key, entry: entry };
    return { status: 'changed', key: key, entry: entry };
  }

  trust(host, port, info) {
    var key = keyOf(host, port);
    var entry = {
      fingerprint256: String((info && info.fingerprint256) || ''),
      subject: String((info && info.subject) || ''),
      issuer: String((info && info.issuer) || ''),
      validFrom: String((info && info.validFrom) || ''),
      validTo: String((info && info.validTo) || ''),
      trustedAt: new Date().toISOString()
    };
    this.entries[key] = entry;
    this._save();
    return entry;
  }

  get(host, port) {
    return this.entries[keyOf(host, port)] || null;
  }
}

module.exports = { RdpTrustStore, normalizeHost, normalizeFingerprint, keyOf };
