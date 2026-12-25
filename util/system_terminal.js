'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { AppError } = require('./errors');
const MyLog = require('./my_log');

function _exists(p) {
  try { return !!p && fs.existsSync(p); } catch (e) { return false; }
}

function _which(name) {
  var dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  var exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (var i = 0; i < dirs.length; i++) {
    for (var j = 0; j < exts.length; j++) {
      var p = path.join(dirs[i], name + exts[j]);
      if (_exists(p)) return p;
    }
  }
  return '';
}

function findGitBash() {
  if (process.platform !== 'win32') return null;
  var candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe')
  ];
  var gitExe = _which('git');
  if (gitExe) {
    var gitDir = path.dirname(gitExe);
    candidates.unshift(path.join(gitDir, 'bash.exe'));
    candidates.push(path.join(path.dirname(gitDir), 'bin', 'bash.exe'));
    candidates.push(path.join(path.dirname(gitDir), 'usr', 'bin', 'bash.exe'));
  }
  for (var i = 0; i < candidates.length; i++) {
    if (!_exists(candidates[i])) continue;
    var root1 = path.dirname(path.dirname(candidates[i]));
    var root2 = path.dirname(root1);
    var gitBash = [_exists(path.join(root1, 'git-bash.exe')) ? path.join(root1, 'git-bash.exe') : '',
      _exists(path.join(root2, 'git-bash.exe')) ? path.join(root2, 'git-bash.exe') : ''].filter(Boolean)[0] || '';
    return { bash: candidates[i], gitBash: gitBash };
  }
  return null;
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function _spawnDetached(program, args, options, verifyMs) {
  return new Promise(function (resolve, reject) {
    var child;
    try {
      child = spawn(program, args, Object.assign({ detached: true, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false }, options || {}));
    } catch (e) {
      reject(e);
      return;
    }
    var stderr = '';
    var settled = false;
    var timer = null;
    function ok() {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (child.stderr) child.stderr.destroy(); } catch (e) {}
      try { child.unref(); } catch (e) {}
      resolve();
    }
    function bad(err) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { if (child.stderr) child.stderr.destroy(); } catch (e) {}
      reject(err);
    }
    if (child.stderr) child.stderr.on('data', function (c) { if (stderr.length < 2048) stderr += c.toString(); });
    child.on('error', bad);
    child.on('exit', function (code) {
      if (code === 0) ok();
      else bad(new Error(program + ' exited with code ' + code + (stderr.trim() ? ': ' + stderr.trim() : '')));
    });
    timer = setTimeout(ok, verifyMs || 700);
  });
}

async function openSystemTerminal(profile) {
  var port = parseInt(profile.port, 10) || 22;
  var sshArgs = ['-p', String(port), profile.username + '@' + profile.host];
  var errors = [];

  if (process.platform === 'win32') {
    var git = findGitBash();
    if (git && git.gitBash) {
      var cmd = 'exec ssh ' + ['-p', String(port), profile.username + '@' + profile.host].map(shellQuote).join(' ');
      try {
        await _spawnDetached(git.gitBash, ['-c', cmd], {}, 900);
        return { terminal: 'Git Bash', executable: git.gitBash };
      } catch (e) {
        errors.push('Git Bash: ' + e.message);
      }
    }
    if (_which('ssh') || (git && git.bash)) {
      if (git && git.bash && !_which('ssh')) {
        try {
          await _spawnDetached(git.bash, ['-c', 'exec ssh ' + sshArgs.map(shellQuote).join(' ')], { windowsHide: false }, 500);
          return { terminal: 'Git Bash', executable: git.bash };
        } catch (e) {
          errors.push('Git Bash: ' + e.message);
        }
      }
      try {
        await _spawnDetached('cmd.exe', ['/c', 'start', '', 'ssh'].concat(sshArgs), { windowsHide: false }, 700);
        return { terminal: '命令提示符', executable: 'cmd.exe' };
      } catch (e) {
        errors.push('cmd: ' + e.message);
      }
    }
    throw new AppError('NO_SYSTEM_TERMINAL', '未找到系统 ssh 或 Git Bash，无法打开外部终端' + (errors.length ? ' (' + errors.join('; ') + ')' : ''));
  }

  if (!_which('ssh')) {
    throw new AppError('NO_SYSTEM_SSH', '系统未安装 ssh 客户端，无法打开外部终端');
  }

  var candidates = [
    { cmd: 'deepin-terminal', args: ['-e', 'ssh'].concat(sshArgs) },
    { cmd: 'gnome-terminal', args: ['--', 'ssh'].concat(sshArgs) },
    { cmd: 'konsole', args: ['-e', 'ssh'].concat(sshArgs) },
    { cmd: 'xfce4-terminal', args: ['-e', 'ssh ' + sshArgs.map(shellQuote).join(' ')] },
    { cmd: 'mate-terminal', args: ['-e', 'ssh ' + sshArgs.map(shellQuote).join(' ')] },
    { cmd: 'qterminal', args: ['-e', 'ssh'].concat(sshArgs) },
    { cmd: 'lxterminal', args: ['-e', 'ssh ' + sshArgs.map(shellQuote).join(' ')] },
    { cmd: 'x-terminal-emulator', args: ['-e', 'ssh'].concat(sshArgs) },
    { cmd: 'xterm', args: ['-e', 'ssh'].concat(sshArgs) }
  ];
  for (var i = 0; i < candidates.length; i++) {
    var c = candidates[i];
    if (!_which(c.cmd)) continue;
    try {
      await _spawnDetached(c.cmd, c.args, { cwd: os.homedir() }, 700);
      MyLog.info('opened system terminal', c.cmd);
      return { terminal: c.cmd, executable: c.cmd };
    } catch (e) {
      errors.push(c.cmd + ': ' + e.message);
    }
  }
  throw new AppError('NO_SYSTEM_TERMINAL', '未找到可用的系统终端模拟器（已检查 deepin-terminal/gnome-terminal/konsole/x-terminal-emulator/xterm 等）' +
    (errors.length ? ': ' + errors.join('; ') : ''));
}

module.exports = { openSystemTerminal, findGitBash, _which };
