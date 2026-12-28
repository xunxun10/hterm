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

// SFTP 请求支持流水线：单文件多块并发 + 多文件并发，避免每个 32KB 块都等待一次网络往返
const SFTP_CHUNK_SIZE = 32 * 1024;
const SFTP_FILE_CONCURRENCY = 8;
const SFTP_CHUNK_CONCURRENCY_SMALL = 16;
const SFTP_CHUNK_CONCURRENCY_LARGE = 64;
const SCAN_PROBE_CONCURRENCY = 32;

function isCanceled(job) {
  return !!(job && job.cancelRequested);
}

function throwIfCanceled(job) {
  if (isCanceled(job)) throw new AppError('CANCELED', '传输已取消');
}

function nowMs() { return Date.now(); }

/** 本地文件上传到远端时使用的权限：Windows 没有 POSIX 权限位，统一按 0644 处理 */
function localUploadMode(st) {
  if (process.platform === 'win32') return 0o644;
  return (st && st.mode ? (st.mode & 0o777) : 0) || 0o644;
}

function sftpOpen(sftp, p, flags, mode) {
  return new Promise(function (resolve, reject) {
    try {
      sftp.open(p, flags, mode, function (err, handle) {
        if (err) reject(err); else resolve(handle);
      });
    } catch (e) {
      reject(e);
    }
  });
}

function sftpCloseStrict(sftp, handle) {
  return new Promise(function (resolve, reject) {
    try {
      sftp.close(handle, function (err) {
        if (err) reject(err); else resolve();
      });
    } catch (e) {
      reject(e);
    }
  });
}

function sftpCloseQuiet(sftp, handle) {
  if (!handle) return Promise.resolve();
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; resolve(); }
    }, 1500);
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    }
    try {
      sftp.close(handle, finish);
    } catch (e) {
      finish();
    }
  });
}

async function readLocalChunk(handle, position, length) {
  var buf = Buffer.allocUnsafe(length);
  var filled = 0;
  while (filled < length) {
    var res = await handle.read(buf, filled, length - filled, position + filled);
    if (!res.bytesRead) break;
    filled += res.bytesRead;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}

async function writeLocalAt(handle, buffer, length, position) {
  var written = 0;
  while (written < length) {
    var res = await handle.write(buffer, written, length - written, position + written);
    if (!res.bytesWritten) throw new Error('写入本地文件失败');
    written += res.bytesWritten;
  }
}

/** 分批并发执行，每批最多 limit 个任务，用于批量探测远端路径 */
async function runBatches(items, limit, worker) {
  for (var i = 0; i < items.length; i += limit) {
    var batch = items.slice(i, i + limit);
    await Promise.all(batch.map(worker));
  }
}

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
      _ensuredDirs: null,
      _dirPending: null,
      _uploadProbeCache: null,
      _chunkConcurrency: SFTP_CHUNK_CONCURRENCY_SMALL,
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
      job._ensuredDirs = new Set();
      job._dirPending = new Map();
      job._uploadProbeCache = new Map();
      job.doneBytes = 0;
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
      job._chunkConcurrency = job.filesTotal <= 2 ? SFTP_CHUNK_CONCURRENCY_LARGE : SFTP_CHUNK_CONCURRENCY_SMALL;
      job.status = 'running';
      job._phase = 'running';
      job._speedStart = nowMs();
      job._speedTime = job._speedStart;
      this._forceEmit(job);

      // 先创建目录，再并发传输文件，避免文件写入时父目录尚未就绪
      for (var d = 0; d < entries.length; d++) {
        var de = entries[d];
        if (de.kind !== 'dir') continue;
        throwIfCanceled(job);
        job.currentFile = de.displayName || pu.rbasename(de.dst);
        this._throttleEmit(job);
        await this._execDir(job, de);
      }
      await this._runFiles(job, entries.filter(function (e) { return e.kind === 'file'; }));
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
      try { if (s && typeof s.destroy === 'function') s.destroy(); } catch (e) {}
    });
  }

  _removeActiveStream(job, controller) {
    if (!controller || !Array.isArray(job._activeStreams)) return;
    var idx = job._activeStreams.indexOf(controller);
    if (idx >= 0) job._activeStreams.splice(idx, 1);
  }

  async _runFiles(job, files) {
    if (!files.length) return;
    var self = this;
    var next = 0;
    var failed = false;
    var firstErr = null;
    var workerCount = Math.min(SFTP_FILE_CONCURRENCY, files.length);
    var workers = [];
    for (var w = 0; w < workerCount; w++) {
      workers.push((async function () {
        while (true) {
          if (failed) return;
          throwIfCanceled(job);
          var idx = next++;
          if (idx >= files.length) return;
          var entry = files[idx];
          job.currentFile = entry.displayName || path.basename(entry.dst);
          self._throttleEmit(job);
          try {
            await self._execFile(job, entry);
            job.filesDone++;
            self._throttleEmit(job);
          } catch (err) {
            if (!failed) {
              failed = true;
              firstErr = err;
              self._destroyStreams(job);
            }
            throw err;
          }
        }
      })());
    }
    var results = await Promise.allSettled(workers);
    if (failed) throw firstErr;
    throwIfCanceled(job);
    for (var i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected') throw results[i].reason;
    }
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

  /** 并行预取一批目标路径的远端 lstat，后续仍按顺序处理冲突询问 */
  async _prefetchUploadProbes(job, sftp, paths) {
    if (!paths || !paths.length) return;
    var self = this;
    var cache = job._uploadProbeCache;
    var pending = [];
    for (var i = 0; i < paths.length; i++) {
      if (!cache.has(paths[i])) pending.push(paths[i]);
    }
    for (var start = 0; start < pending.length; start += SCAN_PROBE_CONCURRENCY) {
      throwIfCanceled(job);
      var batch = pending.slice(start, start + SCAN_PROBE_CONCURRENCY);
      batch.forEach(function (p) {
        cache.set(p, self._probeUpload(job, sftp, p));
      });
      await Promise.all(batch.map(function (p) {
        return cache.get(p).catch(function () {});
      }));
    }
  }

  async _probeUploadCached(job, sftp, p) {
    if (job._uploadProbeCache && job._uploadProbeCache.has(p)) {
      return await job._uploadProbeCache.get(p);
    }
    return await this._probeUpload(job, sftp, p);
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
      ? await this._probeUploadCached(job, sftp, proposed)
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
        ? await this._probeUploadCached(job, sftp, candidate)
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
    var staged = [];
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
      if (st.isDirectory() || st.isFile()) {
        staged.push({ src: src, proposed: proposed, st: st, isDir: st.isDirectory() });
      } else {
        job.skippedSymlinks++;
      }
    }
    await this._prefetchUploadProbes(job, sftp, staged.map(function (x) { return x.proposed; }));
    for (var j = 0; j < staged.length; j++) {
      throwIfCanceled(job);
      var it = staged[j];
      if (it.isDir) {
        await this._scanUploadDir(job, sftp, it.src, it.proposed, entries);
      } else {
        await this._scanUploadFile(job, sftp, it.src, it.proposed, it.st, entries);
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
    var staged = [];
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
      if (st.isDirectory() || st.isFile()) {
        staged.push({ src: srcPath, dst: dstPath, st: st, isDir: st.isDirectory() });
      } else {
        job.skippedSymlinks++;
      }
    }
    await this._prefetchUploadProbes(job, sftp, staged.map(function (x) { return x.dst; }));
    for (var j = 0; j < staged.length; j++) {
      throwIfCanceled(job);
      var child = staged[j];
      if (child.isDir) {
        await this._scanUploadDir(job, sftp, child.src, child.dst, entries);
      } else {
        await this._scanUploadFile(job, sftp, child.src, child.dst, child.st, entries, true);
      }
    }
  }

  async _scanUploadFile(job, sftp, src, proposed, st, entries, nested) {
    var res = await this._resolveTarget(job, sftp, proposed, false, 'file');
    if (res.skip) return;
    this._reserve(job, res.dest);
    entries.push({
      kind: 'file', src: src, dst: res.dest, size: Number(st.size) || 0,
      mtime: st.mtimeMs || Date.now(), mode: localUploadMode(st),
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
    var infos = new Map();
    await runBatches(list.entries, SCAN_PROBE_CONCURRENCY, async function (item) {
      if (isCanceled(job)) return;
      var childPath = pu.rjoin(srcDir, item.name);
      try {
        infos.set(childPath, { st: await ops.lstat(sftp, childPath) });
      } catch (e) {
        infos.set(childPath, { error: e });
      }
    });
    for (var i = 0; i < list.entries.length; i++) {
      throwIfCanceled(job);
      var item = list.entries[i];
      var childSrc = pu.rjoin(srcDir, item.name);
      var childName = pu.safeLocalName(item.name, process.platform === 'win32');
      var childDst = path.join(destDir, childName);
      var info = infos.get(childSrc);
      if (!info) continue;
      if (info.error) {
        if (info.error.code === 'SFTP_NOT_FOUND') continue;
        throw info.error;
      }
      var st = info.st;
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
      await this._ensureRemoteDir(job, sftp, entry.dst);
    } else {
      if (entry.replace) {
        try { await fsp.rm(entry.dst, { recursive: true, force: true }); } catch (e) { throw localFs.localError(e, '替换本地目标'); }
      }
      await localFs.ensureLocalDir(entry.dst);
    }
  }

  /** 缓存已确认存在的远端目录，避免每个文件重复逐级 lstat */
  async _ensureRemoteDir(job, sftp, dirPath) {
    var p = dirPath || '';
    if (!p || p === '/' || p === '.') return;
    if (!job._ensuredDirs) job._ensuredDirs = new Set();
    if (!job._dirPending) job._dirPending = new Map();
    if (job._ensuredDirs.has(p)) return;
    var pending = job._dirPending.get(p);
    if (pending) return pending;
    var self = this;
    var task = (async function () {
      var parent = path.posix.dirname(p);
      if (parent && parent !== p && parent !== '.') await self._ensureRemoteDir(job, sftp, parent);
      throwIfCanceled(job);
      try {
        var st = await ops.lstat(sftp, p);
        if (!st.isDir) throw new AppError('SFTP_NOT_DIR', '路径不是目录: ' + p);
      } catch (e) {
        if (e.code !== 'SFTP_NOT_FOUND') throw e;
        try {
          await ops.mkdir(sftp, p, 0o755);
        } catch (e2) {
          try {
            var st2 = await ops.lstat(sftp, p);
            if (st2.isDir) { job._ensuredDirs.add(p); return; }
          } catch (e3) {}
          throw e2;
        }
      }
      job._ensuredDirs.add(p);
    })();
    var tracked = task.then(function (v) {
      job._dirPending.delete(p);
      return v;
    }, function (err) {
      job._dirPending.delete(p);
      throw err;
    });
    job._dirPending.set(p, tracked);
    return tracked;
  }

  async _execFile(job, entry) {
    throwIfCanceled(job);
    var fileState = { bytes: 0 };
    job._fileState = fileState;
    if (job.type === 'upload') {
      await this._uploadOne(job, entry, fileState);
    } else {
      await this._downloadOne(job, entry, fileState);
    }
  }

  async _uploadOne(job, entry, fileState) {
    var sftp = job._sftp;
    var dst = entry.dst;
    var parent = path.posix.dirname(dst);
    throwIfCanceled(job);
    await this._ensureRemoteDir(job, sftp, parent);
    throwIfCanceled(job);
    if (entry.replace) {
      try { await ops.removeRecursive(sftp, dst, function () { return isCanceled(job); }); } catch (e) {
        if (e.code !== 'SFTP_NOT_FOUND') throw e;
      }
    }
    var tmp = pu.rjoin(parent, '.hterm-part-' + pu.safeTempSuffix());
    var localHandle = null;
    var remoteHandle = null;
    var controller = null;
    try {
      localHandle = await fsp.open(entry.src, 'r');
      var st = await localHandle.stat();
      if (!st.isFile()) throw new Error('源文件不是普通文件');
      throwIfCanceled(job);
      remoteHandle = await sftpOpen(sftp, tmp, 'w', entry.mode || 0o644);
      throwIfCanceled(job);
      controller = { destroy: function () {} };
      job._activeStreams.push(controller);
      await this._copyLocalToRemote(job, localHandle, sftp, remoteHandle, Number(st.size) || 0, fileState, controller);
      this._removeActiveStream(job, controller);
      controller = null;
      throwIfCanceled(job);
      await sftpCloseStrict(sftp, remoteHandle);
      remoteHandle = null;
      await localHandle.close();
      localHandle = null;
      await this._replaceRenameRemote(sftp, tmp, dst);
      await ops.setstat(sftp, dst, entry.mode || 0o644, entry.mtime);
    } catch (e) {
      if (controller) { this._removeActiveStream(job, controller); controller = null; }
      if (remoteHandle) { await sftpCloseQuiet(sftp, remoteHandle); remoteHandle = null; }
      if (localHandle) { try { await localHandle.close(); } catch (err) {} localHandle = null; }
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
    throwIfCanceled(job);
    await fs.promises.mkdir(path.dirname(dst), { recursive: true }).catch(function (e) {
      throw localFs.localError(e, '创建本地目录');
    });
    if (entry.replace) {
      try { await fsp.rm(dst, { recursive: true, force: true }); } catch (e) { throw localFs.localError(e, '替换本地目标'); }
    }
    var tmp = path.join(path.dirname(dst), '.hterm-part-' + pu.safeTempSuffix());
    var localHandle = null;
    var remoteHandle = null;
    var controller = null;
    try {
      remoteHandle = await sftpOpen(sftp, entry.src, 'r');
      throwIfCanceled(job);
      localHandle = await fsp.open(tmp, 'w', entry.mode || 0o644);
      throwIfCanceled(job);
      controller = { destroy: function () {} };
      job._activeStreams.push(controller);
      await this._copyRemoteToLocal(job, sftp, remoteHandle, localHandle, Number(entry.size) || 0, fileState, controller);
      this._removeActiveStream(job, controller);
      controller = null;
      throwIfCanceled(job);
      await localHandle.close();
      localHandle = null;
      await sftpCloseStrict(sftp, remoteHandle);
      remoteHandle = null;
      try {
        await fsp.rename(tmp, dst);
      } catch (e) {
        try { await fsp.unlink(dst); } catch (e2) {}
        await fsp.rename(tmp, dst);
      }
      try { await fsp.chmod(dst, entry.mode & 0o777); } catch (e) {}
      try { await fsp.utimes(dst, new Date(entry.mtime), new Date(entry.mtime)); } catch (e) {}
    } catch (e) {
      if (controller) { this._removeActiveStream(job, controller); controller = null; }
      if (localHandle) { try { await localHandle.close(); } catch (err) {} localHandle = null; }
      if (remoteHandle) { await sftpCloseQuiet(sftp, remoteHandle); remoteHandle = null; }
      try { await fsp.unlink(tmp); } catch (err) {}
      if (isCanceled(job)) throw new AppError('CANCELED', '传输已取消');
      throw new AppError('TRANSFER_FAILED', '下载失败 (' + pu.rbasename(entry.src) + '): ' + (e.message || e));
    }
  }

  _copyLocalToRemote(job, localHandle, sftp, remoteHandle, fileSize, fileState, controller) {
    var self = this;
    var limit = job._chunkConcurrency || SFTP_CHUNK_CONCURRENCY_SMALL;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var aborted = false;
      var inflight = 0;
      var nextOffset = 0;
      var eof = false;
      function finish(err) {
        if (settled) return;
        settled = true;
        if (err) reject(err); else resolve();
      }
      controller.destroy = function () {
        if (aborted) return;
        aborted = true;
        finish(new AppError('CANCELED', '传输已取消'));
      };
      function schedule() {
        if (settled || aborted) return;
        if (isCanceled(job)) {
          aborted = true;
          finish(new AppError('CANCELED', '传输已取消'));
          return;
        }
        if (eof && inflight === 0) { finish(); return; }
        while (!eof && inflight < limit && nextOffset < fileSize) {
          var offset = nextOffset;
          var length = Math.min(SFTP_CHUNK_SIZE, fileSize - offset);
          nextOffset += length;
          inflight++;
          (function (start, len) {
            readLocalChunk(localHandle, start, len).then(function (chunk) {
              if (settled || aborted) return;
              if (!chunk.length) {
                eof = true;
                inflight--;
                schedule();
                return;
              }
              try {
                sftp.write(remoteHandle, chunk, 0, chunk.length, start, function (err) {
                  if (settled || aborted) return;
                  if (err) { inflight--; finish(err); return; }
                  inflight--;
                  self._advanceProgress(job, fileState, chunk.length);
                  schedule();
                });
              } catch (writeErr) {
                inflight--;
                finish(writeErr);
              }
            }, function (err) {
              if (settled || aborted) return;
              inflight--;
              finish(err);
            });
          })(offset, length);
        }
        if (nextOffset >= fileSize && inflight === 0 && !eof) finish();
      }
      if (fileSize <= 0) { finish(); return; }
      schedule();
    });
  }

  _copyRemoteToLocal(job, sftp, remoteHandle, localHandle, fileSize, fileState, controller) {
    var self = this;
    var limit = job._chunkConcurrency || SFTP_CHUNK_CONCURRENCY_SMALL;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var aborted = false;
      var inflight = 0;
      var nextOffset = 0;
      var eof = false;
      function finish(err) {
        if (settled) return;
        settled = true;
        if (err) reject(err); else resolve();
      }
      controller.destroy = function () {
        if (aborted) return;
        aborted = true;
        finish(new AppError('CANCELED', '传输已取消'));
      };
      function startChunk(offset, length) {
        var buf = Buffer.allocUnsafe(length);
        inflight++;
        function request(filled) {
          if (settled || aborted) return;
          try {
            sftp.read(remoteHandle, buf, filled, length - filled, offset + filled, function (err, bytesRead) {
              if (settled || aborted) return;
              if (err) { inflight--; finish(err); return; }
              var n = Number(bytesRead) || 0;
              filled += n;
              if (n > 0 && filled < length) { request(filled); return; }
              if (filled === 0) {
                eof = true;
                inflight--;
                schedule();
                return;
              }
              writeLocalAt(localHandle, buf, filled, offset).then(function () {
                if (settled || aborted) return;
                inflight--;
                self._advanceProgress(job, fileState, filled);
                schedule();
              }, function (werr) {
                if (settled || aborted) return;
                inflight--;
                finish(werr);
              });
            });
          } catch (e) {
            inflight--;
            finish(e);
          }
        }
        request(0);
      }
      function schedule() {
        if (settled || aborted) return;
        if (isCanceled(job)) {
          aborted = true;
          finish(new AppError('CANCELED', '传输已取消'));
          return;
        }
        if (eof && inflight === 0) { finish(); return; }
        while (!eof && inflight < limit && nextOffset < fileSize) {
          var offset = nextOffset;
          var length = Math.min(SFTP_CHUNK_SIZE, fileSize - offset);
          nextOffset += length;
          startChunk(offset, length);
        }
        if (nextOffset >= fileSize && inflight === 0 && !eof) finish();
      }
      if (fileSize <= 0) { finish(); return; }
      schedule();
    });
  }

  _advanceProgress(job, fileState, bytes) {
    if (!bytes) return;
    fileState.bytes += bytes;
    job.doneBytes = Math.min(job.totalBytes, job.doneBytes + bytes);
    this._updateSpeed(job);
    this._throttleEmit(job);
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
