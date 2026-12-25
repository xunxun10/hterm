'use strict';

const path = require('path');

/** 远端统一使用 POSIX 路径 */
function rjoin() {
  var parts = Array.prototype.slice.call(arguments);
  var joined = path.posix.join.apply(path.posix, parts);
  return joined || '/';
}

function rdirname(p) {
  if (!p || p === '/') return '/';
  return path.posix.dirname(p);
}

function rbasename(p) {
  return path.posix.basename(p || '');
}

function rnormalize(p) {
  if (!p) return '.';
  var s = String(p).replace(/\\/g, '/');
  if (s.length > 1 && s.charAt(s.length - 1) === '/') s = s.replace(/\/+$/, '') || '/';
  return s;
}

/** 生成不冲突的名字： "report.tar.gz" -> "report (1).tar.gz" */
function dedupeName(name, index) {
  var ext = path.posix.extname(name);
  var stem = ext ? name.slice(0, -ext.length) : name;
  return stem + ' (' + index + ')' + ext;
}

/** 下载到 Windows 时替换非法字符，避免远端文件名导致本地写入失败 */
function safeLocalName(name, isWindows) {
  var s = String(name || '').replace(/[\x00-\x1f]/g, '_');
  if (isWindows) {
    s = s.replace(/[<>:"/\\|?*]/g, '_');
    s = s.replace(/[. ]+$/g, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)) s = '_' + s;
  } else {
    s = s.replace(/\//g, '_');
    if (s === '.' || s === '..') s = '_' + s;
  }
  return s || '_';
}

/** 去掉用于本地临时文件的非法字符 */
function safeTempSuffix() {
  return process.pid.toString(36) + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  var units = ['KB', 'MB', 'GB', 'TB'];
  var i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return (n >= 100 ? n.toFixed(0) : n.toFixed(1)) + ' ' + units[i];
}

module.exports = { rjoin, rdirname, rbasename, rnormalize, dedupeName, safeLocalName, safeTempSuffix, formatBytes };
