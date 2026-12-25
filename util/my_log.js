'use strict';

const fs = require('fs');
const path = require('path');

const SENSITIVE_KEYS = /password|passphrase|privatekey|secret|token|authorization/i;

var g_log_dir = '';
var g_log_file = '';
var g_initialized = false;

function _pad(n) {
  return n < 10 ? '0' + n : '' + n;
}

function _time() {
  var d = new Date();
  return d.getFullYear() + '-' + _pad(d.getMonth() + 1) + '-' + _pad(d.getDate()) + ' ' +
    _pad(d.getHours()) + ':' + _pad(d.getMinutes()) + ':' + _pad(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function _redact(value, depth) {
  if (depth > 3) return '[depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(function (v) { return _redact(v, depth + 1); });
  var out = {};
  Object.keys(value).forEach(function (k) {
    if (SENSITIVE_KEYS.test(k)) {
      out[k] = value[k] ? '***' : '';
    } else {
      out[k] = _redact(value[k], depth + 1);
    }
  });
  return out;
}

function _write(level, args) {
  var parts = [];
  for (var i = 0; i < args.length; i++) {
    var a = args[i];
    if (a instanceof Error) {
      parts.push(a.message);
    } else if (typeof a === 'string') {
      parts.push(a);
    } else {
      try {
        parts.push(JSON.stringify(_redact(a, 0)));
      } catch (e) {
        parts.push(String(a));
      }
    }
  }
  var line = '[' + _time() + '] [' + level + '] ' + parts.join(' ');
  if (level === 'ERROR') console.error(line); else console.log(line);
  if (!g_initialized) return;
  try {
    if (fs.existsSync(g_log_file) && fs.statSync(g_log_file).size > 2 * 1024 * 1024) {
      var old = g_log_file + '.1';
      try { if (fs.existsSync(old)) fs.unlinkSync(old); } catch (e) {}
      fs.renameSync(g_log_file, old);
    }
    fs.appendFileSync(g_log_file, line + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    // 日志失败不能影响主流程
  }
}

var MyLog = {
  init: function (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      g_log_dir = dir;
      g_log_file = path.join(dir, 'hterm.log');
      g_initialized = true;
    } catch (e) {
      g_initialized = false;
    }
  },
  info: function () { _write('INFO', Array.prototype.slice.call(arguments)); },
  warn: function () { _write('WARN', Array.prototype.slice.call(arguments)); },
  error: function () { _write('ERROR', Array.prototype.slice.call(arguments)); },
  getLogFile: function () { return g_log_file; }
};

module.exports = MyLog;
