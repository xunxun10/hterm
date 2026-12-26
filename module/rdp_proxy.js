'use strict';

const net = require('net');
const tls = require('tls');
const http = require('http');
const crypto = require('crypto');
const { AppError } = require('../util/errors');
const MyLog = require('../util/my_log');
const { normalizeFingerprint } = require('./rdp_trust');

// ==================== RDCleanPath ASN.1 DER ====================

const VERSION_1 = 3390; // 3389 + 1
const TAG_SEQUENCE = 0x30;
const TAG_INTEGER = 0x02;
const TAG_OCTET_STRING = 0x04;
const TAG_UTF8STRING = 0x0c;
const TAG_CTX = function (n) { return 0xa0 + n; };

const ERROR_GENERAL = 1;
const ERROR_NEGOTIATION = 2;
const ERROR_TARGET_UNREACHABLE = 103;
const ERROR_DNS_RESOLUTION_FAILED = 104;
const ERROR_TLS_HANDSHAKE_FAILED = 105;

function derEncodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  var bytes = [];
  var temp = length;
  while (temp > 0) {
    bytes.unshift(temp & 0xff);
    temp >>= 8;
  }
  return Buffer.from([0x80 | bytes.length].concat(bytes));
}

function derWrap(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derEncodeLength(content.length), content]);
}

function derEncodeInteger(value) {
  if (value === 0) return derWrap(TAG_INTEGER, Buffer.from([0]));
  var bytes = [];
  var temp = value;
  while (temp > 0) {
    bytes.unshift(temp & 0xff);
    temp = Math.floor(temp / 256);
  }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return derWrap(TAG_INTEGER, Buffer.from(bytes));
}

function derEncodeUtf8String(str) {
  return derWrap(TAG_UTF8STRING, Buffer.from(String(str), 'utf8'));
}

function derEncodeOctetString(buf) {
  return derWrap(TAG_OCTET_STRING, buf);
}

function derWrapContext(tagNum, content) {
  return derWrap(TAG_CTX(tagNum), content);
}

function derDecodeLength(buf, offset) {
  if (offset >= buf.length) throw new Error('DER 数据不完整');
  var first = buf[offset];
  if (first < 0x80) return { length: first, bytesRead: 1 };
  var numBytes = first & 0x7f;
  if (numBytes <= 0 || offset + 1 + numBytes > buf.length) throw new Error('DER 长度字段无效');
  var length = 0;
  for (var i = 0; i < numBytes; i++) length = length * 256 + buf[offset + 1 + i];
  return { length: length, bytesRead: 1 + numBytes };
}

function derDecodeTLV(buf, offset) {
  if (offset >= buf.length) throw new Error('DER 数据不完整');
  var tag = buf[offset];
  var lenInfo = derDecodeLength(buf, offset + 1);
  var headerLen = 1 + lenInfo.bytesRead;
  var end = offset + headerLen + lenInfo.length;
  if (end > buf.length) throw new Error('DER 数据长度不足');
  return { tag: tag, value: buf.slice(offset + headerLen, end), totalLength: headerLen + lenInfo.length };
}

function derDecodeChildren(buf) {
  var children = [];
  var offset = 0;
  while (offset < buf.length) {
    var tlv = derDecodeTLV(buf, offset);
    children.push(tlv);
    offset += tlv.totalLength;
  }
  return children;
}

function derDecodeInteger(buf) {
  var val = 0;
  for (var i = 0; i < buf.length; i++) val = val * 256 + buf[i];
  return val;
}

function parseRDCleanPathRequest(data) {
  var buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  var outer = derDecodeTLV(buf, 0);
  if (outer.tag !== TAG_SEQUENCE) throw new Error('RDCleanPath 请求不是 SEQUENCE');
  var children = derDecodeChildren(outer.value);
  var version = null;
  var destination = '';
  var proxyAuth = '';
  var x224ConnectionRequest = null;
  var preconnectionBlob = '';
  children.forEach(function (child) {
    var ctxTag = child.tag & 0x1f;
    if (child.tag < 0xa0) return;
    if (ctxTag === 0) {
      version = derDecodeInteger(derDecodeTLV(child.value, 0).value);
    } else if (ctxTag === 2) {
      destination = derDecodeTLV(child.value, 0).value.toString('utf8');
    } else if (ctxTag === 3) {
      proxyAuth = derDecodeTLV(child.value, 0).value.toString('utf8');
    } else if (ctxTag === 5) {
      preconnectionBlob = derDecodeTLV(child.value, 0).value.toString('utf8');
    } else if (ctxTag === 6) {
      x224ConnectionRequest = derDecodeTLV(child.value, 0).value;
    }
  });
  if (version !== VERSION_1) throw new Error('不支持的 RDCleanPath 版本：' + version);
  if (!destination) throw new Error('RDCleanPath 缺少 destination');
  if (!x224ConnectionRequest) throw new Error('RDCleanPath 缺少 x224_connection_pdu');
  return {
    destination: destination,
    proxyAuth: proxyAuth,
    preconnectionBlob: preconnectionBlob,
    x224ConnectionRequest: x224ConnectionRequest
  };
}

function derRDCleanPathErrorStruct(errorCode, opts) {
  opts = opts || {};
  var parts = [derWrapContext(0, derEncodeInteger(errorCode))];
  if (opts.httpStatusCode != null && opts.httpStatusCode !== '') parts.push(derWrapContext(1, derEncodeInteger(opts.httpStatusCode)));
  if (opts.wsaLastError != null && opts.wsaLastError !== '') parts.push(derWrapContext(2, derEncodeInteger(opts.wsaLastError)));
  if (opts.tlsAlertCode != null && opts.tlsAlertCode !== '') parts.push(derWrapContext(3, derEncodeInteger(opts.tlsAlertCode)));
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function buildRDCleanPathError(errorCode, opts) {
  var parts = [
    derWrapContext(0, derEncodeInteger(VERSION_1)),
    derWrapContext(1, derRDCleanPathErrorStruct(errorCode, opts))
  ];
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function buildRDCleanPathNegotiationError(x224Response) {
  var parts = [
    derWrapContext(0, derEncodeInteger(VERSION_1)),
    derWrapContext(1, derRDCleanPathErrorStruct(ERROR_NEGOTIATION)),
    derWrapContext(6, derEncodeOctetString(x224Response || Buffer.alloc(0)))
  ];
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function buildRDCleanPathRequest(x224ConnectionPdu, destination, proxyAuth) {
  var parts = [
    derWrapContext(0, derEncodeInteger(VERSION_1)),
    derWrapContext(2, derEncodeUtf8String(destination)),
    derWrapContext(3, derEncodeUtf8String(proxyAuth)),
    derWrapContext(6, derEncodeOctetString(x224ConnectionPdu))
  ];
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function buildRDCleanPathResponse(serverAddr, x224Response, certChain) {
  var parts = [
    derWrapContext(0, derEncodeInteger(VERSION_1)),
    derWrapContext(6, derEncodeOctetString(x224Response)),
    derWrapContext(7, derWrap(TAG_SEQUENCE, Buffer.concat((certChain || []).map(derEncodeOctetString)))),
    derWrapContext(9, derEncodeUtf8String(serverAddr))
  ];
  return derWrap(TAG_SEQUENCE, Buffer.concat(parts));
}

function parseDestination(destination) {
  var dest = String(destination || '').trim();
  if (!dest) throw new Error('缺少目标地址');
  var host = dest;
  var port = 3389;
  if (dest.charAt(0) === '[') {
    var end = dest.indexOf(']');
    if (end < 0) throw new Error('IPv6 地址无效');
    host = dest.slice(1, end);
    var rest = dest.slice(end + 1);
    if (rest.charAt(0) === ':') port = parseInt(rest.slice(1), 10) || 3389;
  } else {
    var idx = dest.lastIndexOf(':');
    if (idx > 0 && dest.indexOf(':') === idx) {
      var p = parseInt(dest.slice(idx + 1), 10);
      if (Number.isInteger(p)) {
        host = dest.slice(0, idx);
        port = p;
      }
    }
  }
  return { host: host, port: port };
}

// ==================== RDP TCP / X.224 / TLS ====================

function defaultX224Request() {
  // TPKT + X.224 Connection Request + RDP_NEG_REQ (TLS | HYBRID | HYBRID_EX)
  return Buffer.from([
    0x03, 0x00, 0x00, 0x13,
    0x0e, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x08, 0x00, 0x0b, 0x00, 0x00, 0x00
  ]);
}

function readTpkt(socket, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var chunks = [];
    var total = 0;
    var expected = 0;
    var done = false;
    var timer = setTimeout(function () {
      finish(new Error('等待 RDP 服务器响应超时'));
    }, timeoutMs || 15000);
    function finish(err, buf) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (err) reject(err);
      else resolve(buf);
    }
    function onData(chunk) {
      chunks.push(chunk);
      total += chunk.length;
      if (!expected) {
        if (total < 4) return;
        if (chunks[0][0] !== 0x03) {
          finish(new Error('RDP 服务器返回了无效的 TPKT 响应'));
          return;
        }
        expected = chunks[0].readUInt16BE(2);
        if (expected < 11) {
          finish(new Error('RDP 服务器返回的 TPKT 响应过短'));
          return;
        }
      }
      if (total >= expected) finish(null, Buffer.concat(chunks).slice(0, expected));
    }
    function onError(err) { finish(err); }
    function onClose() { finish(new Error('RDP 服务器在协商阶段关闭了连接')); }
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function parseX224Negotiation(buf) {
  if (!buf || buf.length < 11) throw new Error('X.224 响应过短');
  if (buf[5] !== 0xd0) throw new Error('不是 X.224 Connection Confirm');
  var result = { selectedProtocol: null, failureCode: null, hasNegotiation: false };
  if (buf.length >= 11 + 8) {
    var off = 11;
    var type = buf[off];
    var len = buf.readUInt16LE(off + 2);
    if ((type === 0x02 || type === 0x03) && len >= 8 && off + len <= buf.length) {
      result.hasNegotiation = true;
      if (type === 0x03) {
        result.failureCode = buf.readUInt32LE(off + 4);
      } else {
        result.selectedProtocol = buf.readUInt32LE(off + 4);
      }
    }
  }
  return result;
}

function isTlsProtocolSelected(selected) {
  if (!Number.isInteger(selected)) return false;
  // PROTOCOL_SSL (1), PROTOCOL_HYBRID (2), PROTOCOL_HYBRID_EX (8)
  return (selected & 0x0b) !== 0;
}

function extractCertChain(peerCert) {
  var certs = [];
  if (!peerCert || !peerCert.raw) return certs;
  var seen = {};
  var cur = peerCert;
  while (cur && cur.raw) {
    var fp = cur.fingerprint256 || cur.raw.toString('hex');
    if (seen[fp]) break;
    seen[fp] = true;
    certs.push(Buffer.from(cur.raw));
    if (cur.issuerCertificate && cur.issuerCertificate !== cur) cur = cur.issuerCertificate;
    else break;
  }
  return certs;
}

function certName(name) {
  if (!name) return '';
  var parts = [];
  if (name.CN) parts.push('CN=' + name.CN);
  if (name.O) parts.push('O=' + name.O);
  if (name.OU) parts.push('OU=' + name.OU);
  if (!parts.length) return Object.keys(name).map(function (k) { return k + '=' + name[k]; }).join(', ');
  return parts.join(', ');
}

function describePeerCert(peerCert) {
  if (!peerCert || !peerCert.raw) return null;
  return {
    fingerprint256: peerCert.fingerprint256 || '',
    fingerprint512: peerCert.fingerprint512 || '',
    subject: certName(peerCert.subject),
    issuer: certName(peerCert.issuer),
    validFrom: peerCert.valid_from || '',
    validTo: peerCert.valid_to || '',
    serialNumber: peerCert.serialNumber || ''
  };
}

function connectTcp(host, port, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var socket = net.createConnection({ host: host, port: port });
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (e) {}
      reject(new Error('连接 RDP 服务器超时：' + host + ':' + port));
    }, timeoutMs || 15000);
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
      reject(err);
    });
  });
}

function upgradeTls(socket, host, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var opts = {
      socket: socket,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2'
    };
    var isIp = net.isIP(host);
    if (!isIp) opts.servername = host;
    var tlsSocket = tls.connect(opts, function () {
      settled = true;
      clearTimeout(timer);
      tlsSocket.setTimeout(0);
      resolve(tlsSocket);
    });
    var settled = false;
    var timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      try { tlsSocket.destroy(); } catch (e) {}
      reject(new Error('RDP TLS 握手超时'));
    }, timeoutMs || 15000);
    tlsSocket.once('error', function (err) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * 与 RDP 服务器完成 X.224 协商 + TLS 握手，返回 TLS socket 与证书链。
 * 仅接受支持 TLS/NLA 的服务器，拒绝旧版标准 RDP Security。
 */
async function performRdpTlsHandshake(host, port, x224Request, opts) {
  opts = opts || {};
  var timeoutMs = opts.timeoutMs || 15000;
  var tcp = await connectTcp(host, port, timeoutMs);
  var cleaned = false;
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    try { tcp.destroy(); } catch (e) {}
  }
  try {
    tcp.write(x224Request);
    var x224Response = await readTpkt(tcp, timeoutMs);
    var neg = parseX224Negotiation(x224Response);
    if (neg.failureCode !== null) {
      var err = new AppError('RDP_NEGOTIATION_FAILED', 'RDP 服务器拒绝了连接协商（错误码 0x' + Number(neg.failureCode).toString(16) + '）');
      err.x224Response = x224Response;
      throw err;
    }
    if (!isTlsProtocolSelected(neg.selectedProtocol)) {
      var err2 = new AppError('RDP_SECURITY_UNSUPPORTED', 'RDP 服务器未启用 TLS/NLA，仅支持不安全的旧版 RDP Security，已拒绝连接');
      err2.x224Response = x224Response;
      throw err2;
    }
    tcp.removeAllListeners('error');
    var tlsSocket = await upgradeTls(tcp, host, timeoutMs);
    cleaned = true; // TLS socket 接管底层连接
    var peerCert = tlsSocket.getPeerCertificate(true);
    var meta = describePeerCert(peerCert);
    if (!meta || !meta.fingerprint256) {
      try { tlsSocket.destroy(); } catch (e) {}
      throw new Error('RDP 服务器未提供 TLS 证书');
    }
    return {
      tlsSocket: tlsSocket,
      x224Response: x224Response,
      selectedProtocol: neg.selectedProtocol,
      certChain: extractCertChain(peerCert),
      cert: meta
    };
  } catch (e) {
    cleanup();
    if (e && e.tlsSocket) { try { e.tlsSocket.destroy(); } catch (err) {} }
    throw e;
  }
}

async function probeRdpCertificate(host, port, timeoutMs) {
  var info;
  try {
    info = await performRdpTlsHandshake(host, port, defaultX224Request(), { timeoutMs: timeoutMs });
  } catch (e) {
    if (e instanceof AppError) throw e;
    var msg = (e && e.message) || String(e);
    throw new AppError('RDP_CONNECT_FAILED', '无法连接远程桌面 ' + host + ':' + port + '：' + msg);
  }
  try { info.tlsSocket.destroy(); } catch (e) {}
  return {
    host: host,
    port: port,
    selectedProtocol: info.selectedProtocol,
    fingerprint256: info.cert.fingerprint256,
    fingerprint512: info.cert.fingerprint512,
    subject: info.cert.subject,
    issuer: info.cert.issuer,
    validFrom: info.cert.validFrom,
    validTo: info.cert.validTo,
    serialNumber: info.cert.serialNumber,
    certChain: info.certChain
  };
}

// ==================== RDCleanPath WebSocket 代理 ====================

function tokenEquals(a, b) {
  var ba = Buffer.from(String(a || ''), 'utf8');
  var bb = Buffer.from(String(b || ''), 'utf8');
  if (ba.length !== bb.length) return false;
  try { return crypto.timingSafeEqual(ba, bb); } catch (e) { return false; }
}

function formatHostPort(host, port) {
  var h = String(host || '').trim();
  return h.indexOf(':') >= 0 && h.charAt(0) !== '[' ? '[' + h + ']:' + port : h + ':' + port;
}

function destinationMatches(destination, host, port) {
  var norm = String(destination || '').trim();
  var accepted = [
    formatHostPort(host, port),
    String(host || '').trim(),
    String(host || '').trim().toLowerCase()
  ];
  return accepted.some(function (x) { return norm === x || norm.toLowerCase() === x.toLowerCase(); });
}

function derIncomplete(buf) {
  if (!buf || buf.length < 2) return true;
  var first = buf[1];
  var headerLen = 2;
  var length = 0;
  if (first < 0x80) {
    length = first;
  } else {
    var n = first & 0x7f;
    if (n <= 0 || buf.length < 2 + n) return true;
    headerLen = 2 + n;
    for (var i = 0; i < n; i++) length = length * 256 + buf[2 + i];
  }
  return buf.length < headerLen + length;
}

class RdpProxyServer {
  constructor(options) {
    options = options || {};
    this.host = String(options.host || '').trim();
    this.port = parseInt(options.port, 10) || 3389;
    this.token = String(options.token || '');
    this.expectedFingerprint = normalizeFingerprint(options.expectedFingerprint || '');
    this.timeoutMs = parseInt(options.timeoutMs, 10) || 15000;
    this.server = null;
    this.wss = null;
    this.connections = new Set();
    this.closed = false;
    this.url = '';
  }

  async start() {
    var self = this;
    this.server = http.createServer(function (req, res) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    });
    // 按需加载 ws，避免启动阶段加载
    var WebSocketServer = require('ws').WebSocketServer;
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', function (req, socket, head) {
      var pathname = '';
      try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch (e) {}
      if (self.closed || pathname !== '/' + self.token) {
        try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch (e) {}
        try { socket.destroy(); } catch (e) {}
        return;
      }
      self.wss.handleUpgrade(req, socket, head, function (ws) {
        self._handleSocket(ws);
      });
    });
    await new Promise(function (resolve, reject) {
      self.server.once('error', reject);
      self.server.listen(0, '127.0.0.1', function () { resolve(); });
    });
    var addr = this.server.address();
    this.url = 'ws://127.0.0.1:' + addr.port + '/' + this.token;
    return { url: this.url, port: addr.port };
  }

  _track(ws, tlsSocket) {
    var conn = { ws: ws, tls: tlsSocket || null };
    this.connections.add(conn);
    var self = this;
    return function release() {
      self.connections.delete(conn);
    };
  }

  _handleSocket(ws) {
    var self = this;
    if (this.closed) { try { ws.close(); } catch (e) {} return; }
    var pending = Buffer.alloc(0);
    var phase = 'request';
    var tlsSocket = null;
    var release = this._track(ws, null);
    var connEntry = null;
    this.connections.forEach(function (c) { if (c.ws === ws) connEntry = c; });

    function closeWithPdu(pdu) {
      try {
        if (ws.readyState === 1) ws.send(pdu);
      } catch (e) {}
      try { if (ws.readyState === 1) ws.close(); } catch (e) {}
      if (tlsSocket) { try { tlsSocket.destroy(); } catch (e) {} tlsSocket = null; }
    }

    function closeWithError(code, opts) {
      closeWithPdu(buildRDCleanPathError(code, opts));
    }

    async function startRelay(request) {
      phase = 'handshaking';
      var targetHost = self.host;
      var targetPort = self.port;
      if (!tokenEquals(request.proxyAuth, self.token)) {
        closeWithError(ERROR_GENERAL, { httpStatusCode: 403 });
        return;
      }
      if (!destinationMatches(request.destination, targetHost, targetPort)) {
        closeWithError(ERROR_GENERAL, { httpStatusCode: 400 });
        return;
      }
      var handshake;
      try {
        handshake = await performRdpTlsHandshake(targetHost, targetPort, request.x224ConnectionRequest, { timeoutMs: self.timeoutMs });
      } catch (e) {
        if (ws.readyState !== 1) return;
        if (e && e.x224Response) {
          closeWithPdu(buildRDCleanPathNegotiationError(e.x224Response));
          return;
        }
        var errMsg = (e && e.message) || String(e);
        MyLog.warn('rdp proxy handshake failed', { host: targetHost, port: targetPort, error: errMsg });
        if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|超时|ENOTFOUND|EAI_AGAIN/i.test(errMsg)) {
          closeWithError(ERROR_TARGET_UNREACHABLE, { wsaLastError: 10061 });
        } else {
          closeWithError(ERROR_TLS_HANDSHAKE_FAILED, { tlsAlertCode: 40 });
        }
        return;
      }
      if (ws.readyState !== 1 || self.closed) {
        try { handshake.tlsSocket.destroy(); } catch (e) {}
        return;
      }
      var fp = normalizeFingerprint(handshake.cert.fingerprint256);
      if (self.expectedFingerprint && fp !== self.expectedFingerprint) {
        MyLog.warn('rdp proxy certificate mismatch', { host: targetHost, port: targetPort });
        try { handshake.tlsSocket.destroy(); } catch (e) {}
        closeWithError(ERROR_GENERAL, { httpStatusCode: 502 });
        return;
      }
      tlsSocket = handshake.tlsSocket;
      if (connEntry) connEntry.tls = tlsSocket;
      release();
      var relayReleased = self._track(ws, tlsSocket);
      var response = buildRDCleanPathResponse(formatHostPort(targetHost, targetPort), handshake.x224Response, handshake.certChain);
      try {
        ws.send(response);
      } catch (e) {
        try { tlsSocket.destroy(); } catch (err) {}
        relayReleased();
        return;
      }
      phase = 'relay';
      var closed = false;
      function teardown() {
        if (closed) return;
        closed = true;
        relayReleased();
        if (tlsSocket) { try { tlsSocket.destroy(); } catch (e) {} tlsSocket = null; }
        try { if (ws.readyState === 1) ws.close(); } catch (e) {}
      }
      ws.removeAllListeners('message');
      ws.on('message', function (data) {
        if (closed || !tlsSocket || tlsSocket.destroyed) return;
        try { tlsSocket.write(Buffer.isBuffer(data) ? data : Buffer.from(data)); } catch (e) { teardown(); }
      });
      ws.on('close', teardown);
      ws.on('error', teardown);
      tlsSocket.on('data', function (data) {
        if (closed || ws.readyState !== 1) return;
        try { ws.send(data); } catch (e) { teardown(); }
      });
      tlsSocket.on('close', teardown);
      tlsSocket.on('error', teardown);
    }

    ws.on('message', function (data) {
      if (phase === 'relay') return;
      if (phase === 'request') {
        try {
          pending = Buffer.concat([pending, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
          if (derIncomplete(pending)) return;
          var req = parseRDCleanPathRequest(pending);
          pending = Buffer.alloc(0);
          startRelay(req);
        } catch (e) {
          closeWithError(ERROR_GENERAL, { httpStatusCode: 400 });
        }
      }
    });
    ws.on('close', function () {
      release();
      if (tlsSocket) { try { tlsSocket.destroy(); } catch (e) {} }
    });
    ws.on('error', function () {
      release();
      if (tlsSocket) { try { tlsSocket.destroy(); } catch (e) {} }
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.connections.forEach(function (c) {
      try { if (c.ws && c.ws.readyState === 1) c.ws.close(); else if (c.ws) c.ws.terminate(); } catch (e) {}
      try { if (c.tls) c.tls.destroy(); } catch (e) {}
    });
    this.connections.clear();
    try { if (this.wss) this.wss.close(); } catch (e) {}
    try { if (this.server) this.server.close(); } catch (e) {}
  }
}

module.exports = {
  VERSION_1,
  parseRDCleanPathRequest,
  buildRDCleanPathRequest,
  buildRDCleanPathResponse,
  buildRDCleanPathError,
  buildRDCleanPathNegotiationError,
  parseDestination,
  parseX224Negotiation,
  defaultX224Request,
  performRdpTlsHandshake,
  probeRdpCertificate,
  RdpProxyServer,
  formatHostPort,
  destinationMatches
};
