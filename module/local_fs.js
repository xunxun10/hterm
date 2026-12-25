'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { AppError } = require('../util/errors');

const fsp = fs.promises;

function localError(err, action) {
  if (err instanceof AppError) return err;
  var map = {
    ENOENT: '文件或目录不存在',
    EACCES: '没有权限访问',
    EPERM: '操作不被允许',
    ENOTDIR: '路径不是目录',
    EEXIST: '目标已存在',
    EBUSY: '文件正在被占用',
    ENOTEMPTY: '目录不是空的'
  };
  var msg = map[err && err.code] || (err && err.message) || String(err || '本地文件操作失败');
  return new AppError('LOCAL_' + ((err && err.code) || 'ERROR'), action + '失败: ' + msg);
}

function resolveLocal(p) {
  if (p === undefined || p === null || String(p).trim() === '') return os.homedir();
  return path.resolve(String(p));
}

function getRoots() {
  if (process.platform !== 'win32') return [{ name: '根目录 /', path: '/' }];
  var roots = [];
  for (var i = 65; i <= 90; i++) {
    var drive = String.fromCharCode(i) + ':\\';
    try {
      if (fs.existsSync(drive)) roots.push({ name: drive, path: drive });
    } catch (e) {}
  }
  return roots;
}

function getShortcuts() {
  var home = os.homedir();
  var candidates = [
    { key: 'home', name: '主目录', path: home },
    { key: 'desktop', name: '桌面', path: path.join(home, 'Desktop') },
    { key: 'downloads', name: '下载', path: path.join(home, 'Downloads') },
    { key: 'documents', name: '文档', path: path.join(home, 'Documents') }
  ];
  // Linux 中文桌面可能使用本地化目录名，尝试 XDG 配置
  if (process.platform !== 'win32') {
    var localized = { desktop: '桌面', downloads: '下载', documents: '文档' };
    candidates = candidates.map(function (c) {
      if (c.key !== 'home' && !fs.existsSync(c.path)) {
        var alt = path.join(home, localized[c.key]);
        if (fs.existsSync(alt)) c.path = alt;
      }
      return c;
    });
  }
  var seen = {};
  return candidates.filter(function (c) {
    if (!fs.existsSync(c.path) || seen[c.path]) return false;
    seen[c.path] = true;
    return true;
  });
}

async function listLocal(inputPath, showHidden) {
  var dir = resolveLocal(inputPath);
  var names;
  try {
    names = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    throw localError(e, '读取本地目录');
  }
  var entries = await Promise.all(names.map(async function (d) {
    var full = path.join(dir, d.name);
    var ls = null;
    var st = null;
    try { ls = await fsp.lstat(full); } catch (e) {}
    try { st = await fsp.stat(full); } catch (e) {}
    var isSymlink = d.isSymbolicLink() || (ls && ls.isSymbolicLink()) || false;
    var target = st || ls;
    return {
      name: d.name,
      path: full,
      size: target && target.isFile() ? target.size : 0,
      mtime: target ? target.mtimeMs : 0,
      isDir: !!(st && st.isDirectory()),
      isSymlink: isSymlink,
      isFile: !!(st && st.isFile()),
      broken: !!(isSymlink && !st)
    };
  }));
  var out = entries.filter(function (e) {
    if (!showHidden && e.name.charAt(0) === '.') return false;
    return true;
  });
  out.sort(function (a, b) {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  var parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    separator: path.sep,
    entries: out,
    roots: getRoots()
  };
}

async function mkdirLocal(dirPath, name) {
  var clean = String(name || '').trim();
  if (!clean || clean === '.' || clean === '..' || /[\\/]/.test(clean) || /[\x00-\x1f]/.test(clean)) {
    throw new AppError('INVALID_NAME', '文件夹名称不合法');
  }
  var target = path.join(resolveLocal(dirPath), clean);
  try {
    await fsp.mkdir(target);
  } catch (e) {
    throw localError(e, '新建文件夹');
  }
  return target;
}

async function renameLocal(oldPath, newName) {
  var clean = String(newName || '').trim();
  if (!clean || clean === '.' || clean === '..' || /[\\/]/.test(clean) || /[\x00-\x1f]/.test(clean)) {
    throw new AppError('INVALID_NAME', '名称不合法');
  }
  var src = resolveLocal(oldPath);
  var target = path.join(path.dirname(src), clean);
  if (src === target) return target;
  if (fs.existsSync(target)) throw new AppError('LOCAL_EEXIST', '目标名称已存在');
  try {
    await fsp.rename(src, target);
  } catch (e) {
    throw localError(e, '重命名');
  }
  return target;
}

async function ensureLocalDir(dir) {
  try {
    await fsp.mkdir(dir, { recursive: true });
  } catch (e) {
    throw localError(e, '创建本地目录');
  }
}

module.exports = {
  localError, resolveLocal, getRoots, getShortcuts, listLocal, mkdirLocal, renameLocal,
  ensureLocalDir, fsp
};
