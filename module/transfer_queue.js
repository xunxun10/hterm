'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { AppError, asAppError } = require('../util/errors');
const pu = require('../util/path_util');
const ops = require('./sftp_ops');
const localFs = require('./local_fs');
const MyLog = require('../util/my_log');

const fsp = fs.promises;
const MODE_DIR = 0o040000;

function isCanceled(job) {
  return !!(job && job.cancelRequested);
}

function throwIfCanceled(job) {
  if (isCanceled(job)) throw new AppError('CANCELED', '传输已取消');
}

function nowMs() { return Date.now(); }

class TransferQueue {
  constructor(options) {
    this.sessions = options.sessions;
    this.emit = options.emit || function () {};
    this.jobs = new Map();
    this.queue = [];
    this.activeJobId = null;
    this._pumping = false;
  }

  _view(job, includeConflict) {
    var v = {
      id: job.id,
      type: job.type,
      connectionId: job.connectionId,
      sessionId: job.sessionId,
      originSftpId: job.originSftpId || '',
      targetDir: job.targetDir,
      sources: job.sources.slice(),
      sourceCount: job.sources.length,
      conflictPolicy: job.conflictPolicy,
      status: job.status,
      totalBytes: job.totalBytes,
      doneBytes: Math.min(job.doneBytes, Math.max(job.totalBytes, job.doneBytes)),
      filesTotal: job.filesTotal,
      filesDone: job.filesDone,
      skippedSymlinks: job.skippedSymlinks,
      currentFile: job.currentFile,
      speed: job.status === 'running' ? Math.round(job.speed) : 0,
      error: job.error,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt
    };
    if (includeConflict) v.conflict = job.conflict ? Object.assign({}, job.conflict) : null;
    return v;
  }

  _forceEmit(job) {
    job._lastEmit = nowMs();
    this.emit('transfer:update', this._view(job, true));
  }

  _throttleEmit(job) {
    var now = nowMs();
    if (!job._lastEmit || now - job._lastEmit >= 120) {
      job._lastEmit = now;
      this.emit('transfer:update', this._view(job, false));
    }
  }

  privateError(err) {
    return asAppError(err, 'TRANSFER_FAILED', '传输失败').message;
  }

  list() {
    var self = this;
    return Array.from(this.jobs.values()).map(function (j) { return self._view(j, true); });
  }

  hasActive() {
    var self = this;
    return Array.from(this.jobs.values()).some(function (j) {
      return ['queued', 'connecting', 'scanning', 'conflict', 'running'].indexOf(j.status) >= 0;
    });
  }

  addJob(params) {
    params = params || {};
    var type = params.type;
    if (type !== 'upload' && type !== 'download') throw new AppError('INVALID_ARGUMENT', '不支持的传输类型');
    if (!Array.isArray(params.sources) || params.sources.length === 0) throw new AppError('INVALID_ARGUMENT', '没有选择要传输的文件');
    var sources = params.sources.map(function (s) { return String(s); }).filter(Boolean);
    if (sources.length === 0) throw new AppError('INVALID_ARGUMENT', '没有选择要传输的文件');
    if (sources.length > 2000) throw new AppError('INVALID_ARGUMENT', '一次传输的顶层项目过多');
    var targetDir = String(params.targetDir || '');
    var targetName = '';
    if (type === 'download' && params.targetFile && sources.length === 1) {
      var targetFile = String(params.targetFile || '');
      if (!targetFile) throw new AppError('INVALID_ARGUMENT', '缺少保存路径');
      targetDir = path.dirname(targetFile);
      targetName = path.basename(targetFile);
      if (!targetName || targetName === '.' || targetName === '..' || targetName === path.sep) {
        throw new AppError('INVALID_ARGUMENT', '保存文件名不合法');
      }
    } else if (type === 'download' && params.targetName && sources.length === 1) {
      targetName = String(params.targetName || '');
      if (!targetName || targetName === '.' || targetName === '..' || /[\\/]/.test(targetName) || /[\x00-\x1f]/.test(targetName)) {
        throw new AppError('INVALID_ARGUMENT', '保存文件名不合法');
      }
    }
    if (!targetDir) throw new AppError('INVALID_ARGUMENT', '缺少目标目录');
    var policy = params.conflictPolicy || 'ask';
    if (['ask', 'overwrite', 'skip', 'rename'].indexOf(policy) < 0) policy = 'ask';
    var jump = params.jump && typeof params.jump === 'object' ? Object.assign({}, params.jump) : null;
    var job = {
      id: crypto.randomUUID(),
      type: type,
      connectionId: params.connectionId || '',
      sessionId: params.sessionId || '',
      jump: jump,
      originSftpId: params.originSftpId || '',
      targetDir: targetDir,
      targetName: targetName,
      sources: sources,
      conflictPolicy: policy,
      status: 'queued',
      totalBytes: 0,
      doneBytes: 0,
      filesTotal: 0,
      filesDone: 0,
      skippedSymlinks: 0,
      currentFile: '',
      speed: 0,
      error: null,
      createdAt: nowMs(),
      finishedAt: null,
      conflict: null,
      askAllAction: null,
      cancelRequested: false,
      _sftpId: null,
      _sftp: null,
      _activeStreams: [],
      _conflictResolve: null,
      _lastEmit: 0,
      _speedStart: 0,
      _speedTime: 0,
      _phase: 'scanning',
      _params: {
        type: type, connectionId: params.connectionId || '', sessionId: params.sessionId || '',
        jump: jump ? Object.assign({}, jump) : null,
        originSftpId: params.originSftpId || '', targetDir: targetDir, targetName: targetName,
        sources: sources.slice(), conflictPolicy: policy
      }
    };
    this.jobs.set(job.id, job);
    this.queue.push(job.id);
    this._forceEmit(job);
    this._pump();
    return this._view(job, true);
  }

  jobTarget(jobId) {
    var job = this.jobs.get(jobId);
    if (!job) throw new AppError('NOT_FOUND', '传输任务不存在');
    var params = job._params || {};
    return {
      connectionId: params.connectionId || job.connectionId || '',
      sessionId: params.sessionId || job.sessionId || '',
      jump: params.jump ? Object.assign({}, params.jump) : null
    };
  }

  retryJob(jobId) {
    var old = this.jobs.get(jobId);
    if (!old) throw new AppError('NOT_FOUND', '传输任务不存在');
    if (['failed', 'canceled'].indexOf(old.status) < 0) throw new AppError('INVALID_STATE', '只有失败或已取消的任务可以重试');
    var p = Object.assign({}, old._params);
    p.sources = old._params.sources.slice();
    return this.addJob(p);
  }

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (!this.activeJobId) {
        var id = this.queue.shift();
        if (!id) break;
        var job = this.jobs.get(id);
        if (!job || job.status !== 'queued') continue;
        this.activeJobId = id;
        await this._runJob(job);
        this.activeJobId = null;
      }
    } finally {
      this._pumping = false;
    }
    // 若在退出泵循环期间又有任务入队（极端情况），再触发一次
    if (!this.activeJobId && this.queue.some(function (id) {
      var j = this.jobs.get(id); return j && j.status === 'queued';
    }, this)) {
      setTimeout(() => this._pump(), 0);
    }
  }

  _finish(job, status, error) {
    job.status = status;
    job.error = error || null;
    job.finishedAt = nowMs();
    job.currentFile = '';
    job.speed = 0;
    job.conflict = null;
    job._conflictResolve = null;
    if (status === 'done') {
      job.doneBytes = job.totalBytes;
    }
    if (job._speedTimer) {
      clearInterval(job._speedTimer);
      job._speedTimer = null;
    }
    this._forceEmit(job);
  }

  async _runJob(job) {
    job.status = 'connecting';
    this._forceEmit(job);
    try {
      throwIfCanceled(job);
      var jump = job.jump || null;
      var session = await this.sessions.acquire(job.sessionId, job.connectionId, null, jump);
      job.sessionId = session.id;
      // 已进入队列的传输视为在途任务，保险箱锁定时仍可继续使用已有会话
      var sftpRes = await this.sessions.openSftp({
        sessionId: session.id, connectionId: job.connectionId, jump: jump, allowVaultLocked: true
      });
      job._sftpId = sftpRes.sftpId;
      job._sftp = this.sessions.getSftp(sftpRes.sftpId).sftp;
      throwIfCanceled(job);

      job.status = 'scanning';
      job._phase = 'scanning';
      this._forceEmit(job);
      var entries = [];
      if (job.type === 'upload') {
        await this._scanUpload(job, job._sftp, entries);
      } else {
        await this._scanDownload(job, job._sftp, entries);
      }
      throwIfCanceled(job);
      job.filesTotal = entries.filter(function (e) { return e.kind === 'file'; }).length;
      job.totalBytes = entries.reduce(function (sum, e) { return sum + (e.kind === 'file' ? e.size : 0); }, 0);
      job.status = 'running';
      job._phase = 'running';
      job._speedStart = nowMs();
      job._speedTime = job._speedStart;
      this._forceEmit(job);

      for (var i = 0; i < entries.length; i++) {
        throwIfCanceled(job);
        var e = entries[i];
        job.currentFile = e.displayName || (e.kind === 'dir' ? pu.rbasename(e.dst) : path.basename(e.dst));
        this._throttleEmit(job);
        if (e.kind === 'dir') {
          await this._execDir(job, e);
        } else {
          await this._execFile(job, e);
          job.filesDone++;
        }
        this._throttleEmit(job);
      }
      if (job.filesTotal === 0 && entries.length === 0) {
        job.totalBytes = 0;
      }
      this._finish(job, 'done', null);
      MyLog.info('transfer done', { id: job.id, type: job.type, files: job.filesTotal, bytes: job.totalBytes, skipped: job.skippedSymlinks });
    } catch (err) {
      if (job.cancelRequested || (err && err.code === 'CANCELED')) {
        this._finish(job, 'canceled', null);
        MyLog.info('transfer canceled', { id: job.id });
      } else {
        var msg = this.privateError(err);
        this._finish(job, 'failed', msg);
        MyLog.warn('transfer failed', { id: job.id, error: msg });
      }
    } finally {
      await this._cleanup(job);
    }
  }

  async _cleanup(job) {
    this._destroyStreams(job);
    job._sftp = null;
    if (job._sftpId) {
      var id = job._sftpId;
      job._sftpId = null;
      try { this.sessions.closeSftp(id); } catch (e) {}
    }
  }

  _destroyStreams(job) {
    var arr = job._activeStreams || [];
    job._activeStreams = [];
    arr.forEach(function (s) {
      try { s.destroy(); } catch (e) {}
    });
  }

  // ==================== 路径探测与冲突处理 ====================

  async _probeUpload(job, sftp, p) {
    try {
      var st = await ops.lstat(sftp, p);
      return { exists: true, isDir: st.isDir && !st.isSymlink, isSymlink: st.isSymlink };
    } catch (e) {
      if (e.code === 'SFTP_NOT_FOUND') return { exists: false };
      throw e;
    }
  }

  async _probeDownload(job, p) {
    try {
      var st = await fsp.lstat(p);
      return { exists: true, isDir: st.isDirectory(), isSymlink: st.isSymbolicLink() };
    } catch (e) {
      if (e.code === 'ENOENT') return { exists: false };
      throw localFs.localError(e, '检查本地目标');
    }
  }

  _reservedHas(job, p) {
    var key = process.platform === 'win32' && job.type === 'download' ? p.toLowerCase() : p;
    return job._reserved.has(key);
  }

  _reserve(job, p) {
    var key = process.platform === 'win32' && job.type === 'download' ? p.toLowerCase() : p;
    job._reserved.add(key);
  }

  _askConflict(job, info) {
    if (job.askAllAction) return Promise.resolve(job.askAllAction);
    throwIfCanceled(job);
    return new Promise((resolve) => {
      job.conflict = {
        id: crypto.randomUUID(),
        name: info.name,
        kind: info.kind,
        source: info.source,
        target: info.target
      };
      job._conflictResolve = resolve;
      job.status = 'conflict';
      this._forceEmit(job);
    });
  }

  resolveConflict(jobId, conflictId, action, applyAll) {
    var job = this.jobs.get(jobId);
    if (!job) throw new AppError('NOT_FOUND', '传输任务不存在');
    if (job.status !== 'conflict' || !job.conflict || !job._conflictResolve) {
      throw new AppError('INVALID_STATE', '当前没有等待处理的文件冲突');
    }
    if (job.conflict.id !== conflictId) throw new AppError('INVALID_STATE', '冲突已过期');
    if (['overwrite', 'skip', 'rename', 'cancel'].indexOf(action) < 0) throw new AppError('INVALID_ARGUMENT', '不支持的冲突处理方式');
    var resolve = job._conflictResolve;
    job._conflictResolve = null;
    job.conflict = null;
    if (action === 'cancel') {
      job.cancelRequested = true;
      job.status = job._phase;
      this._forceEmit(job);
      resolve('skip');
      return { ok: true };
    }
    if (applyAll) job.askAllAction = action;
    job.status = job._phase;
    this._forceEmit(job);
    resolve(action);
    return { ok: true };
  }

  /**
   * 决定一个目标的最终路径。
   * probeKind: 'upload' | 'download'
   */
  async _resolveTarget(job, sftp, proposed, isDirEntry, kindLabel) {
    var existsInfo = (job.type === 'upload')
      ? await this._probeUpload(job, sftp, proposed)
      : await this._probeDownload(job, proposed);
    var conflict = existsInfo.exists || this._reservedHas(job, proposed);
    if (!conflict) return { dest: proposed, skip: false, replace: false };

    var action = job.conflictPolicy === 'ask' ? await this._askConflict(job, {
      name: pu.rbasename(proposed), kind: kindLabel, source: kindLabel === 'dir' ? '' : '', target: proposed
    }) : job.conflictPolicy;
    throwIfCanceled(job);

    if (action === 'skip') return { dest: proposed, skip: true, replace: false };
    if (action === 'overwrite') {
      var mismatch = !existsInfo.exists ? false : (existsInfo.isDir !== !!isDirEntry || existsInfo.isSymlink);
      return { dest: proposed, skip: false, replace: mismatch };
    }
    // rename: 在当前目录内生成不冲突的新名称
    var parent = job.type === 'upload' ? path.posix.dirname(proposed) : path.dirname(proposed);
    var base = job.type === 'upload' ? path.posix.basename(proposed) : path.basename(proposed);
    if (parent === '.') parent = job.type === 'upload' ? '/' : '.';
    for (var i = 1; i < 10000; i++) {
      var candidateName = pu.dedupeName(base, i);
      var candidate = job.type === 'upload' ? pu.rjoin(parent, candidateName) : path.join(parent, candidateName);
      var info2 = (job.type === 'upload')
        ? await this._probeUpload(job, sftp, candidate)
        : await this._probeDownload(job, candidate);
      if (!info2.exists && !this._reservedHas(job, candidate)) {
        return { dest: candidate, skip: false, replace: false };
      }
    }
    throw new AppError('TRANSFER_FAILED', '无法为冲突文件生成新名称');
  }

  // ==================== 扫描上传 ====================

  async _scanUpload(job, sftp, entries) {
    job._reserved = new Set();
    for (var i = 0; i < job.sources.length; i++) {
      throwIfCanceled(job);
      var src = path.resolve(String(job.sources[i]));
      var st;
      try {
        st = await fsp.lstat(src);
      } catch (e) {
        throw new AppError('TRANSFER_FAILED', '源文件不存在或无法读取: ' + src);
      }
      var baseName = path.basename(src) || 'root';
      var proposed = pu.rjoin(job.targetDir, baseName);
      if (st.isSymbolicLink()) {
        job.skippedSymlinks++;
        continue;
      }
      if (st.isDirectory()) {
        await this._scanUploadDir(job, sftp, src, proposed, entries);
      } else if (st.isFile()) {
        await this._scanUploadFile(job, sftp, src, proposed, st, entries);
      } else {
        job.skippedSymlinks++;
      }
    }
  }

  async _scanUploadDir(job, sftp, srcDir, proposed, entries) {
    throwIfCanceled(job);
    var res = await this._resolveTarget(job, sftp, proposed, true, 'dir');
    if (res.skip) return;
    var destDir = res.dest;
    this._reserve(job, destDir);
    entries.push({
      kind: 'dir', src: srcDir, dst: destDir, replace: res.replace,
      displayName: pu.rbasename(destDir), mode: 0o755
    });
    var items;
    try {
      items = await fsp.readdir(srcDir, { withFileTypes: true });
    } catch (e) {
      throw new AppError('TRANSFER_FAILED', '读取本地目录失败: ' + srcDir + ' (' + e.message + ')');
    }
    items.sort(function (a, b) { return a.name.localeCompare(b.name, 'zh-CN'); });
    for (var i = 0; i < items.length; i++) {
      throwIfCanceled(job);
      var item = items[i];
      var srcPath = path.join(srcDir, item.name);
      var dstPath = pu.rjoin(destDir, item.name);
      var st;
      try { st = await fsp.lstat(srcPath); } catch (e) { continue; }
      if (st.isSymbolicLink()) {
        job.skippedSymlinks++;
        continue;
      }
      if (st.isDirectory()) {
        await this._scanUploadDir(job, sftp, srcPath, dstPath, entries);
      } else if (st.isFile()) {
        await this._scanUploadFile(job, sftp, srcPath, dstPath, st, entries, true);
      } else {
        job.skippedSymlinks++;
      }
    }
  }

  async _scanUploadFile(job, sftp, src, proposed, st, entries, nested) {
    var res = await this._resolveTarget(job, sftp, proposed, false, 'file');
    if (res.skip) return;
    this._reserve(job, res.dest);
    entries.push({
      kind: 'file', src: src, dst: res.dest, size: Number(st.size) || 0,
      mtime: st.mtimeMs || Date.now(), mode: (st.mode & 0o777) || 0o644,
      replace: res.replace, displayName: pu.rbasename(res.dest)
    });
  }

  // ==================== 扫描下载 ====================

  async _scanDownload(job, sftp, entries) {
    job._reserved = new Set();
    for (var i = 0; i < job.sources.length; i++) {
      throwIfCanceled(job);
      var src = String(job.sources[i]);
      var st;
      try {
        st = await ops.lstat(sftp, src);
      } catch (e) {
        throw new AppError('TRANSFER_FAILED', '远端文件不存在或无法读取: ' + src);
      }
      if (st.isSymlink) {
        job.skippedSymlinks++;
        continue;
      }
      var localName = (job.targetName && job.sources.length === 1)
        ? job.targetName
        : pu.safeLocalName(pu.rbasename(src), process.platform === 'win32');
      var proposed = path.join(job.targetDir, localName);
      if (st.isDir) {
        await this._scanDownloadDir(job, sftp, src, proposed, entries);
      } else if (st.isFile) {
        await this._scanDownloadFile(job, sftp, src, proposed, st, entries);
      } else {
        job.skippedSymlinks++;
      }
    }
  }

  async _scanDownloadDir(job, sftp, srcDir, proposed, entries) {
    throwIfCanceled(job);
    var res = await this._resolveTarget(job, sftp, proposed, true, 'dir');
    if (res.skip) return;
    var destDir = res.dest;
    this._reserve(job, destDir);
    entries.push({ kind: 'dir', src: srcDir, dst: destDir, replace: res.replace, displayName: path.basename(destDir), mode: 0o755 });
    var list = await ops.list(sftp, srcDir);
    for (var i = 0; i < list.entries.length; i++) {
      throwIfCanceled(job);
      var item = list.entries[i];
      var childSrc = pu.rjoin(srcDir, item.name);
      var childName = pu.safeLocalName(item.name, process.platform === 'win32');
      var childDst = path.join(destDir, childName);
      var st;
      try { st = await ops.lstat(sftp, childSrc); } catch (e) {
        if (e.code === 'SFTP_NOT_FOUND') continue;
        throw e;
      }
      if (st.isSymlink) {
        job.skippedSymlinks++;
        continue;
      }
      if (st.isDir) {
        await this._scanDownloadDir(job, sftp, childSrc, childDst, entries);
      } else if (st.isFile) {
        await this._scanDownloadFile(job, sftp, childSrc, childDst, st, entries);
      } else {
        job.skippedSymlinks++;
      }
    }
  }

  async _scanDownloadFile(job, sftp, src, proposed, st, entries) {
    var res = await this._resolveTarget(job, sftp, proposed, false, 'file');
    if (res.skip) return;
    this._reserve(job, res.dest);
    entries.push({
      kind: 'file', src: src, dst: res.dest, size: st.size || 0, mtime: st.mtime || Date.now(),
      mode: (st.mode & 0o777) || 0o644, replace: res.replace, displayName: path.basename(res.dest)
    });
  }

  // ==================== 执行 ====================

  async _execDir(job, entry) {
    var sftp = job._sftp;
    if (job.type === 'upload') {
      if (entry.replace) {
        try { await ops.removeRecursive(sftp, entry.dst, function () { return isCanceled(job); }); } catch (e) {
          if (e.code === 'SFTP_NOT_FOUND') {} else throw e;
        }
      }
      await ops.ensureDir(sftp, entry.dst);
    } else {
      if (entry.replace) {
        try { await fsp.rm(entry.dst, { recursive: true, force: true }); } catch (e) { throw localFs.localError(e, '替换本地目标'); }
      }
      await localFs.ensureLocalDir(entry.dst);
    }
  }

  async _execFile(job, entry) {
    throwIfCanceled(job);
    var fileState = { bytes: 0, base: job.doneBytes };
    job._fileState = fileState;
    if (job.type === 'upload') {
      await this._uploadOne(job, entry, fileState);
    } else {
      await this._downloadOne(job, entry, fileState);
    }
    job.doneBytes = fileState.base + fileState.bytes;
  }

  async _uploadOne(job, entry, fileState) {
    var sftp = job._sftp;
    var dst = entry.dst;
    var parent = path.posix.dirname(dst);
    await ops.ensureDir(sftp, parent);
    if (entry.replace) {
      try { await ops.removeRecursive(sftp, dst, function () { return isCanceled(job); }); } catch (e) {
        if (e.code !== 'SFTP_NOT_FOUND') throw e;
      }
    }
    var tmp = pu.rjoin(parent, '.hterm-part-' + pu.safeTempSuffix());
    var readStream = null;
    var writeStream = null;
    var closed = false;
    try {
      readStream = fs.createReadStream(entry.src);
      writeStream = sftp.createWriteStream(tmp, { flags: 'w', mode: entry.mode || 0o644 });
      job._activeStreams = [readStream, writeStream];
      await this._pipeWithProgress(job, readStream, writeStream, fileState);
      closed = true;
      job._activeStreams = [];
      throwIfCanceled(job);
      await this._replaceRenameRemote(sftp, tmp, dst);
      await ops.chmod(sftp, dst, entry.mode || 0o644);
      await ops.utimes(sftp, dst, entry.mtime, entry.mtime);
    } catch (e) {
      if (readStream) { try { readStream.destroy(); } catch (err) {} }
      if (writeStream) { try { writeStream.destroy(); } catch (err) {} }
      job._activeStreams = [];
      try { await ops.unlink(sftp, tmp); } catch (err) {}
      if (isCanceled(job)) throw new AppError('CANCELED', '传输已取消');
      throw new AppError('TRANSFER_FAILED', '上传失败 (' + path.basename(entry.src) + '): ' + (e.message || e));
    }
  }

  async _replaceRenameRemote(sftp, tmp, dst) {
    try {
      await ops.rename(sftp, tmp, dst);
    } catch (e) {
      if (e.code === 'SFTP_NOT_FOUND') throw e;
      // 目标已存在时部分 SFTP 服务端不支持覆盖重命名
      try { await ops.unlink(sftp, dst); } catch (e2) {
        if (e2.code !== 'SFTP_NOT_FOUND') throw e;
      }
      await ops.rename(sftp, tmp, dst);
    }
  }

  async _downloadOne(job, entry, fileState) {
    var sftp = job._sftp;
    var dst = entry.dst;
    await fs.promises.mkdir(path.dirname(dst), { recursive: true }).catch(function (e) {
      throw localFs.localError(e, '创建本地目录');
    });
    if (entry.replace) {
      try { await fsp.rm(dst, { recursive: true, force: true }); } catch (e) { throw localFs.localError(e, '替换本地目标'); }
    }
    var tmp = path.join(path.dirname(dst), '.hterm-part-' + pu.safeTempSuffix());
    var readStream = null;
    var writeStream = null;
    try {
      readStream = sftp.createReadStream(entry.src);
      writeStream = fs.createWriteStream(tmp, { flags: 'w', mode: entry.mode || 0o644 });
      job._activeStreams = [readStream, writeStream];
      await this._pipeWithProgress(job, readStream, writeStream, fileState);
      job._activeStreams = [];
      throwIfCanceled(job);
      try {
        await fsp.rename(tmp, dst);
      } catch (e) {
        try { await fsp.unlink(dst); } catch (e2) {}
        await fsp.rename(tmp, dst);
      }
      try { await fsp.chmod(dst, entry.mode & 0o777); } catch (e) {}
      try { await fsp.utimes(dst, new Date(entry.mtime), new Date(entry.mtime)); } catch (e) {}
    } catch (e) {
      if (readStream) { try { readStream.destroy(); } catch (err) {} }
      if (writeStream) { try { writeStream.destroy(); } catch (err) {} }
      job._activeStreams = [];
      try { await fsp.unlink(tmp); } catch (err) {}
      if (isCanceled(job)) throw new AppError('CANCELED', '传输已取消');
      throw new AppError('TRANSFER_FAILED', '下载失败 (' + pu.rbasename(entry.src) + '): ' + (e.message || e));
    }
  }

  _pipeWithProgress(job, readable, writable, fileState) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var settled = false;
      function done(err) {
        if (settled) return;
        settled = true;
        if (err) reject(err); else resolve();
      }
      readable.on('data', function (chunk) {
        if (job.cancelRequested) {
          try { readable.destroy(); } catch (e) {}
          try { writable.destroy(); } catch (e) {}
          done(new AppError('CANCELED', '传输已取消'));
          return;
        }
        fileState.bytes += chunk.length;
        job.doneBytes = Math.min(job.totalBytes, fileState.base + fileState.bytes);
        self._updateSpeed(job);
        self._throttleEmit(job);
      });
      readable.on('error', function (err) {
        try { writable.destroy(); } catch (e) {}
        done(job.cancelRequested ? new AppError('CANCELED', '传输已取消') : err);
      });
      writable.on('error', function (err) {
        try { readable.destroy(); } catch (e) {}
        done(job.cancelRequested ? new AppError('CANCELED', '传输已取消') : err);
      });
      writable.on('close', function () {
        if (job.cancelRequested) done(new AppError('CANCELED', '传输已取消'));
        else done();
      });
      readable.pipe(writable);
    });
  }

  _updateSpeed(job) {
    var now = nowMs();
    if (!job._speedTime) job._speedTime = now;
    var dt = now - job._speedTime;
    if (dt >= 500) {
      job.speed = (job.doneBytes / Math.max(1, now - job._speedStart)) * 1000;
      job._speedTime = now;
    }
  }

  cancel(jobId) {
    var job = this.jobs.get(jobId);
    if (!job) throw new AppError('NOT_FOUND', '传输任务不存在');
    if (['done', 'failed', 'canceled'].indexOf(job.status) >= 0) return this._view(job, false);
    job.cancelRequested = true;
    if (job.status === 'queued') {
      this._finish(job, 'canceled', null);
      return this._view(job, false);
    }
    if (job.status === 'conflict' && job._conflictResolve) {
      var resolve = job._conflictResolve;
      job._conflictResolve = null;
      job.conflict = null;
      job.status = job._phase;
      resolve('skip');
    }
    this._destroyStreams(job);
    this._forceEmit(job);
    return this._view(job, false);
  }

  cancelAll() {
    var ids = Array.from(this.jobs.keys());
    for (var i = 0; i < ids.length; i++) {
      var j = this.jobs.get(ids[i]);
      if (j && ['queued', 'connecting', 'scanning', 'conflict', 'running'].indexOf(j.status) >= 0) {
        try { this.cancel(ids[i]); } catch (e) {}
      }
    }
  }

  cancelByConnectionIds(connectionIds) {
    var set = connectionIds instanceof Set ? connectionIds : new Set(connectionIds || []);
    var sessions = this.sessions;
    function targetRequiresVault(job) {
      if (!job) return false;
      if (job.connectionId && set.has(job.connectionId)) return true;
      if (sessions && typeof sessions.connectionRequiresVault === 'function') {
        if (job.connectionId && sessions.connectionRequiresVault(job.connectionId)) return true;
        if (job.jump && job.jump.connectionId && sessions.connectionRequiresVault(job.jump.connectionId)) return true;
      }
      if (sessions && typeof sessions.sessionRequiresVault === 'function') {
        if (job.sessionId && sessions.sessionRequiresVault(job.sessionId)) return true;
        if (job.jump && job.jump.sessionId && sessions.sessionRequiresVault(job.jump.sessionId)) return true;
      }
      return false;
    }
    var ids = Array.from(this.jobs.keys());
    for (var i = 0; i < ids.length; i++) {
      var j = this.jobs.get(ids[i]);
      if (j && targetRequiresVault(j) && ['queued', 'connecting', 'scanning', 'conflict', 'running'].indexOf(j.status) >= 0) {
        try { this.cancel(ids[i]); } catch (e) {}
      }
    }
  }

  clearFinished() {
    var removed = [];
    var self = this;
    Array.from(this.jobs.keys()).forEach(function (id) {
      var j = self.jobs.get(id);
      if (j && ['done', 'failed', 'canceled'].indexOf(j.status) >= 0) {
        self.jobs.delete(id);
        removed.push(id);
      }
    });
    return removed;
  }
}

module.exports = { TransferQueue };
