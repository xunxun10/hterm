'use strict';

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

function _readTrim(p) {
  try {
    return fs.readFileSync(p, 'utf8').trim();
  } catch (e) {
    return '';
  }
}

/**
 * 采集稳定的设备信息（不包含 IP、主机名等易变或被 DHCP 改变的值）。
 * 设备绑定只用于无法使用系统安全存储时的自动解锁兼容，不能替代主密码。
 */
function collectDeviceMaterial() {
  var parts = ['hterm-device-v1', process.platform, process.arch];
  var cpu = '';
  try { cpu = (os.cpus()[0] && os.cpus()[0].model) || ''; } catch (e) {}
  parts.push(cpu);

  if (process.platform === 'linux') {
    parts.push('machine-id:' + (_readTrim('/etc/machine-id') || _readTrim('/var/lib/dbus/machine-id')));
    parts.push('board:' + _readTrim('/sys/class/dmi/id/board_serial'));
    parts.push('uuid:' + _readTrim('/sys/class/dmi/id/product_uuid'));
    parts.push('dt-serial:' + _readTrim('/proc/device-tree/serial-number'));
    parts.push('dt-model:' + _readTrim('/proc/device-tree/model'));
  } else if (process.platform === 'win32') {
    var guid = '';
    try {
      var out = execFileSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore']
      });
      var m = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
      if (m) guid = m[1].trim();
    } catch (e) {}
    parts.push('machine-guid:' + guid);
    if (!guid) parts.push('fallback:' + os.homedir() + ':' + os.userInfo().username);
  } else {
    parts.push('fallback:' + os.homedir() + ':' + os.userInfo().username);
  }
  return parts.join('\n');
}

function materialDigest(material) {
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}

async function deriveDeviceKek(material, salt, core) {
  return core.deriveKey(material, salt, { N: 32768, r: 8, p: 1 });
}

module.exports = { collectDeviceMaterial, materialDigest, deriveDeviceKek };
