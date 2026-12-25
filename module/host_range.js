'use strict';

const { AppError } = require('../util/errors');

/**
 * 主机地址范围解析：
 * - 普通主机名 / IP 原样返回
 * - IPv4 简写范围：192.168.1.1-30（末段范围），也支持 192.168.1-2.1-30 这种多段范围
 * - IPv4 完整范围：192.168.1.1-192.168.1.30
 * 展开结果按升序排列，一次最多展开 MAX_EXPANDED_HOSTS 个主机。
 */

const MAX_EXPANDED_HOSTS = 1024;

function parseOctet(part, label) {
  if (!/^\d{1,3}$/.test(part)) {
    throw new AppError('INVALID_HOST_RANGE', label + '不是有效的 IP 段：' + part);
  }
  var n = parseInt(part, 10);
  if (n < 0 || n > 255) {
    throw new AppError('INVALID_HOST_RANGE', label + '超出 0-255 范围：' + part);
  }
  return n;
}

function ipv4ToInt(parts) {
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function intToIpv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function expandSegment(seg, idx) {
  var label = '第 ' + (idx + 1) + ' 段';
  var m = /^(\d{1,3})(?:\s*-\s*(\d{1,3}))?$/.exec(seg);
  if (!m) {
    throw new AppError('INVALID_HOST_RANGE', '主机地址范围格式错误，示例：192.168.1.1-30 或 192.168.1.1-192.168.1.30');
  }
  var start = parseOctet(m[1], label);
  var end = m[2] === undefined ? start : parseOctet(m[2], label);
  if (end < start) {
    throw new AppError('INVALID_HOST_RANGE', label + '范围起始值不能大于结束值（' + m[1] + '-' + m[2] + '）');
  }
  var list = [];
  for (var n = start; n <= end; n++) list.push(n);
  return list;
}

function expandHosts(input) {
  var raw = String(input === undefined || input === null ? '' : input).trim();
  if (!raw) throw new AppError('INVALID_HOST', '主机地址不能为空');
  if (raw.indexOf('-') < 0) return [raw];

  // 完整 IPv4 范围：192.168.1.1-192.168.1.30
  var full = /^(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  if (full) {
    var a = full[1].split('.').map(function (s) { return parseOctet(s, '起始地址'); });
    var b = full[2].split('.').map(function (s) { return parseOctet(s, '结束地址'); });
    var start = ipv4ToInt(a);
    var end = ipv4ToInt(b);
    if (end < start) throw new AppError('INVALID_HOST_RANGE', '主机地址范围起始值不能大于结束值');
    var count = end - start + 1;
    if (count > MAX_EXPANDED_HOSTS) {
      throw new AppError('INVALID_HOST_RANGE', '一次最多展开 ' + MAX_EXPANDED_HOSTS + ' 个主机地址（当前 ' + count + ' 个）');
    }
    var out = [];
    for (var n = start; n <= end; n++) out.push(intToIpv4(n));
    return out;
  }

  // 简写 IPv4 范围：192.168.1.1-30、192.168.1-2.1-30（每一段都可以是 a-b）
  if (/^[\d.\-\s]+$/.test(raw)) {
    var segs = raw.split('.').map(function (s) { return s.trim(); });
    if (segs.length !== 4) {
      throw new AppError('INVALID_HOST_RANGE', '主机地址范围格式错误，示例：192.168.1.1-30 或 192.168.1.1-192.168.1.30');
    }
    var groups = segs.map(function (seg, idx) { return expandSegment(seg, idx); });
    var total = 1;
    groups.forEach(function (g) { total *= g.length; });
    if (total > MAX_EXPANDED_HOSTS) {
      throw new AppError('INVALID_HOST_RANGE', '一次最多展开 ' + MAX_EXPANDED_HOSTS + ' 个主机地址（当前 ' + total + ' 个）');
    }
    var hosts = [];
    groups[0].forEach(function (o1) {
      groups[1].forEach(function (o2) {
        groups[2].forEach(function (o3) {
          groups[3].forEach(function (o4) { hosts.push(o1 + '.' + o2 + '.' + o3 + '.' + o4); });
        });
      });
    });
    return hosts;
  }

  // 普通主机名（允许包含 -）
  return [raw];
}

module.exports = { expandHosts, MAX_EXPANDED_HOSTS };
