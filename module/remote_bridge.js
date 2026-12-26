'use strict';

const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { AppError } = require('../util/errors');

function closeQuietly(target) {
  if (!target) return;
  try { target.destroy ? target.destroy() : target.close(); } catch (e) {}
}

/**
 * 本机 127.0.0.1 上的 VNC WebSocket ↔ TCP 桥：
 * - 每个会话监听随机端口与随机路径（token），只接受该路径的一次 WebSocket 连接
 * - WebSocket 与 VNC TCP 之间双向转发原始字节
 * - 关闭会话时同步释放 WebSocket、TCP、HTTP 服务
 */
class RemoteBridgeManager {
  constructor() {
    this.sessions = new Map();
  }

  async openVnc(options) {
    options = options || {};
    var host = String(options.host || '').trim();
    var port = parseInt(options.port, 10) || 5900;
    var timeoutMs = parseInt(options.timeoutMs, 10) || 12000;
    if (!host) throw new AppError('INVALID_ARGUMENT', '缺少 VNC 主机地址');
    if (port < 1 || port > 65535) throw new AppError('INVALID_ARGUMENT', 'VNC 端口无效');

    var tcp;
    try {
      tcp = await new Promise(function (resolve, reject) {
        var socket = net.createConnection({ host: host, port: port });
        var settled = false;
        var timer = setTimeout(function () {
          if (settled) return;
          settled = true;
          try { socket.destroy(); } catch (e) {}
          reject(new AppError('VNC_CONNECT_FAILED', '连接 VNC 服务器超时：' + host + ':' + port));
        }, timeoutMs);
        socket.once('connect', function () {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.setTimeout(0);
          resolve(socket);
        });
        socket.once('error', function (err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          var msg = (err && err.message) || String(err);
          reject(new AppError('VNC_CONNECT_FAILED', '无法连接 VNC 服务器 ' + host + ':' + port + '：' + msg));
        });
      });
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('VNC_CONNECT_FAILED', '无法连接 VNC 服务器 ' + host + ':' + port);
    }

    var sessionId = crypto.randomUUID();
    var token = crypto.randomBytes(24).toString('hex');
    var session = {
      id: sessionId,
      kind: 'vnc',
      host: host,
      port: port,
      token: token,
      tcp: tcp,
      ws: null,
      wss: null,
      server: null,
      closed: false,
      close: null
    };
    var self = this;

    // 按需加载 ws，避免未使用 VNC/RDP 时启动阶段加载
    var WebSocketServer = require('ws').WebSocketServer;
    var wss = new WebSocketServer({
      noServer: true,
      handleProtocols: function (protocols) {
        if (protocols && typeof protocols.has === 'function' && protocols.has('binary')) return 'binary';
        return false;
      }
    });
    var server = http.createServer(function (req, res) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    });

    session.close = function () {
      if (session.closed) return;
      session.closed = true;
      self.sessions.delete(sessionId);
      try {
        if (session.ws) session.ws.terminate ? session.ws.terminate() : session.ws.close();
      } catch (e) {}
      if (session.ws) {
        try { session.ws.removeAllListeners(); } catch (e) {}
      }
      closeQuietly(session.tcp);
      try { wss.close(); } catch (e) {}
      try { server.close(); } catch (e) {}
    };

    // 在 WebSocket 建立前也持续监听 TCP 关闭/错误，避免服务器提前断开时会话残留
    function onTcpGone(code, reason) {
      if (session.closed) return;
      try { if (session.ws && session.ws.readyState === 1) session.ws.close(code, reason); } catch (e) {}
      session.close();
    }
    tcp.on('close', function () { onTcpGone(1000, 'tcp closed'); });
    tcp.on('error', function () { onTcpGone(1011, 'tcp error'); });

    server.on('upgrade', function (req, socket, head) {
      var pathname = '';
      try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch (e) {}
      if (pathname !== '/' + token || session.closed || session.ws) {
        try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch (e) {}
        try { socket.destroy(); } catch (e) {}
        return;
      }
      wss.handleUpgrade(req, socket, head, function (ws) {
        if (session.closed || session.ws) {
          try { ws.close(); } catch (e) {}
          return;
        }
        session.ws = ws;
        var closed = false;
        function teardown() {
          if (closed) return;
          closed = true;
          session.close();
        }
        ws.on('message', function (data) {
          if (session.closed || session.tcp.destroyed) return;
          try { session.tcp.write(Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch (e) { teardown(); }
        });
        ws.on('close', teardown);
        ws.on('error', teardown);
        tcp.on('data', function (data) {
          if (session.closed || ws.readyState !== 1) return;
          try { ws.send(data); } catch (e) { teardown(); }
        });
      });
    });

    await new Promise(function (resolve, reject) {
      server.once('error', function (err) {
        session.close();
        reject(new AppError('VNC_BRIDGE_FAILED', '启动本机 VNC 转发失败：' + ((err && err.message) || err)));
      });
      server.listen(0, '127.0.0.1', function () {
        resolve();
      });
    });

    if (session.closed) throw new AppError('VNC_BRIDGE_FAILED', '启动本机 VNC 转发失败');
    session.server = server;
    session.wss = wss;
    var addr = server.address();
    session.wsUrl = 'ws://127.0.0.1:' + addr.port + '/' + token;
    this.sessions.set(sessionId, session);
    return {
      sessionId: sessionId,
      wsUrl: session.wsUrl,
      host: host,
      port: port
    };
  }

  closeSession(sessionId) {
    var session = this.sessions.get(String(sessionId || ''));
    if (!session) return false;
    session.close();
    return true;
  }

  closeAll() {
    var ids = Array.from(this.sessions.keys());
    ids.forEach(function (id) {
      var s = this.sessions.get(id);
      if (s) s.close();
    }, this);
  }
}

module.exports = { RemoteBridgeManager };
