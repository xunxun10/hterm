'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { AppError } = require('../util/errors');
const MyLog = require('../util/my_log');
const { KnownHosts } = require('./known_hosts');
const sshState = require('./ssh_state');

function friendlyNetError(err) {
  var code = err && err.code;
  var map = {
    ECONNREFUSED: '连接被拒绝，请检查主机、端口和 sshd 服务',
    ENOTFOUND: '无法解析主机名',
    EAI_AGAIN: '无法解析主机名（DNS 暂时不可用）',
    ETIMEDOUT: '连接超时，请检查网络或防火墙',
    EHOSTUNREACH: '目标主机不可达',
    ENETUNREACH: '网络不可达',
    ECONNRESET: '连接被重置'
  };
  return map[code] || null;
}

function expandLocalPath(p) {
  if (!p) return '';
  var s = String(p).trim();
  if (s === '~') return os.homedir();
  if (s.indexOf('~/') === 0 || s.indexOf('~\\') === 0) return path.join(os.homedir(), s.slice(2));
  return path.resolve(s);
}

function defaultAgentPath() {
  if (process.env.SSH_AUTH_SOCK) return process.env.SSH_AUTH_SOCK;
  if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  return '';
}

function jumpKeyOf(jump) {
  return String(jump.sessionId || '') + '|' + String(jump.host || '').trim().toLowerCase() + '|' +
    (parseInt(jump.port, 10) || 22) + '|' + String(jump.username || '').trim();
}

// 延迟加载 ssh2，减少应用启动时主进程的模块加载耗时
var ssh2Module = null;
function createSshClient() {
  if (!ssh2Module) ssh2Module = require('ssh2');
  return new ssh2Module.Client();
}

function normalizeJump(jump) {
  if (!jump || typeof jump !== 'object') return null;
  var sessionId = String(jump.sessionId || '').trim();
  var connectionId = String(jump.connectionId || '').trim();
  var host = String(jump.host || '').trim();
  var username = String(jump.username || '').trim();
  var port = parseInt(jump.port, 10) || 22;
  if (!sessionId) throw new AppError('INVALID_ARGUMENT', '缺少原 SSH 会话 ID');
  if (!host) throw new AppError('INVALID_ARGUMENT', '缺少目标主机地址');
  if (port < 1 || port > 65535) throw new AppError('INVALID_ARGUMENT', '目标端口无效');
  if (!username) throw new AppError('INVALID_ARGUMENT', '缺少目标用户名');
  var normalized = { sessionId: sessionId, connectionId: connectionId, host: host, port: port, username: username };
  normalized.key = jumpKeyOf(normalized);
  return normalized;
}

/**
 * 管理 SSH 连接、终端通道和 SFTP 通道。
 * 同一 session 可以同时承载终端和 SFTP；所有通道关闭后自动断开。
 * 支持在一条已就绪的 SSH 会话上通过 direct-tcpip 通道（forwardOut）连接到下一台主机。
 */
class SshSessionManager {
  constructor(options) {
    this.vault = options.vault;
    this.knownHosts = options.knownHosts || new KnownHosts();
    this.emit = options.emit || function () {};
    this.getDefaultAgentPath = typeof options.defaultAgentPath === 'function' ? options.defaultAgentPath : defaultAgentPath;
    this.sessions = new Map();
    this.terms = new Map();
    this.sfts = new Map();
  }

  /** 内部：按连接 ID 创建一条 ssh2 连接 */
  async _connect(connectionId, oneTimeSecret) {
    var conn = this.vault.getConnectionForConnect(connectionId);
    return await this._connectProfile(conn.profile, conn.secret || {}, {
      connectionId: connectionId,
      oneTimeSecret: oneTimeSecret,
      jump: null,
      allowPasswordFallback: false
    });
  }

  /**
   * 解析嵌套目标（在终端中 ssh 到的主机）的认证方式：
   * 1. 优先使用 jump.connectionId 指定的已保存连接；
   * 2. 否则按主机/端口/用户名匹配已保存的连接（复用密钥、agent 或已保存密码）；
   * 3. 未保存过的主机先尝试本地 ssh-agent，失败后再让用户输入密码。
   */
  _resolveNested(jump) {
    var matched = null;
    var connectionId = jump.connectionId;
    if (connectionId) {
      try {
        matched = this.vault.getConnectionForConnect(connectionId);
      } catch (e) {
        if (!(e instanceof AppError && (e.code === 'NOT_FOUND' || e.code === 'VAULT_LOCKED'))) throw e;
        matched = null;
      }
    }
    if (!matched && typeof this.vault.matchConnectionForTarget === 'function') {
      try {
        matched = this.vault.matchConnectionForTarget(jump.host, jump.port, jump.username);
      } catch (e) {
        if (!(e instanceof AppError && e.code === 'VAULT_LOCKED')) throw e;
        matched = null;
      }
    }
    if (matched) {
      var profile = Object.assign({}, matched.profile, {
        host: jump.host, port: jump.port, username: jump.username
      });
      return {
        profile: profile,
        secret: matched.secret || {},
        connectionId: connectionId || (matched.profile && matched.profile.id) || ''
      };
    }
    var agentPath = '';
    try { agentPath = this.getDefaultAgentPath() || ''; } catch (e) {}
    return {
      profile: {
        id: '', name: jump.username + '@' + jump.host, host: jump.host, port: jump.port, username: jump.username,
        authType: 'agent', agent: agentPath, privateKeyPath: '', rememberPassword: false, rememberPassphrase: false
      },
      secret: {},
      connectionId: ''
    };
  }

  async _connectNested(jump, oneTimeSecret) {
    var resolved = this._resolveNested(jump);
    return await this._connectProfile(resolved.profile, resolved.secret, {
      connectionId: resolved.connectionId || '',
      oneTimeSecret: oneTimeSecret,
      jump: jump,
      allowPasswordFallback: true
    });
  }

  /** 内部：使用给定配置与凭据创建一条 ssh2 连接，可经已有会话转发 */
  async _connectProfile(profile, secret, options) {
    options = options || {};
    var connectionId = options.connectionId || '';
    var oneTime = options.oneTimeSecret || {};
    var allowPasswordFallback = !!options.allowPasswordFallback;
    var jump = options.jump || null;
    secret = secret || {};
    var self = this;
    var host = String(profile.host || '').trim();
    var port = parseInt(profile.port, 10) || 22;
    var username = String(profile.username || '').trim();
    var client = createSshClient();
    var session = {
      id: crypto.randomUUID(),
      connectionId: connectionId,
      profile: profile,
      client: client,
      state: 'connecting',
      channels: new Set(),
      pending: 0,
      hostKeyError: null,
      lastError: null,
      connectPromise: null,
      jumpKey: jump ? jump.key : '',
      jumpSessionId: jump ? jump.sessionId : '',
      jumpStream: null,
      parentHold: null,
      baseShellPid: 0,
      nestedShellPid: 0,
      detectionTargetCache: null
    };

    var config = {
      host: host,
      port: port,
      username: username,
      readyTimeout: 20000,
      keepaliveInterval: 15000,
      keepaliveCountMax: 4,
      tryKeyboard: true,
      hostVerifier: function (key) {
        var result;
        try {
          result = self.knownHosts.check(host, port, key);
        } catch (e) {
          session.hostKeyError = new AppError('HOST_KEY_ERROR', '读取主机密钥失败: ' + e.message, { host: host, port: port });
          return false;
        }
        if (result.status === 'match') return true;
        var d = {
          sessionId: session.id,
          host: host,
          port: port,
          keyType: result.keyType,
          fingerprint: result.fingerprint,
          blob: result.blob || '',
          knownType: result.knownType || '',
          expectedFingerprints: result.expectedFingerprints || [],
          expected: result.expected || []
        };
        if (result.status === 'changed') {
          session.hostKeyError = new AppError('HOST_KEY_CHANGED', '主机密钥已变化，可能存在中间人攻击', d);
        } else if (result.status === 'revoked') {
          session.hostKeyError = new AppError('HOST_KEY_REVOKED', '主机密钥已被标记为吊销', d);
        } else {
          session.hostKeyError = new AppError('HOST_KEY_UNKNOWN', '首次连接该主机，需要确认主机密钥指纹', d);
        }
        return false;
      }
    };

    var authPassword = '';
    var effectiveAuth = profile.authType || 'password';
    // 嵌套目标：用户已在密码框输入的一次性密码可直接作为密码认证，即使保存的是密钥/agent 配置
    if (allowPasswordFallback && typeof oneTime.password === 'string' && oneTime.password.length > 0) {
      effectiveAuth = 'password';
    }
    if (effectiveAuth === 'password') {
      var pw = oneTime.password !== undefined ? oneTime.password : (profile.rememberPassword === false ? undefined : secret.password);
      if (typeof pw !== 'string' || pw.length === 0) {
        throw new AppError('AUTH_REQUIRED', '需要输入密码', { connectionId: connectionId, kind: 'password' });
      }
      authPassword = pw;
      config.password = pw;
    } else if (effectiveAuth === 'key') {
      var keyPath = expandLocalPath(profile.privateKeyPath);
      if (!keyPath) throw new AppError('INVALID_PROFILE', '未配置私钥文件路径');
      var privateKey;
      try {
        privateKey = fs.readFileSync(keyPath, 'utf8');
      } catch (e) {
        throw new AppError('KEY_READ_FAILED', '无法读取私钥文件: ' + keyPath + ' (' + e.message + ')');
      }
      config.privateKey = privateKey;
      var pass = oneTime.passphrase !== undefined ? oneTime.passphrase : (profile.rememberPassphrase === false ? undefined : secret.passphrase);
      if (typeof pass === 'string' && pass.length > 0) config.passphrase = pass;
    } else if (effectiveAuth === 'agent') {
      var agentPath = profile.agent || this.getDefaultAgentPath();
      if (!agentPath) {
        if (allowPasswordFallback) {
          throw new AppError('AUTH_REQUIRED', '需要输入密码', { connectionId: connectionId, kind: 'password' });
        }
        throw new AppError('NO_AGENT', '未找到可用的 ssh-agent，请设置 SSH_AUTH_SOCK 或在连接中填写 agent 路径');
      }
      config.agent = agentPath;
    } else {
      throw new AppError('INVALID_PROFILE', '不支持的认证方式');
    }

    // 经已有 SSH 会话的 direct-tcpip 通道连接目标主机
    var jumpStream = null;
    if (jump) {
      var parent = this.sessions.get(jump.sessionId);
      if (!parent || parent.state !== 'ready') {
        throw new AppError('JUMP_SESSION_CLOSED', '原 SSH 会话已断开，无法连接到 ' + host + ':' + port);
      }
      try {
        jumpStream = await new Promise(function (resolve, reject) {
          parent.client.forwardOut('127.0.0.1', 0, host, port, function (err, stream) {
            if (err) reject(err);
            else resolve(stream);
          });
        });
      } catch (e) {
        throw new AppError('JUMP_FAILED', '通过原 SSH 会话转发到 ' + host + ':' + port + ' 失败: ' + (e && e.message ? e.message : e), { host: host, port: port });
      }
      jumpStream.on('error', function (err) {
        MyLog.warn('jump channel error', { host: host, port: port, error: err && err.message });
      });
      config.sock = jumpStream;
      session.jumpStream = jumpStream;
      // 多跳时子会话存活期间保活其嵌套控制父会话，避免上层控制会话释放导致排队传输中断；
      // 基础终端会话仍由终端通道自身持有，终端关闭时应正常断开整条链路。
      if (parent.jumpKey) session.parentHold = { session: parent, token: this._hold(parent) };
    }

    var connectError = null;
    var readyResolve, readyReject;
    var readyPromise = new Promise(function (resolve, reject) { readyResolve = resolve; readyReject = reject; });
    // 防止未处理的 rejection
    readyPromise.catch(function () {});

    var settled = false;
    function fail(err) {
      if (settled) return;
      settled = true;
      if (!(err instanceof AppError)) {
        var rawErr = err;
        var rawMsg = rawErr && rawErr.message ? String(rawErr.message) : '';
        err = self._mapConnectError(rawErr, session, profile);
        // 嵌套目标默认先尝试本地 agent；agent 不可用或没有匹配密钥时，转为提示输入密码
        if (allowPasswordFallback && effectiveAuth === 'agent' && !session.hostKeyError) {
          var agentErr = /agent/i.test(rawMsg);
          var networkLike = !agentErr && /ECONN|ENOTFOUND|ETIMEDOUT|Timed out|handshake|Host denied|Host verification/i.test(rawMsg);
          if (!networkLike) {
            err = new AppError('AUTH_REQUIRED', '需要输入密码', { connectionId: connectionId, kind: 'password' });
          }
        }
      }
      readyReject(err);
    }

    client.on('ready', function () {
      if (settled) {
        try { client.end(); } catch (e) {}
        return;
      }
      settled = true;
      session.state = 'ready';
      session.lastError = null;
      MyLog.info('ssh ready', { sessionId: session.id, host: host, port: port, user: username });
      self.emit('ssh:status', { sessionId: session.id, connectionId: connectionId, state: 'ready' });
      readyResolve(session);
    });

    client.on('keyboard-interactive', function (name, instructions, lang, prompts, finish) {
      // 服务器把密码认证包装成 keyboard-interactive 时，用同一密码应答；真正的多因素提示无法自动完成
      var responses = (prompts || []).map(function () { return authPassword || ''; });
      finish(responses);
    });

    client.on('banner', function (message) {
      self.emit('ssh:banner', { sessionId: session.id, connectionId: connectionId, message: String(message || '') });
    });

    client.on('error', function (err) {
      connectError = err;
      session.lastError = err;
      if (!settled) fail(err);
    });

    client.on('close', function () {
      var wasReady = session.state === 'ready';
      session.state = 'closed';
      if (session.jumpStream) {
        var js = session.jumpStream;
        session.jumpStream = null;
        try { js.end(); } catch (e) {}
      }
      self._releaseParentHold(session);
      if (self.sessions.get(session.id) === session) self.sessions.delete(session.id);
      if (!settled) {
        fail(connectError || new Error('SSH 连接已关闭'));
      }
      if (wasReady) {
        MyLog.info('ssh closed', { sessionId: session.id, connectionId: connectionId });
        self.emit('ssh:status', { sessionId: session.id, connectionId: connectionId, state: 'closed' });
      }
    });

    try {
      client.connect(config);
    } catch (e) {
      fail(e);
    }

    session.connectPromise = readyPromise;
    try {
      await readyPromise;
    } catch (e) {
      try { client.end(); } catch (err2) {}
      try { client.destroy(); } catch (err3) {}
      if (jumpStream) {
        session.jumpStream = null;
        try { jumpStream.destroy(); } catch (err4) {}
      }
      this._releaseParentHold(session);
      throw e;
    }
    this.sessions.set(session.id, session);
    return session;
  }

  _mapConnectError(err, session, profile) {
    if (session.hostKeyError) return session.hostKeyError;
    var msg = err && err.message ? err.message : String(err || '连接失败');
    var net = friendlyNetError(err);
    if (net) return new AppError('NETWORK_ERROR', net, { host: profile.host, port: profile.port });
    if (/Encrypted private key detected|Bad passphrase|bad passphrase|passphrase/i.test(msg)) {
      return new AppError('AUTH_REQUIRED', '私钥已加密，需要输入私钥口令', { connectionId: session.connectionId, kind: 'passphrase' });
    }
    if (/All configured authentication methods failed|authentication methods failed|Cannot parse privateKey/i.test(msg)) {
      if (/Cannot parse privateKey/i.test(msg)) {
        return new AppError('KEY_INVALID', '私钥格式无法识别或口令不正确: ' + msg);
      }
      return new AppError('AUTH_FAILED', '认证失败，请检查用户名、密码或密钥');
    }
    if (/Timed out while waiting for handshake|Timed out while waiting for socket|handshake/i.test(msg)) {
      return new AppError('NETWORK_ERROR', '连接超时或握手失败: ' + msg);
    }
    if (/Host denied|Host verification failed/i.test(msg)) {
      return new AppError('HOST_KEY_ERROR', '主机密钥校验未通过');
    }
    var code = err && err.code ? String(err.code) : 'SSH_CONNECT_FAILED';
    return new AppError(code, msg);
  }

  /**
   * 取得或创建会话。sessionId 为空时新建；已有会话必须属于同一连接。
   * 传入 jump 时，表示经 jump.sessionId 对应的会话转发到嵌套目标；没有可复用会话时新建嵌套会话。
   */
  async acquire(sessionId, connectionId, oneTimeSecret, jump) {
    var normJump = jump ? normalizeJump(jump) : null;
    var existing = sessionId ? this.sessions.get(sessionId) : null;
    if (existing) {
      if (normJump) {
        if (existing.jumpKey !== normJump.key) {
          throw new AppError('SESSION_MISMATCH', '会话不属于当前 SSH 目标');
        }
      } else if (connectionId && existing.connectionId !== connectionId) {
        throw new AppError('SESSION_MISMATCH', '会话不属于当前连接');
      }
      if (existing.state === 'ready') return existing;
      if (existing.state === 'connecting' && existing.connectPromise) {
        await existing.connectPromise;
        return existing;
      }
      this.sessions.delete(existing.id);
    }
    if (normJump) return await this._connectNested(normJump, oneTimeSecret);
    if (!connectionId) throw new AppError('INVALID_ARGUMENT', '缺少连接 ID');
    return await this._connect(connectionId, oneTimeSecret);
  }

  _hold(session) {
    var token = crypto.randomUUID();
    session.channels.add(token);
    return token;
  }

  _release(session, token) {
    if (!session) return;
    session.channels.delete(token);
    if (session.channels.size === 0 && session.pending <= 0) {
      this.closeSession(session.id);
    }
  }

  _releaseParentHold(session) {
    var hold = session && session.parentHold;
    if (!hold) return;
    session.parentHold = null;
    try { this._release(hold.session, hold.token); } catch (e) {}
  }

  /** 打开一条后台控制会话并持有它，用于自动探测更深层 SSH 目标（不弹出任何认证框） */
  async openControl(jump, oneTimeSecret) {
    var normJump = normalizeJump(jump);
    var session = await this._connectNested(normJump, oneTimeSecret || null);
    var token = this._hold(session);
    return { sessionId: session.id, holdId: token, connectionId: session.connectionId || '' };
  }

  /** 对已有会话增加一个持有令牌，防止 SFTP 面板关闭后后台探测会话被回收 */
  retainSession(sessionId) {
    var session = this.sessions.get(sessionId);
    if (!session || session.state !== 'ready') throw new AppError('SESSION_CLOSED', 'SSH 会话已关闭');
    var token = this._hold(session);
    return { sessionId: session.id, holdId: token };
  }

  releaseSession(sessionId, holdId) {
    var session = this.sessions.get(sessionId);
    if (!session) return false;
    var token = String(holdId || '');
    if (!session.channels.has(token)) return false;
    this._release(session, token);
    return true;
  }

  _execCapture(client, command, timeoutMs) {
    var limit = timeoutMs || 6000;
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = null;
      var stream = null;
      function finish(err, result) {
        if (done) return;
        done = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (err) reject(err);
        else resolve(result);
      }
      timer = setTimeout(function () {
        try { if (stream) stream.destroy(); } catch (e) {}
        finish(new Error('远程命令执行超时'));
      }, limit);
      try {
        client.exec(command, function (err, s) {
          if (done) {
            if (s) { try { s.destroy(); } catch (e) {} }
            return;
          }
          if (err) { finish(err); return; }
          stream = s;
          var out = [];
          var errOut = [];
          var size = 0;
          s.on('data', function (chunk) {
            var buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
            size += buf.length;
            if (size > 8 * 1024 * 1024) {
              try { s.destroy(); } catch (e) {}
              finish(new Error('远程命令输出过大'));
              return;
            }
            out.push(buf);
          });
          if (s.stderr) s.stderr.on('data', function (chunk) {
            if (errOut.length < 64) errOut.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
          });
          s.on('close', function (code) {
            finish(null, { stdout: Buffer.concat(out), stderr: Buffer.concat(errOut), code: code });
          });
          s.on('error', function (e) { finish(e); });
        });
      } catch (e) {
        finish(e);
      }
    });
  }

  async _resolveDetectedSsh(session, snapshot, invocation) {
    if (!invocation) return null;
    var now = Date.now();
    var cacheKey = (invocation.configArgs || []).join('\u0000');
    var cache = session.detectionTargetCache;
    if (cache && cache.key === cacheKey && now - cache.ts < 15000) {
      return Object.assign({}, cache.value);
    }
    var parsed = null;
    try {
      var cmd = 'ssh -G ' + (invocation.configArgs || []).map(sshState.shellQuote).join(' ');
      var res = await this._execCapture(session.client, cmd, 5000);
      if (res.code === 0 || res.code === undefined || res.code === null) {
        parsed = sshState.parseSshGOutput(res.stdout.toString('utf8'));
      }
    } catch (e) {}
    var host = (parsed && parsed.hostname) || invocation.host;
    var port = (parsed && parsed.port) || invocation.port || 22;
    var username = (parsed && parsed.user) || invocation.username || snapshot.user || '';
    host = String(host || '').trim().replace(/^\[|\]$/g, '');
    username = String(username || '').trim();
    if (!sshState.isValidHost(host) || !sshState.isValidUser(username)) return null;
    port = parseInt(port, 10) || 22;
    if (port < 1 || port > 65535) port = 22;
    var value = {
      host: host,
      port: port,
      username: username,
      resolvedBy: parsed ? 'ssh-G' : 'argv',
      proxyJump: (parsed && parsed.proxyJump) || invocation.proxyJump || ''
    };
    session.detectionTargetCache = { key: cacheKey, ts: now, value: value };
    return Object.assign({}, value);
  }

  /**
   * 自动探测某个会话当前的活动 SSH 子目标：
   * - mode = 'base'：该会话对应终端标签的登录 Shell；
   * - mode = 'nested'：经父会话转发建立的控制连接所在主机上，由父级 ssh 打开的交互式 Shell。
   */
  async probeState(sessionId, options) {
    options = options || {};
    var session = this.sessions.get(sessionId);
    if (!session || session.state !== 'ready') throw new AppError('SESSION_CLOSED', 'SSH 会话已关闭');
    var mode = options.mode === 'nested' ? 'nested' : 'base';
    var startHintMs = Number(options.startHintMs) || 0;
    var res;
    try {
      res = await this._execCapture(session.client, sshState.buildProbeCommand(), 8000);
    } catch (e) {
      return { supported: false, mode: mode, shellPid: 0, shellStartMs: 0, ssh: null, reason: 'exec_failed' };
    }
    var receivedAt = Date.now();
    var snapshot = null;
    try { snapshot = sshState.parseProbeOutput(res.stdout, receivedAt); } catch (e) { snapshot = null; }
    if (!snapshot || !snapshot.processes || !snapshot.processes.length) {
      return { supported: false, mode: mode, shellPid: 0, shellStartMs: 0, ssh: null, reason: 'unsupported' };
    }
    var shell = null;
    if (mode === 'base') {
      shell = sshState.findBaseShell(snapshot, session.baseShellPid || 0);
    } else {
      shell = sshState.findNestedShell(snapshot, { startHintMs: startHintMs, cachedPid: session.nestedShellPid || 0 });
    }
    if (!shell) {
      return { supported: true, mode: mode, shellPid: 0, shellStartMs: 0, ssh: null, reason: 'shell_not_found' };
    }
    if (mode === 'base') session.baseShellPid = shell.pid;
    else session.nestedShellPid = shell.pid;
    var found = sshState.findChildSsh(snapshot, shell.pid);
    if (!found) {
      return { supported: true, mode: mode, shellPid: shell.pid, shellStartMs: shell.startMs || 0, ssh: null };
    }
    var resolved = await this._resolveDetectedSsh(session, snapshot, found.invocation);
    if (!resolved) {
      return { supported: true, mode: mode, shellPid: shell.pid, shellStartMs: shell.startMs || 0, ssh: null };
    }
    return {
      supported: true,
      mode: mode,
      shellPid: shell.pid,
      shellStartMs: shell.startMs || 0,
      ssh: Object.assign({}, resolved, {
        startMs: found.startMs || 0,
        pid: found.pid,
        argv: found.argv
      })
    };
  }

  closeSession(sessionId) {
    var s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    s.state = 'closed';
    this._releaseParentHold(s);
    try { s.client.end(); } catch (e) {}
    setTimeout(function () {
      try { s.client.destroy(); } catch (e) {}
    }, 300);
  }

  disconnectAll() {
    var self = this;
    var ids = [];
    this.terms.forEach(function (t) { ids.push(t.sessionId); });
    this.sfts.forEach(function (s) { ids.push(s.sessionId); });
    this.sessions.forEach(function (s, id) { ids.push(id); });
    var uniq = Array.from(new Set(ids));
    uniq.forEach(function (id) { self.closeSession(id); });
  }

  /** 仅断开属于指定连接（保险箱连接及其密码共用方）的会话 */
  disconnectByConnectionIds(connectionIds) {
    var set = connectionIds instanceof Set ? connectionIds : new Set(connectionIds || []);
    if (!set.size) return;
    var self = this;
    var ids = [];
    this.sessions.forEach(function (s, id) {
      if (s && s.connectionId && set.has(s.connectionId)) ids.push(id);
    });
    ids.forEach(function (id) { self.closeSession(id); });
  }

  // ==================== 终端通道 ====================

  async openTerm(options) {
    var session = await this.acquire(options.sessionId, options.connectionId, options.secret);
    var cols = Math.max(20, Math.min(500, parseInt(options.cols, 10) || 80));
    var rows = Math.max(5, Math.min(200, parseInt(options.rows, 10) || 24));
    var self = this;
    session.pending++;
    var stream;
    try {
      stream = await new Promise(function (resolve, reject) {
        session.client.shell({ rows: rows, cols: cols, height: 0, width: 0, term: 'xterm-256color' }, function (err, s) {
          if (err) reject(err); else resolve(s);
        });
      });
    } catch (e) {
      session.pending = Math.max(0, session.pending - 1);
      if (session.channels.size === 0) this.closeSession(session.id);
      throw new AppError('SHELL_FAILED', '打开远程终端失败: ' + (e.message || e));
    }
    session.pending = Math.max(0, session.pending - 1);
    var termId = crypto.randomUUID();
    var token = this._hold(session);
    var term = {
      id: termId, sessionId: session.id, connectionId: session.connectionId,
      stream: stream, token: token, session: session, closed: false,
      exitCode: null, exitSignal: null, streamError: null, title: ''
    };
    this.terms.set(termId, term);
    stream.setEncoding('utf8');

    var pendingData = '';
    var flushScheduled = false;
    function flushTermData() {
      flushScheduled = false;
      var out = pendingData;
      pendingData = '';
      if (out) self.emit('term:data', { termId: termId, data: out });
    }
    function emitTermData(data) {
      pendingData += data;
      if (flushScheduled) return;
      flushScheduled = true;
      setImmediate(flushTermData);
    }
    stream.on('data', function (chunk) {
      emitTermData(String(chunk));
    });
    stream.stderr.on('data', function (chunk) {
      emitTermData(String(chunk));
    });
    stream.on('exit', function (code, signal) {
      term.exitCode = code;
      term.exitSignal = signal;
    });
    stream.on('error', function (err) {
      term.streamError = err;
    });
    function finishTerm(message) {
      if (pendingData) flushTermData();
      if (term.closed) return;
      term.closed = true;
      self.terms.delete(termId);
      self._release(session, token);
      self.emit('term:exit', {
        termId: termId,
        sessionId: session.id,
        connectionId: session.connectionId,
        code: term.exitCode,
        signal: term.exitSignal,
        message: message || (term.streamError ? (term.streamError.message || String(term.streamError)) : (session.state === 'closed' ? 'SSH 连接已断开' : ''))
      });
    }
    term._finish = finishTerm;
    stream.on('close', function () {
      finishTerm();
    });

    return { termId: termId, sessionId: session.id };
  }

  writeTerm(termId, data) {
    var t = this.terms.get(termId);
    if (!t || t.closed) return false;
    if (typeof data !== 'string' || data.length === 0 || data.length > 1024 * 1024) return false;
    try {
      t.stream.write(Buffer.from(data, 'utf8'));
      return true;
    } catch (e) {
      return false;
    }
  }

  resizeTerm(termId, cols, rows, width, height) {
    var t = this.terms.get(termId);
    if (!t || t.closed) return;
    try {
      t.stream.setWindow(
        Math.max(5, Math.min(200, parseInt(rows, 10) || 24)),
        Math.max(20, Math.min(500, parseInt(cols, 10) || 80)),
        Math.max(0, parseInt(height, 10) || 0),
        Math.max(0, parseInt(width, 10) || 0)
      );
    } catch (e) {}
  }

  closeTerm(termId) {
    var t = this.terms.get(termId);
    if (!t) return;
    try { t.stream.end(); } catch (e) {}
    // 若服务器不回应关闭，兜底释放
    var self = this;
    setTimeout(function () {
      if (!t.closed) {
        try { t.stream.destroy(); } catch (e) {}
        if (typeof t._finish === 'function') t._finish('会话已关闭');
      }
    }, 1500);
  }

  // ==================== SFTP 通道 ====================

  async openSftp(options) {
    var session = await this.acquire(options.sessionId, options.connectionId, options.secret, options.jump);
    session.pending++;
    var sftp;
    try {
      sftp = await new Promise(function (resolve, reject) {
        session.client.sftp(function (err, s) {
          if (err) reject(err); else resolve(s);
        });
      });
    } catch (e) {
      session.pending = Math.max(0, session.pending - 1);
      if (session.channels.size === 0) this.closeSession(session.id);
      throw new AppError('SFTP_FAILED', '打开 SFTP 通道失败: ' + (e.message || e));
    }
    session.pending = Math.max(0, session.pending - 1);
    var sftpId = crypto.randomUUID();
    var token = this._hold(session);
    var self = this;
    var entry = { id: sftpId, sessionId: session.id, connectionId: session.connectionId, sftp: sftp, token: token, session: session, closed: false };
    this.sfts.set(sftpId, entry);
    sftp.on('close', function () {
      if (entry.closed) return;
      entry.closed = true;
      self.sfts.delete(sftpId);
      self._release(session, token);
      self.emit('sftp:closed', { sftpId: sftpId });
    });
    sftp.on('error', function (err) {
      MyLog.warn('sftp channel error', err.message);
    });
    return { sftpId: sftpId, sessionId: session.id, connectionId: session.connectionId || '' };
  }

  /** 在已有会话上临时打开 SFTP 子通道解析路径（如远程主目录），不长期占用会话 */
  async homeDir(sessionId) {
    var session = this.sessions.get(sessionId);
    if (!session || session.state !== 'ready') throw new AppError('SESSION_CLOSED', 'SSH 会话已关闭');
    return await new Promise(function (resolve, reject) {
      session.client.sftp(function (err, sftp) {
        if (err) { reject(new AppError('SFTP_FAILED', '打开 SFTP 通道失败: ' + (err.message || err))); return; }
        sftp.realpath('.', function (err2, real) {
          try { sftp.end(); } catch (e) {}
          if (err2) reject(new AppError('SFTP_FAILED', '读取远程主目录失败: ' + (err2.message || err2)));
          else resolve(real);
        });
      });
    });
  }

  getSftp(sftpId) {
    var e = this.sfts.get(sftpId);
    if (!e || e.closed) throw new AppError('SFTP_CLOSED', 'SFTP 会话已关闭');
    return e;
  }

  closeSftp(sftpId) {
    var e = this.sfts.get(sftpId);
    if (!e) return;
    try { e.sftp.end(); } catch (err) {}
    var self = this;
    setTimeout(function () {
      if (!e.closed) {
        e.closed = true;
        self.sfts.delete(sftpId);
        try { e.sftp.destroy(); } catch (err2) {}
        self._release(e.session, e.token);
        self.emit('sftp:closed', { sftpId: sftpId });
      }
    }, 600);
  }
}

module.exports = { SshSessionManager, defaultAgentPath, expandLocalPath };
