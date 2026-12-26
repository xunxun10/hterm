'use strict';

/**
 * 解析远程主机上实际运行的 ssh / dbclient 进程 argv（来自 /proc/<pid>/cmdline 或 ps）。
 * 不读取、不解析终端键盘输入；仅用于识别交互式 SSH 目标，并保留传给 `ssh -G`
 * 的配置参数以解析 ~/.ssh/config 中的 HostName / User / Port。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SshArgv = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // 带参数的 ssh 选项（与 OpenSSH 常用参数一致）
  var ARG_OPTS = 'BbcDEeFIiJLlmOoPpQRSWw';
  // 非交互式或仅查询配置的参数，不作为 SSH 层次目标
  var REJECT_FLAGS = 'NfGOVW';

  function stripBrackets(host) {
    var h = String(host || '').trim();
    if (h.length >= 2 && h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
    return h;
  }

  function validHost(host) {
    if (!host || host.length > 512) return false;
    if (/[\s\x00-\x1f]/.test(host)) return false;
    if (/[\/@]/.test(host)) return false;
    if (host.charAt(0) === '-') return false;
    if (host.charAt(0) === '[' || host.charAt(host.length - 1) === ']') return false;
    return true;
  }

  function validUser(user) {
    if (!user || user.length > 256) return false;
    if (/[\s\x00-\x1f@]/.test(user)) return false;
    return true;
  }

  function parseDestination(dest) {
    var s = String(dest || '').trim();
    if (!s) return null;
    var uri = /^ssh:\/\/(?:([^@\/]+)@)?(\[[^\]]+\]|[^:\/]+)(?::(\d+))?\/?$/.exec(s);
    if (uri) {
      var uriUser = uri[1] || '';
      var uriHost = stripBrackets(uri[2] || '');
      var uriPort = uri[3] ? parseInt(uri[3], 10) : 0;
      if (uriPort && (uriPort < 1 || uriPort > 65535)) return null;
      return { user: uriUser, host: uriHost, port: uriPort };
    }
    var user = '';
    var rest = s;
    var at = s.indexOf('@');
    if (at >= 0) {
      if (at === 0) return null;
      user = s.slice(0, at);
      rest = s.slice(at + 1);
      if (rest.indexOf('@') >= 0) return null;
    }
    rest = stripBrackets(rest);
    return { user: user, host: rest, port: 0 };
  }

  function parseSshArgv(argv) {
    if (!Array.isArray(argv) || argv.length < 2) return null;
    var cmd = String(argv[0] || '');
    if (!/(^|[\/\\])(ssh|dbclient)(\.exe)?$/i.test(cmd)) return null;
    var optArgs = [];
    var port = 0;
    var optUser = '';
    var proxyJump = '';
    var dest = null;
    var destArg = '';
    var endOpts = false;

    // 部分平台的 OpenSSH（如 GNU/Linux）允许把选项放在目标主机之后（例如 `ssh host -p 2222`）。
    // 选项统一收集到目标主机之前，再传给 `ssh -G`，目标主机之后的非选项仍视为远程命令。
    function consumeOption(a) {
      optArgs.push(a);
      var j = 1;
      while (j < a.length) {
        var c = a.charAt(j);
        if (REJECT_FLAGS.indexOf(c) >= 0) return false;
        if (ARG_OPTS.indexOf(c) >= 0) {
          var val;
          if (j + 1 < a.length) {
            val = a.slice(j + 1);
          } else {
            i++;
            if (i >= argv.length) return false;
            val = String(argv[i]);
            optArgs.push(val);
          }
          if (c === 'p') {
            if (!/^\d+$/.test(val)) return false;
            port = parseInt(val, 10);
            if (port < 1 || port > 65535) return false;
          } else if (c === 'l') {
            optUser = val;
          } else if (c === 'J') {
            proxyJump = val;
          }
          break;
        }
        j++;
      }
      return true;
    }

    for (var i = 1; i < argv.length; i++) {
      var a = String(argv[i]);
      if (!endOpts && a === '--') { endOpts = true; optArgs.push(a); continue; }
      if (!endOpts && a.charAt(0) === '-' && a.length > 1) {
        if (!consumeOption(a)) return null;
        continue;
      }
      if (dest) {
        // 目标主机之后出现非选项参数，说明是远程命令（非交互式 Shell）
        return null;
      }
      if (!a) return null;
      dest = parseDestination(a);
      if (!dest) return null;
      destArg = a;
    }

    if (!dest) return null;
    var host = stripBrackets(dest.host);
    if (!validHost(host)) return null;
    var username = dest.user || optUser || '';
    if (username && !validUser(username)) return null;
    var finalPort = port || dest.port || 22;
    if (finalPort < 1 || finalPort > 65535) return null;
    return {
      host: host,
      port: finalPort,
      username: username,
      proxyJump: proxyJump,
      configArgs: optArgs.concat([destArg])
    };
  }

  return { parseSshArgv: parseSshArgv };
});
