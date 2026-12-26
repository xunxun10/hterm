'use strict';

/**
 * 远程 SSH 层次自动探测：
 * - 通过已有 SSH 连接打开独立的 exec 通道，读取远程主机上的进程树（Linux /proc，
 *   其他 Unix 回退到 ps），不读取、不解析终端键盘输入；
 * - 定位当前终端对应的登录 Shell，再查找其前台子进程里真正运行的交互式 ssh / dbclient；
 * - 对检测到的 ssh 进程 argv 执行远程 `ssh -G`，解析 ~/.ssh/config 中的 HostName / User / Port；
 * - 同时支持嵌套控制连接上对更深一层交互式 Shell 的识别，从而自动发现 A → B → C 多层链路。
 */

const SshArgv = require('./ssh_argv');

var SHELL_NAMES = {
  sh: true, bash: true, zsh: true, fish: true, dash: true, ash: true,
  ksh: true, mksh: true, pdksh: true, tcsh: true, csh: true, nu: true,
  elvish: true, pwsh: true, powershell: true, cmd: true
};

var SSH_NAMES = { ssh: true, dbclient: true };

function shellQuote(s) {
  var str = String(s === undefined || s === null ? '' : s);
  return "'" + str.replace(/'/g, "'\\''") + "'";
}

/**
 * 生成在远程 POSIX Shell 上执行的探测脚本。
 * 脚本只读取 /proc 或 ps 输出，不修改系统状态，也不向终端写入任何内容。
 */
function buildProbeCommand() {
  var script = [
    'printf "HTSTART %s %s %s\\n" "$$" "$(id -un 2>/dev/null)" "$(cut -d" " -f1 /proc/uptime 2>/dev/null)"',
    'if [ -r /proc/$$/stat ]; then',
    '  hz=$(getconf CLK_TCK 2>/dev/null || printf 100)',
    '  printf "HTHZ %s\\n" "$hz"',
    '  for d in /proc/[0-9]*; do',
    '    p=${d#/proc/}',
    '    [ -r "$d/stat" ] || continue',
    '    IFS= read -r s < "$d/stat" 2>/dev/null || continue',
    '    rest=${s##*) }',
    '    set -- $rest',
    '    [ $# -ge 20 ] || continue',
    '    comm=""; IFS= read -r comm < "$d/comm" 2>/dev/null',
    '    tty=$(readlink "$d/fd/0" 2>/dev/null)',
    '    cwd=$(readlink "$d/cwd" 2>/dev/null)',
    '    printf "HTPROC\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$p" "$2" "$3" "$6" "$1" "$20" "$comm" "$tty" "$cwd"',
    '    cat "$d/cmdline" 2>/dev/null',
    '    printf "\\036\\n"',
    '  done',
    'else',
    '  if ps -eo pid=,ppid=,tty=,stat=,etimes=,args= >/dev/null 2>&1; then',
    '    printf "HTMODE ps1\\n"',
    '    ps -eo pid=,ppid=,tty=,stat=,etimes=,args=',
    '  else',
    '    printf "HTMODE ps2\\n"',
    '    ps -axo pid=,ppid=,tty=,stat=,etime=,command=',
    '  fi',
    'fi',
    'printf "HTEND\\n"'
  ].join('\n');
  return 'sh -c ' + shellQuote(script);
}

function normalizeTty(raw) {
  var s = String(raw || '').trim();
  if (!s || s === '?' || s === '-' || s === '??' || s === 'not a tty') return '';
  if (s.indexOf('pipe:') === 0 || s.indexOf('socket:') === 0 || s.indexOf('/dev/null') === 0) return '';
  if (s.indexOf('/dev/') === 0) s = s.slice(5);
  if (s.indexOf('dev/') === 0) s = s.slice(4);
  if (s === 'console' || s === 'tty' || s.indexOf('pts/') === 0 || s.indexOf('tty') === 0 || s.indexOf('vt') === 0) return s;
  return '';
}

function isTtyProcess(p) {
  return !!(p && normalizeTty(p.tty));
}

function baseName(s) {
  var str = String(s || '').trim();
  if (!str) return '';
  var parts = str.split(/[\/\\]/);
  return parts[parts.length - 1] || '';
}

function isShellName(name) {
  var n = baseName(name).toLowerCase();
  if (n.charAt(0) === '-') n = n.slice(1);
  return !!SHELL_NAMES[n];
}

function isSshdName(name) {
  var n = baseName(name).toLowerCase();
  return n === 'sshd' || n === 'sshd-session' || n.indexOf('sshd') === 0 || n === 'dropbear';
}

function isShellProcess(p) {
  if (!p) return false;
  if (isShellName(p.comm)) return true;
  return Array.isArray(p.argv) && p.argv.length > 0 && isShellName(p.argv[0]);
}

function isSshProcess(p) {
  if (!p) return false;
  var comm = baseName(p.comm).toLowerCase();
  if (SSH_NAMES[comm]) return true;
  if (!Array.isArray(p.argv) || !p.argv.length) return false;
  var exe = baseName(p.argv[0]).toLowerCase();
  if (exe.slice(-4) === '.exe') exe = exe.slice(0, -4);
  return !!SSH_NAMES[exe];
}

function buildTree(processes) {
  var map = new Map();
  var children = new Map();
  (processes || []).forEach(function (p) { map.set(p.pid, p); });
  (processes || []).forEach(function (p) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  });
  return { map: map, children: children };
}

function descendantsOf(tree, pid) {
  var out = [];
  var seen = new Set([pid]);
  var queue = [{ pid: pid, depth: 0 }];
  while (queue.length) {
    var cur = queue.shift();
    var kids = tree.children.get(cur.pid) || [];
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (seen.has(k.pid)) continue;
      seen.add(k.pid);
      var item = { process: k, depth: cur.depth + 1 };
      out.push(item);
      queue.push({ pid: k.pid, depth: cur.depth + 1 });
    }
  }
  return out;
}

function ancestorPids(tree, pid) {
  var out = new Set();
  var cur = pid;
  var guard = 0;
  while (cur && guard++ < 512) {
    var p = tree.map.get(cur);
    if (!p) break;
    var pp = p.ppid;
    if (!pp || pp === cur || out.has(pp)) break;
    out.add(pp);
    cur = pp;
  }
  return out;
}

function depthFrom(tree, rootPid, pid) {
  var cur = pid;
  var depth = 0;
  var guard = 0;
  while (cur && cur !== rootPid && guard++ < 512) {
    var p = tree.map.get(cur);
    if (!p) return 9999;
    cur = p.ppid;
    depth++;
  }
  return cur === rootPid ? depth : 9999;
}

function nearestAncestor(tree, pid, pred) {
  var cur = pid;
  var guard = 0;
  var first = true;
  while (cur && guard++ < 512) {
    var p = tree.map.get(cur);
    if (!p) return null;
    if (!first && pred(p)) return p;
    first = false;
    if (!p.ppid || p.ppid === cur) return null;
    cur = p.ppid;
  }
  return null;
}

function parseStartEpoch(receivedAt, uptime, startTicks, hz) {
  var rate = Number(hz) || 100;
  var st = Number(startTicks);
  if (!uptime || !st || rate <= 0) return 0;
  var age = Math.max(0, Number(uptime) - st / rate);
  return Math.round(receivedAt - age * 1000);
}

function parseProcRecord(buf, text, headerLine, contentStart, contentEnd, receivedAt, uptime, hz) {
  var fields = headerLine.split('\t');
  // HTPROC pid ppid pgrp tpgid stat startTicks comm tty cwd
  if (fields.length < 8) return null;
  var pid = parseInt(fields[1], 10);
  var ppid = parseInt(fields[2], 10);
  if (!pid || !ppid) return null;
  var pgrp = parseInt(fields[3], 10) || 0;
  var tpgid = parseInt(fields[4], 10) || 0;
  var stat = String(fields[5] || '').trim();
  var startTicks = parseInt(fields[6], 10) || 0;
  var comm = String(fields[7] || '').trim();
  var tty = normalizeTty(fields.length > 8 ? fields[8] : '');
  var cwd = fields.length > 9 ? Buffer.from(String(fields[9] || ''), 'latin1').toString('utf8') : '';
  if (cwd && (cwd.charAt(0) !== '/' || /[\x00-\x1f\x7f]/.test(cwd) || / \(deleted\)$/.test(cwd))) cwd = '';
  var args = [];
  if (contentEnd > contentStart) {
    var raw = buf.subarray(contentStart, contentEnd).toString('utf8');
    args = raw.split('\u0000').filter(function (s) { return s.length > 0; });
  }
  if (!comm && args.length) comm = baseName(args[0]);
  if (!comm) return null;
  return {
    pid: pid, ppid: ppid, pgrp: pgrp, tpgid: tpgid, stat: stat,
    state: stat.charAt(0) || '',
    comm: comm, tty: tty, cwd: cwd, argv: args,
    startMs: parseStartEpoch(receivedAt, uptime, startTicks, hz)
  };
}

function parseDurationSeconds(raw) {
  var s = String(raw || '').trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  var days = 0;
  var dash = s.indexOf('-');
  if (dash >= 0) {
    days = parseInt(s.slice(0, dash), 10) || 0;
    s = s.slice(dash + 1);
  }
  var parts = s.split(':').map(function (x) { return parseInt(x, 10) || 0; });
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  return days * 86400 + (parts[0] || 0);
}

function splitPsArgs(raw) {
  var s = String(raw || '').trim();
  var out = [];
  var cur = '';
  var quote = '';
  var has = false;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    if (quote) {
      if (ch === quote) quote = '';
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) { out.push(cur); cur = ''; has = false; }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

function parseProbeOutput(input, receivedAt) {
  var buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'latin1');
  var text = buf.toString('latin1');
  var startIdx = text.indexOf('HTSTART ');
  if (startIdx < 0) return null;
  var startLineEnd = text.indexOf('\n', startIdx);
  if (startLineEnd < 0) return null;
  var startParts = text.slice(startIdx, startLineEnd).split(/\s+/);
  var selfPid = parseInt(startParts[1], 10) || 0;
  var user = startParts[2] || '';
  var uptime = parseFloat(startParts[3] || '') || 0;
  var now = typeof receivedAt === 'number' ? receivedAt : Date.now();

  var hzIdx = text.indexOf('HTHZ ', startLineEnd);
  var modeIdx = text.indexOf('HTMODE ', startLineEnd);
  var procIdx = text.indexOf('HTPROC\t', startLineEnd);
  var isProc = procIdx >= 0 || (hzIdx >= 0 && (modeIdx < 0 || hzIdx < modeIdx));
  var processes = [];
  var hz = 100;
  var mode = '';

  if (isProc) {
    mode = 'proc';
    var pos = hzIdx >= 0 ? hzIdx : startLineEnd + 1;
    var len = text.length;
    while (pos < len) {
      while (pos < len && text.charAt(pos) === '\n') pos++;
      if (text.indexOf('HTHZ ', pos) === pos) {
        var hzEnd = text.indexOf('\n', pos);
        if (hzEnd < 0) break;
        hz = parseInt(text.slice(pos + 5, hzEnd), 10) || 100;
        pos = hzEnd + 1;
        continue;
      }
      if (text.indexOf('HTPROC\t', pos) === pos) {
        var lineEnd = text.indexOf('\n', pos);
        if (lineEnd < 0) break;
        var rs = text.indexOf('\x1e', lineEnd + 1);
        if (rs < 0) rs = len;
        var rec = parseProcRecord(buf, text, text.slice(pos, lineEnd), lineEnd + 1, rs, now, uptime, hz);
        if (rec) processes.push(rec);
        pos = rs + 1;
        continue;
      }
      if (text.indexOf('HTEND', pos) === pos) break;
      var nextNl = text.indexOf('\n', pos);
      if (nextNl < 0) break;
      pos = nextNl + 1;
    }
  } else if (modeIdx >= 0) {
    var modeEnd = text.indexOf('\n', modeIdx);
    if (modeEnd < 0) return null;
    mode = text.slice(modeIdx + 7, modeEnd).trim() === 'ps2' ? 'ps2' : 'ps1';
    var body = text.slice(modeEnd + 1);
    var endIdx = body.indexOf('\nHTEND');
    if (endIdx >= 0) body = body.slice(0, endIdx);
    else if (body.indexOf('HTEND') === 0) body = '';
    var lines = body.split(/\r?\n/);
    lines.forEach(function (line) {
      if (!line.trim()) return;
      var m;
      if (mode === 'ps1') {
        m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
      } else {
        m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
      }
      if (!m) return;
      var pid = parseInt(m[1], 10);
      var ppid = parseInt(m[2], 10);
      var tty = normalizeTty(m[3]);
      var stat = m[4];
      var ageSec = parseDurationSeconds(m[5]);
      var argv = splitPsArgs(m[6]);
      if (!pid || !ppid || !argv.length) return;
      processes.push({
        pid: pid, ppid: ppid, pgrp: 0, tpgid: 0, stat: stat,
        state: stat.charAt(0) || '', comm: baseName(argv[0]),
        tty: tty, argv: argv, startMs: Math.round(now - ageSec * 1000)
      });
    });
  } else {
    return null;
  }

  return { selfPid: selfPid, user: user, uptime: uptime, hz: hz, mode: mode, processes: processes };
}

function findBaseShell(snapshot, cachedPid) {
  if (!snapshot || !Array.isArray(snapshot.processes)) return null;
  var tree = buildTree(snapshot.processes);
  if (cachedPid) {
    var cached = tree.map.get(cachedPid);
    if (cached && isShellProcess(cached) && isTtyProcess(cached) && cached.state !== 'Z') return cached;
  }
  var self = tree.map.get(snapshot.selfPid);
  if (!self) return null;
  var selfAncestors = ancestorPids(tree, self.pid);
  selfAncestors.add(self.pid);
  var selfDesc = new Set(descendantsOf(tree, self.pid).map(function (x) { return x.process.pid; }));
  var sshd = nearestAncestor(tree, self.pid, function (p) { return isSshdName(p.comm) || isSshdName(baseName((p.argv || [])[0])); });
  var candidates = [];
  if (sshd) {
    descendantsOf(tree, sshd.pid).forEach(function (item) {
      var p = item.process;
      if (selfAncestors.has(p.pid) || selfDesc.has(p.pid)) return;
      if (p.state === 'Z') return;
      if (!isTtyProcess(p) || !isShellProcess(p)) return;
      candidates.push({ proc: p, depth: item.depth });
    });
    if (candidates.length) {
      candidates.sort(function (a, b) {
        if (a.depth !== b.depth) return a.depth - b.depth;
        if (a.proc.startMs !== b.proc.startMs) return a.proc.startMs - b.proc.startMs;
        return a.proc.pid - b.proc.pid;
      });
      return candidates[0].proc;
    }
  }
  // 非 OpenSSH sshd 或进程树异常时的回退：选与探测进程启动时间最接近的带 TTY Shell
  var fallback = [];
  tree.map.forEach(function (p) {
    if (selfAncestors.has(p.pid) || selfDesc.has(p.pid) || p.state === 'Z') return;
    if (isTtyProcess(p) && isShellProcess(p)) fallback.push(p);
  });
  if (!fallback.length) return null;
  fallback.sort(function (a, b) {
    var da = self.startMs && a.startMs ? Math.abs(a.startMs - self.startMs) : Infinity;
    var db = self.startMs && b.startMs ? Math.abs(b.startMs - self.startMs) : Infinity;
    return da - db;
  });
  return fallback[0];
}

function findNestedShell(snapshot, options) {
  options = options || {};
  if (!snapshot || !Array.isArray(snapshot.processes)) return null;
  var tree = buildTree(snapshot.processes);
  if (options.cachedPid) {
    var cached = tree.map.get(options.cachedPid);
    if (cached && isShellProcess(cached) && isTtyProcess(cached) && cached.state !== 'Z') return cached;
  }
  var self = tree.map.get(snapshot.selfPid);
  var selfAncestors = self ? ancestorPids(tree, self.pid) : new Set();
  if (self) selfAncestors.add(self.pid);
  var selfDesc = self ? new Set(descendantsOf(tree, self.pid).map(function (x) { return x.process.pid; })) : new Set();
  var all = [];
  var underSshd = [];
  tree.map.forEach(function (p) {
    if (selfAncestors.has(p.pid) || selfDesc.has(p.pid) || p.state === 'Z') return;
    if (!isTtyProcess(p) || !isShellProcess(p)) return;
    all.push(p);
    var anc = ancestorPids(tree, p.pid);
    for (var ap of anc) {
      var a = tree.map.get(ap);
      if (a && (isSshdName(a.comm) || isSshdName(baseName((a.argv || [])[0])))) { underSshd.push(p); break; }
    }
  });
  var candidates = underSshd.length ? underSshd : all;
  if (!candidates.length) return null;
  if (options.startHintMs) {
    var hint = Number(options.startHintMs) || 0;
    candidates.sort(function (a, b) {
      var da = a.startMs ? Math.abs(a.startMs - hint) : Infinity;
      var db = b.startMs ? Math.abs(b.startMs - hint) : Infinity;
      if (da !== db) return da - db;
      return b.pid - a.pid;
    });
    return candidates[0];
  }
  candidates.sort(function (a, b) {
    if (a.startMs !== b.startMs) return b.startMs - a.startMs;
    return b.pid - a.pid;
  });
  return candidates[0];
}

function findChildSsh(snapshot, shellPid) {
  if (!snapshot || !Array.isArray(snapshot.processes) || !shellPid) return null;
  var tree = buildTree(snapshot.processes);
  var shell = tree.map.get(shellPid);
  if (!shell) return null;
  var shellTty = normalizeTty(shell.tty);
  var candidates = [];
  descendantsOf(tree, shellPid).forEach(function (item) {
    var p = item.process;
    if (p.state === 'Z' || !isSshProcess(p)) return;
    var inv = SshArgv.parseSshArgv(p.argv);
    if (!inv) return;
    var pTty = normalizeTty(p.tty);
    if (shellTty && pTty && shellTty !== pTty) return;
    if (shellTty && !pTty) return;
    // 有进程组 / 前台进程组信息时，只接受前台运行的 ssh（过滤 ssh -f / 后台隧道等）
    if (p.pgrp && p.tpgid && p.pgrp !== p.tpgid) return;
    candidates.push({ proc: p, depth: item.depth, invocation: inv });
  });
  if (!candidates.length) return null;
  candidates.sort(function (a, b) {
    if (a.proc.startMs !== b.proc.startMs) return b.proc.startMs - a.proc.startMs;
    if (a.depth !== b.depth) return b.depth - a.depth;
    return b.proc.pid - a.proc.pid;
  });
  var best = candidates[0];
  return {
    pid: best.proc.pid, argv: best.proc.argv.slice(), comm: best.proc.comm,
    tty: normalizeTty(best.proc.tty), startMs: best.proc.startMs || 0,
    depth: best.depth, invocation: best.invocation
  };
}

function isValidHost(host) {
  var h = String(host || '').trim();
  if (!h || h.length > 512) return false;
  if (/[\s\x00-\x1f]/.test(h)) return false;
  if (/[\/@]/.test(h)) return false;
  if (h.charAt(0) === '-') return false;
  return true;
}

function isValidUser(user) {
  var u = String(user || '').trim();
  if (!u || u.length > 256) return false;
  if (/[\s\x00-\x1f@]/.test(u)) return false;
  return true;
}

function parseSshGOutput(text) {
  var out = { hostname: '', user: '', port: 0, proxyJump: '', proxyCommand: '' };
  var lines = String(text || '').split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (!line) continue;
    var m = /^([a-z0-9]+)\s+(.*)$/i.exec(line);
    if (!m) continue;
    var key = m[1].toLowerCase();
    var val = m[2].trim();
    if (key === 'hostname') out.hostname = val;
    else if (key === 'user') out.user = val;
    else if (key === 'port') out.port = parseInt(val, 10) || 0;
    else if (key === 'proxyjump') out.proxyJump = val.toLowerCase() === 'none' ? '' : val;
    else if (key === 'proxycommand') out.proxyCommand = val.toLowerCase() === 'none' ? '' : val;
  }
  if (out.port && (out.port < 1 || out.port > 65535)) out.port = 0;
  return out;
}

/**
 * 将结构化进程快照编码为探测脚本的输出格式（用于测试与模拟服务器）。
 */
function encodeProcSnapshot(snapshot) {
  var parts = [];
  parts.push(Buffer.from('HTSTART ' + (snapshot.selfPid || 0) + ' ' + (snapshot.user || '') + ' ' + (snapshot.uptime || 0) + '\n', 'latin1'));
  parts.push(Buffer.from('HTHZ ' + (snapshot.hz || 100) + '\n', 'latin1'));
  (snapshot.processes || []).forEach(function (p) {
    var tty = p.tty && p.tty.charAt(0) === '/' ? p.tty : (p.tty ? '/dev/' + p.tty : '');
    var header = ['HTPROC', p.pid, p.ppid, p.pgrp || 0, p.tpgid || 0, p.stat || 'S', p.startTicks || 0, p.comm || baseName((p.argv || [])[0]), tty, p.cwd || ''].join('\t') + '\n';
    parts.push(Buffer.from(header, 'utf8'));
    if (p.argv && p.argv.length) {
      parts.push(Buffer.from(p.argv.join('\u0000') + '\u0000', 'utf8'));
    }
    parts.push(Buffer.from('\x1e\n', 'latin1'));
  });
  parts.push(Buffer.from('HTEND\n', 'latin1'));
  return Buffer.concat(parts);
}

module.exports = {
  shellQuote: shellQuote,
  buildProbeCommand: buildProbeCommand,
  parseProbeOutput: parseProbeOutput,
  parseSshGOutput: parseSshGOutput,
  findBaseShell: findBaseShell,
  findNestedShell: findNestedShell,
  findChildSsh: findChildSsh,
  normalizeTty: normalizeTty,
  isValidHost: isValidHost,
  isValidUser: isValidUser,
  parseDurationSeconds: parseDurationSeconds,
  encodeProcSnapshot: encodeProcSnapshot
};
