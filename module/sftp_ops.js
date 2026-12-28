'use strict';

const path = require('path');
const { AppError } = require('../util/errors');
const { rjoin } = require('../util/path_util');

const MODE_DIR = 0o040000;
const MODE_LINK = 0o120000;

function sftpCall(sftp, method, args) {
  return new Promise(function (resolve, reject) {
    var list = (args || []).slice();
    list.push(function (err, result) {
      if (err) reject(err); else resolve(result);
    });
    try {
      sftp[method].apply(sftp, list);
    } catch (e) {
      reject(e);
    }
  });
}

function sftpError(err, action) {
  if (err instanceof AppError) return err;
  var code = err && err.code;
  var msg = err && err.message ? err.message : String(err || 'SFTP 操作失败');
  var map = {
    2: '文件或目录不存在',
    3: '没有权限',
    4: '服务器拒绝操作',
    5: '协议错误',
    6: 'SFTP 连接已关闭',
    7: 'SFTP 连接已断开',
    8: '服务器不支持该操作'
  };
  var friendly = map[code] || msg;
  var nameMap = { 2: 'SFTP_NOT_FOUND', 3: 'SFTP_PERMISSION', 6: 'SFTP_CLOSED', 7: 'SFTP_DISCONNECTED', 8: 'SFTP_UNSUPPORTED' };
  return new AppError(nameMap[code] || 'SFTP_ERROR', (action ? action + '失败: ' : '') + friendly, { sftpCode: code });
}

function modeOf(attrs) {
  return (attrs && typeof attrs.mode === 'number') ? attrs.mode : 0;
}

function isDir(attrs) {
  return (modeOf(attrs) & 0o170000) === MODE_DIR;
}

function isSymlink(attrs) {
  return (modeOf(attrs) & 0o170000) === MODE_LINK;
}

function isFile(attrs) {
  var t = modeOf(attrs) & 0o170000;
  return t === 0o100000 || t === 0;
}

function statToInfo(attrs) {
  return {
    size: Number(attrs.size) || 0,
    mtime: attrs.mtime ? Number(attrs.mtime) * 1000 : 0,
    mode: modeOf(attrs),
    isDir: isDir(attrs),
    isSymlink: isSymlink(attrs),
    isFile: isFile(attrs)
  };
}

async function realpath(sftp, p) {
  try {
    return await sftpCall(sftp, 'realpath', [p || '.']);
  } catch (e) {
    throw sftpError(e, '解析路径');
  }
}

async function stat(sftp, p) {
  try {
    var attrs = await sftpCall(sftp, 'stat', [p]);
    return Object.assign({ attrs: attrs }, statToInfo(attrs));
  } catch (e) {
    throw sftpError(e, '读取文件信息');
  }
}

async function lstat(sftp, p) {
  try {
    var attrs = await sftpCall(sftp, 'lstat', [p]);
    return Object.assign({ attrs: attrs }, statToInfo(attrs));
  } catch (e) {
    throw sftpError(e, '读取文件信息');
  }
}

/**
 * 列出远端目录。使用 lstat 语义展示符号链接本身，不跟随链接。
 */
async function list(sftp, dirPath) {
  var target = dirPath || '.';
  var entries;
  try {
    entries = await sftpCall(sftp, 'readdir', [target]);
  } catch (e) {
    throw sftpError(e, '读取目录');
  }
  var base = target;
  var out = [];
  for (var i = 0; i < entries.length; i++) {
    var en = entries[i];
    if (!en.filename || en.filename === '.' || en.filename === '..') continue;
    var full = rjoin(base, en.filename);
    var attrs = en.attrs || {};
    var info = statToInfo(attrs);
    // 部分 SFTP 服务端 readdir 返回的 attrs 是跟随链接后的属性，尝试 lstat 修正符号链接信息
    if (attrs.isSymbolicLink && attrs.isSymbolicLink()) {
      info.isSymlink = true;
      info.isDir = false;
      info.isFile = false;
    }
    out.push({
      name: en.filename,
      path: full,
      size: info.size,
      mtime: info.mtime,
      mode: info.mode,
      isDir: info.isDir && !info.isSymlink,
      isSymlink: info.isSymlink,
      isFile: info.isFile && !info.isSymlink
    });
  }
  out.sort(function (a, b) {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
  return { path: target, entries: out };
}

async function mkdir(sftp, p, mode) {
  try {
    if (mode === undefined) await sftpCall(sftp, 'mkdir', [p]);
    else await sftpCall(sftp, 'mkdir', [p, { mode: mode }]);
  } catch (e) {
    throw sftpError(e, '创建目录');
  }
}

async function rename(sftp, oldPath, newPath) {
  try {
    await sftpCall(sftp, 'rename', [oldPath, newPath]);
  } catch (e) {
    throw sftpError(e, '重命名');
  }
}

async function unlink(sftp, p) {
  try {
    await sftpCall(sftp, 'unlink', [p]);
  } catch (e) {
    throw sftpError(e, '删除文件');
  }
}

async function rmdir(sftp, p) {
  try {
    await sftpCall(sftp, 'rmdir', [p]);
  } catch (e) {
    throw sftpError(e, '删除目录');
  }
}

async function chmod(sftp, p, mode) {
  try {
    await sftpCall(sftp, 'chmod', [p, mode]);
  } catch (e) {}
}

async function utimes(sftp, p, atimeMs, mtimeMs) {
  try {
    var at = Math.floor((atimeMs || mtimeMs || Date.now()) / 1000);
    var mt = Math.floor((mtimeMs || Date.now()) / 1000);
    await sftpCall(sftp, 'utimes', [p, at, mt]);
  } catch (e) {}
}

/** 一次 SETSTAT 同时写入权限和时间，避免每个文件多一次往返 */
async function setstat(sftp, p, mode, mtimeMs) {
  try {
    var mt = Math.floor((mtimeMs || Date.now()) / 1000);
    await sftpCall(sftp, 'setstat', [p, { mode: mode, atime: mt, mtime: mt }]);
  } catch (e) {}
}

/** 递归删除：符号链接只删除链接自身，不进入目标目录 */
async function removeRecursive(sftp, p, shouldCancel) {
  var info = await lstat(sftp, p);
  if (info.isDir && !info.isSymlink) {
    var entries = await sftpCall(sftp, 'readdir', [p]).catch(function (e) { throw sftpError(e, '读取目录'); });
    for (var i = 0; i < entries.length; i++) {
      var en = entries[i];
      if (!en.filename || en.filename === '.' || en.filename === '..') continue;
      if (shouldCancel && shouldCancel()) throw new AppError('CANCELED', '操作已取消');
      await removeRecursive(sftp, rjoin(p, en.filename), shouldCancel);
    }
    await rmdir(sftp, p);
  } else {
    await unlink(sftp, p);
  }
}

/** 确保远端目录存在（逐级 mkdir，已存在则忽略） */
async function ensureDir(sftp, dirPath) {
  if (!dirPath || dirPath === '/' || dirPath === '.') return;
  var parts = dirPath.split('/').filter(Boolean);
  var cur = dirPath.charAt(0) === '/' ? '/' : '';
  for (var i = 0; i < parts.length; i++) {
    cur = cur === '/' ? '/' + parts[i] : (cur ? cur + '/' + parts[i] : parts[i]);
    try {
      var st = await lstat(sftp, cur);
      if (!st.isDir) throw new AppError('SFTP_NOT_DIR', '路径不是目录: ' + cur);
    } catch (e) {
      if (e.code !== 'SFTP_NOT_FOUND') throw e;
      try {
        await mkdir(sftp, cur, 0o755);
      } catch (e2) {
        // 并发创建时可能已存在
        try {
          var st2 = await lstat(sftp, cur);
          if (st2.isDir) continue;
        } catch (e3) {}
        throw e2;
      }
    }
  }
}

module.exports = {
  sftpCall, sftpError, statToInfo, isDir, isSymlink, isFile,
  realpath, stat, lstat, list, mkdir, rename, unlink, rmdir, chmod, utimes, setstat,
  removeRecursive, ensureDir
};
