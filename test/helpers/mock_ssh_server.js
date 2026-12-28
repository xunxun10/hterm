'use strict';

/**
 * 测试用内存/临时目录 SSH + SFTP 服务：
 * - 密码认证 tester / secret
 * - 交互式 shell（按 Enter 后回显整行并换行，收到 exit 退出）
 * - SFTP 子系统映射到本地临时根目录，支持文件/目录全部常用操作
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Server, utils: { sftp: { OPEN_MODE, STATUS_CODE, flagsToString } } } = require('ssh2');

const HOME = '/home/tester';

function makeHostKey() {
  var pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }
  });
  return pair.privateKey;
}

function attrsOf(st) {
  return {
    mode: st.mode, uid: 0, gid: 0, size: st.size,
    atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000)
  };
}

function longnameOf(name, st) {
  var type = st.isDirectory() ? 'd' : (st.isSymbolicLink() ? 'l' : '-');
  return type + 'rwxr-xr-x 1 tester tester ' + st.size + ' ' + new Date(st.mtimeMs).toISOString() + ' ' + name;
}

class MockSshServer {
  constructor(opts) {
    opts = opts || {};
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-mock-ssh-'));
    this.home = path.join(this.root, 'home', 'tester');
    fs.mkdirSync(this.home, { recursive: true });
    this.username = opts.username || 'tester';
    this.password = opts.password || 'secret';
    this.hostKey = opts.hostKey || makeHostKey();
    this.server = null;
    this.port = opts.port || 0;
    this.clients = new Set();
    this.shells = [];
    this.ptyInfos = [];
    this.commands = [];
    this.execCommands = [];
    this.mkdirs = [];
    this.setstats = [];
    this.x11Requests = [];
    this.rejectX11 = !!opts.rejectX11;
    this.tcpipForwards = 0;
    this.execHandler = opts.execHandler || null;
  }

  start() {
    var self = this;
    return new Promise(function (resolve, reject) {
      self.server = new Server({ hostKeys: [self.hostKey] }, function (client) {
        self.clients.add(client);
        // 客户端拒绝主机密钥时会触发 KEY_EXCHANGE_FAILED，这是测试预期行为
        client.on('error', function () {});
        client.on('close', function () { self.clients.delete(client); });
        client.on('authentication', function (ctx) {
          if (ctx.username !== self.username) return ctx.reject();
          if (ctx.method === 'password' && ctx.password === self.password) return ctx.accept();
          if (ctx.method === 'publickey') return ctx.accept();
          return ctx.reject(['password', 'publickey']);
        });
        client.on('ready', function () {
          // 支持 direct-tcpip 转发（供嵌套 SSH 目标测试使用）
          client.on('tcpip', function (accept, reject, info) {
            var stream;
            try { stream = accept(); } catch (e) { return; }
            self.tcpipForwards++;
            var destPort = parseInt(info && info.destPort, 10) || 0;
            var destHost = (info && info.destIP) || '127.0.0.1';
            var sock = net.connect(destPort, destHost);
            sock.on('connect', function () {
              try { stream.pipe(sock); sock.pipe(stream); } catch (e) {}
            });
            sock.on('error', function () {
              try { stream.close(); } catch (e) {}
            });
            stream.on('error', function () {
              try { sock.destroy(); } catch (e) {}
            });
            stream.on('close', function () {
              try { sock.destroy(); } catch (e) {}
            });
          });
          client.on('session', function (accept) {
            var session = accept();
            var ptyInfo = null;
            session.on('pty', function (accept, reject, info) { ptyInfo = info; self.ptyInfos.push(info); if (accept) accept(); });
            session.on('window-change', function (accept) { if (accept) accept(); });
            session.on('x11', function (accept, reject, info) {
              self.x11Requests.push(info || {});
              if (self.rejectX11) {
                if (typeof reject === 'function') reject();
              } else if (typeof accept === 'function') {
                accept();
              }
            });
            session.on('exec', function (accept, reject, info) {
              if (typeof accept !== 'function') return;
              var stream = accept();
              var command = info && info.command ? String(info.command) : '';
              self.execCommands.push(command);
              if (typeof self.execHandler === 'function') {
                try {
                  self.execHandler(command, stream, self);
                } catch (e) {
                  try { stream.exit(1); stream.end(); } catch (e2) {}
                }
              } else {
                try { stream.exit(0); stream.end(); } catch (e) {}
              }
            });
            session.on('shell', function (accept) {
              var stream = accept();
              self.shells.push(stream);
              var lineBuf = '';
              var lastWasCR = false;
              stream.write('welcome to mock ssh\r\n');
              stream.on('end', function () {
                // 客户端主动关闭终端（EOF）时结束 shell
                try { stream.exit(0); } catch (e) {}
                try { stream.end(); } catch (e) {}
              });
              stream.on('data', function (chunk) {
                var s = chunk.toString('utf8');
                self.commands.push(s);
                for (var i = 0; i < s.length; i++) {
                  var ch = s.charAt(i);
                  if (ch === '\n' && lastWasCR) { lastWasCR = false; continue; }
                  lastWasCR = false;
                  if (ch === '\r' || ch === '\n') {
                    lastWasCR = ch === '\r';
                    var line = lineBuf;
                    lineBuf = '';
                    // 按 Enter 后回显整行并换行
                    stream.write(line + '\r\n');
                    if (line.trim() === 'exit') {
                      stream.write('bye\r\n');
                      stream.exit(7);
                      stream.end();
                      return;
                    }
                  } else if (ch === '\x7f' || ch === '\b') {
                    lineBuf = lineBuf.slice(0, -1);
                  } else if (ch >= ' ') {
                    lineBuf += ch;
                  }
                }
              });
            });
            session.on('sftp', function (accept) {
              if (!accept) return;
              self._serveSftp(accept());
            });
          });
        });
      });
      self.server.on('error', reject);
      self.server.listen(self.port, '127.0.0.1', function () {
        self.port = self.server.address().port;
        resolve(self.port);
      });
    });
  }

  _serveSftp(sftp) {
    var self = this;
    var handles = new Map();
    var nextHandle = 1;
    function newHandle(obj) {
      var id = nextHandle++;
      handles.set(id, obj);
      var b = Buffer.alloc(4);
      b.writeUInt32BE(id, 0);
      return b;
    }
    function getHandle(b) {
      if (!b || b.length !== 4) return null;
      return handles.get(b.readUInt32BE(0)) || null;
    }
    function closeHandle(b) {
      if (!b || b.length !== 4) return;
      var h = handles.get(b.readUInt32BE(0));
      if (h && h.fd !== undefined) { try { fs.closeSync(h.fd); } catch (e) {} }
      handles.delete(b.readUInt32BE(0));
    }
    function resolveRemote(p) {
      var s = String(p || '.');
      if (s === '.' || s === '' || s === './' || s === '~') return HOME;
      if (s.charAt(0) !== '/') s = path.posix.join(HOME, s);
      return path.posix.normalize(s);
    }
    function toLocal(remote) {
      var r = resolveRemote(remote);
      return path.join(self.root, r.slice(1).split('/').join(path.sep));
    }
    function fail(reqid, err) {
      sftp.status(reqid, err && err.code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
    }

    sftp.on('REALPATH', function (reqid, p) {
      var r = resolveRemote(p);
      sftp.name(reqid, [{ filename: r, longname: r, attrs: {} }]);
    });
    sftp.on('OPEN', function (reqid, filename, flags, attrs) {
      var local = toLocal(filename);
      try {
        var modeStr = flagsToString(flags);
        var mode = (attrs && attrs.mode) ? attrs.mode : 0o644;
        var fd = fs.openSync(local, modeStr, mode);
        sftp.handle(reqid, newHandle({ type: 'file', fd: fd, path: local }));
      } catch (e) { fail(reqid, e); }
    });
    sftp.on('READ', function (reqid, handle, offset, length) {
      var h = getHandle(handle);
      if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE);
      try {
        var buf = Buffer.alloc(Math.min(length, 32768));
        var n = fs.readSync(h.fd, buf, 0, buf.length, offset);
        if (n === 0) sftp.status(reqid, STATUS_CODE.EOF);
        else sftp.data(reqid, buf.subarray(0, n));
      } catch (e) { sftp.status(reqid, STATUS_CODE.FAILURE); }
    });
    sftp.on('WRITE', function (reqid, handle, offset, data) {
      var h = getHandle(handle);
      if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE);
      var delay = self.writeDelayMs || 0;
      var doWrite = function () {
        try {
          var written = 0;
          while (written < data.length) {
            written += fs.writeSync(h.fd, data, written, data.length - written, offset + written);
          }
          sftp.status(reqid, STATUS_CODE.OK);
        } catch (e) { sftp.status(reqid, STATUS_CODE.FAILURE); }
      };
      if (delay > 0) setTimeout(doWrite, delay); else doWrite();
    });
    sftp.on('CLOSE', function (reqid, handle) {
      closeHandle(handle);
      sftp.status(reqid, STATUS_CODE.OK);
    });
    sftp.on('FSTAT', function (reqid, handle) {
      var h = getHandle(handle);
      if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE);
      try { sftp.attrs(reqid, attrsOf(fs.fstatSync(h.fd))); } catch (e) { sftp.status(reqid, STATUS_CODE.FAILURE); }
    });
    sftp.on('STAT', function (reqid, p) {
      try { sftp.attrs(reqid, attrsOf(fs.statSync(toLocal(p)))); } catch (e) { fail(reqid, e); }
    });
    sftp.on('LSTAT', function (reqid, p) {
      try { sftp.attrs(reqid, attrsOf(fs.lstatSync(toLocal(p)))); } catch (e) { fail(reqid, e); }
    });
    sftp.on('OPENDIR', function (reqid, p) {
      try {
        var local = toLocal(p);
        var names = fs.readdirSync(local);
        sftp.handle(reqid, newHandle({ type: 'dir', path: local, names: names, sent: false }));
      } catch (e) { fail(reqid, e); }
    });
    sftp.on('READDIR', function (reqid, handle) {
      var h = getHandle(handle);
      if (!h || h.sent) return sftp.status(reqid, STATUS_CODE.EOF);
      h.sent = true;
      try {
        var list = h.names.map(function (name) {
          var st = fs.lstatSync(path.join(h.path, name));
          return { filename: name, longname: longnameOf(name, st), attrs: attrsOf(st) };
        });
        if (!list.length) sftp.status(reqid, STATUS_CODE.EOF);
        else sftp.name(reqid, list);
      } catch (e) { sftp.status(reqid, STATUS_CODE.FAILURE); }
    });
    sftp.on('MKDIR', function (reqid, p, attrs) {
      try {
        self.mkdirs.push({ path: p, attrs: Object.assign({}, attrs || {}) });
        fs.mkdirSync(toLocal(p));
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (e) { fail(reqid, e); }
    });
    sftp.on('RMDIR', function (reqid, p) {
      try { fs.rmdirSync(toLocal(p)); sftp.status(reqid, STATUS_CODE.OK); } catch (e) { fail(reqid, e); }
    });
    sftp.on('REMOVE', function (reqid, p) {
      try { fs.unlinkSync(toLocal(p)); sftp.status(reqid, STATUS_CODE.OK); } catch (e) { fail(reqid, e); }
    });
    sftp.on('RENAME', function (reqid, oldPath, newPath) {
      try { fs.renameSync(toLocal(oldPath), toLocal(newPath)); sftp.status(reqid, STATUS_CODE.OK); } catch (e) { fail(reqid, e); }
    });
    sftp.on('SETSTAT', function (reqid, p, attrs) {
      try {
        self.setstats.push({ path: p, attrs: Object.assign({}, attrs) });
        if (attrs.mode !== undefined) fs.chmodSync(toLocal(p), attrs.mode & 0o777);
        if (attrs.mtime !== undefined) {
          var t = new Date(attrs.mtime * 1000);
          fs.utimesSync(toLocal(p), t, t);
        }
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (e) { sftp.status(reqid, STATUS_CODE.FAILURE); }
    });
    sftp.on('FSETSTAT', function (reqid, handle, attrs) {
      var h = getHandle(handle);
      if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE);
      try {
        if (attrs.mode !== undefined) fs.fchmodSync(h.fd, attrs.mode & 0o777);
        if (attrs.mtime !== undefined) {
          var t = new Date(attrs.mtime * 1000);
          fs.futimesSync(h.fd, t, t);
        }
        sftp.status(reqid, STATUS_CODE.OK);
      } catch (e) { sftp.status(reqid, STATUS_CODE.FAILURE); }
    });
  }

  close() {
    var self = this;
    return new Promise(function (resolve) {
      try { self.clients.forEach(function (c) { try { c.end(); } catch (e) {} }); } catch (e) {}
      if (!self.server) { resolve(); return; }
      self.server.close(function () {
        try { fs.rmSync(self.root, { recursive: true, force: true }); } catch (e) {}
        resolve();
      });
    });
  }
}

module.exports = { MockSshServer, makeHostKey, HOME };
