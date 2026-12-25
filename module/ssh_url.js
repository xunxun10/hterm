'use strict';

const net = require('net');

const MAX_URL_LENGTH = 2048;
const MAX_LINKS_PER_LAUNCH = 10;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const USER_RE = /^[A-Za-z0-9._-]{1,64}$/;

function fail(error) {
  return { ok: false, error: error };
}

/**
 * 解析浏览器/系统传入的 ssh:// 链接。
 * 只接受 ssh://[user[:password]@]host[:port]（允许一个结尾斜杠），
 * 密码会被忽略且不返回；路径、查询参数、片段一律拒绝，避免执行命令。
 */
function parseSshUrl(raw) {
  if (typeof raw !== 'string') return fail('链接格式无效');
  var input = raw.trim();
  if (input.length >= 2 && input.charAt(0) === '"' && input.charAt(input.length - 1) === '"') {
    input = input.slice(1, -1).trim();
  }
  if (!input) return fail('链接为空');
  if (input.length > MAX_URL_LENGTH) return fail('链接过长');
  if (!/^ssh:\/\//i.test(input)) return fail('仅支持 ssh:// 链接');
  // 拒绝控制字符与空白，防止参数拼接、换行或隐藏字符混入
  if (/[\u0000-\u0020\u007f]/.test(input)) return fail('链接包含非法字符');
  // 只允许 authority（可带一个结尾斜杠）；任何路径、查询、片段在 URL 规范化前就拒绝
  var afterScheme = input.slice(6);
  var delim = /[/?#]/.exec(afterScheme);
  if (delim && afterScheme.slice(delim.index) !== '/') {
    return fail('链接中不能携带路径、查询参数或命令');
  }

  var url;
  try { url = new URL(input); } catch (e) { return fail('链接格式无效'); }
  if (url.protocol !== 'ssh:') return fail('仅支持 ssh:// 链接');

  // 链接中的密码不接收、不使用（可能来自浏览器历史或网页静默投递），仅忽略并继续预填
  var ignoredPassword = !!url.password;

  // 只接受主机部分；路径、查询、片段一律拒绝，避免把命令或参数带入后续流程
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    return fail('链接中不能携带路径、查询参数或命令');
  }

  var host = url.hostname || '';
  if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') host = host.slice(1, -1);
  if (!host) return fail('链接缺少主机地址');
  if (net.isIP(host) === 0) {
    if (host.length > 253 || !HOST_RE.test(host)) return fail('主机地址包含不支持的字符');
  }
  host = host.toLowerCase();

  var port = 22;
  if (url.port !== '') {
    if (!/^\d{1,5}$/.test(url.port)) return fail('端口无效');
    port = parseInt(url.port, 10);
    if (port < 1 || port > 65535) return fail('端口必须在 1-65535 之间');
  }

  var username = '';
  if (url.username !== '') {
    try { username = decodeURIComponent(url.username); } catch (e) { return fail('用户名编码无效'); }
    if (!USER_RE.test(username) || username.charAt(0) === '-') return fail('用户名包含不支持的字符');
  }

  return { ok: true, target: { username: username, host: host, port: port }, ignoredPassword: ignoredPassword };
}

/** 从命令行参数中提取 ssh:// 链接并逐个解析，非 ssh:// 参数忽略 */
function extractSshLinks(args) {
  var out = [];
  if (!Array.isArray(args)) return out;
  for (var i = 0; i < args.length; i++) {
    var arg = args[i];
    if (typeof arg !== 'string') continue;
    var s = arg.trim();
    if (!/^ssh:\/\//i.test(s)) continue;
    out.push(parseSshUrl(s));
    if (out.length >= MAX_LINKS_PER_LAUNCH) break;
  }
  return out;
}

module.exports = { parseSshUrl: parseSshUrl, extractSshLinks: extractSshLinks, MAX_URL_LENGTH: MAX_URL_LENGTH };
