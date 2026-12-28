'use strict';

const ctx = require('./shared');
const sftpOps = require('../../module/sftp_ops');
const { rjoin, rdirname } = require('../../util/path_util');

const { wrap, stringArg, parseJumpArg, ensureUnlocked, AppError } = ctx;

// ==================== 终端与 SFTP ====================

wrap('term:open', async function (p) {
  ensureUnlocked();
  return await ctx.sessions.openTerm({
    connectionId: p.connectionId || '', sessionId: p.sessionId || '',
    cols: p.cols, rows: p.rows, secret: p.secret || null
  });
});

wrap('term:write', async function (p) {
  return ctx.sessions.writeTerm(stringArg(p.termId, '终端 ID'), typeof p.data === 'string' ? p.data : '');
});

wrap('term:resize', async function (p) {
  ctx.sessions.resizeTerm(stringArg(p.termId, '终端 ID'), p.cols, p.rows, p.width, p.height);
  return true;
});

wrap('term:close', async function (p) {
  ctx.sessions.closeTerm(stringArg(p.termId, '终端 ID'));
  return true;
});

wrap('sftp:open', async function (p) {
  ensureUnlocked();
  return await ctx.sessions.openSftp({
    connectionId: p.connectionId || '', sessionId: p.sessionId || '', secret: p.secret || null,
    jump: parseJumpArg(p.jump)
  });
});

wrap('sftp:home', async function (p) {
  ensureUnlocked();
  return await ctx.sessions.homeDir(stringArg(p.sessionId, '会话 ID'));
});

wrap('sftp:close', async function (p) {
  ctx.sessions.closeSftp(stringArg(p.sftpId, 'SFTP ID'));
  return true;
});

wrap('sftp:realpath', async function (p) {
  var e = ctx.sessions.assertSftpUnlocked(stringArg(p.sftpId, 'SFTP ID'), '保险箱已锁定，请输入主密码解锁后再读取远程目录');
  return await sftpOps.realpath(e.sftp, stringArg(p.path, '路径') || '.');
});

wrap('sftp:list', async function (p) {
  var e = ctx.sessions.assertSftpUnlocked(stringArg(p.sftpId, 'SFTP ID'), '保险箱已锁定，请输入主密码解锁后再读取远程目录');
  return await sftpOps.list(e.sftp, stringArg(p.path, '路径') || '.');
});

wrap('sftp:rename', async function (p) {
  var e = ctx.sessions.assertSftpUnlocked(stringArg(p.sftpId, 'SFTP ID'), '保险箱已锁定，请输入主密码解锁后再重命名远程文件');
  var oldPath = stringArg(p.path, '路径');
  var name = stringArg(p.name, '名称').trim();
  if (!name || name === '.' || name === '..' || name.indexOf('/') >= 0 || /[\x00-\x1f]/.test(name)) {
    throw new AppError('INVALID_NAME', '名称不合法');
  }
  if (oldPath === '/' || oldPath === '.') throw new AppError('INVALID_ARGUMENT', '不能重命名该目录');
  var newPath = rjoin(rdirname(oldPath), name);
  if (newPath === oldPath) return { path: newPath };
  var exists = true;
  try { await sftpOps.lstat(e.sftp, newPath); } catch (err) { if (err.code === 'SFTP_NOT_FOUND') exists = false; else throw err; }
  if (exists) throw new AppError('SFTP_EXISTS', '目标名称已存在');
  await sftpOps.rename(e.sftp, oldPath, newPath);
  return { path: newPath };
});

wrap('ssh:probe-state', async function (p) {
  if (!ctx.sessions) throw new AppError('NOT_READY', 'SSH 服务尚未就绪');
  return await ctx.sessions.probeState(stringArg(p.sessionId, '会话 ID'), {
    mode: p.mode === 'nested' ? 'nested' : 'base',
    startHintMs: Number(p.startHintMs) || 0
  });
});

wrap('ssh:control-open', async function (p) {
  ensureUnlocked();
  return await ctx.sessions.openControl(parseJumpArg(p.jump), p.secret || null);
});

wrap('ssh:session-retain', async function (p) {
  return ctx.sessions.retainSession(stringArg(p.sessionId, '会话 ID'));
});

wrap('ssh:session-release', async function (p) {
  return ctx.sessions.releaseSession(stringArg(p.sessionId, '会话 ID'), stringArg(p.holdId, '持有令牌'));
});
