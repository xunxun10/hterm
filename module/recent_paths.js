'use strict';

const path = require('path');

const MAX_RECENT_PATHS = 5;

function isWin(isWindows) {
  return isWindows === undefined ? process.platform === 'win32' : !!isWindows;
}

function normalizePathKey(p, isWindows) {
  var resolved = path.resolve(String(p));
  return isWin(isWindows) ? resolved.toLowerCase() : resolved;
}

function normalize(input, isWindows) {
  var out = [];
  if (!Array.isArray(input)) return out;
  var seen = {};
  for (var i = 0; i < input.length; i++) {
    var raw = input[i];
    if (typeof raw !== 'string') continue;
    var trimmed = raw.trim();
    if (!trimmed || trimmed.length > 4096) continue;
    var resolved;
    try { resolved = path.resolve(trimmed); } catch (e) { continue; }
    var key = isWin(isWindows) ? resolved.toLowerCase() : resolved;
    if (seen[key]) continue;
    seen[key] = true;
    out.push(resolved);
    if (out.length >= MAX_RECENT_PATHS) break;
  }
  return out;
}

/** 记录最近路径：新路径排最前，去重并只保留最近 MAX_RECENT_PATHS 个 */
function add(list, dir, isWindows) {
  var current = normalize(list, isWindows);
  if (typeof dir !== 'string' || !dir.trim()) return current;
  var resolved;
  try { resolved = path.resolve(dir.trim()); } catch (e) { return current; }
  var key = normalizePathKey(resolved, isWindows);
  var out = [resolved];
  for (var i = 0; i < current.length; i++) {
    if (normalizePathKey(current[i], isWindows) === key) continue;
    out.push(current[i]);
    if (out.length >= MAX_RECENT_PATHS) break;
  }
  return out;
}

module.exports = {
  MAX_RECENT_PATHS: MAX_RECENT_PATHS,
  normalize: normalize,
  add: add,
  normalizePathKey: normalizePathKey
};
