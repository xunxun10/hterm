'use strict';

/**
 * 批量连接配置的文本导入 / 导出：
 * - 每行一个连接，列之间用 `|` 或 Tab 分隔，支持双引号转义（""）
 * - 首行可保留中文表头，也可以删除表头按默认列顺序填写
 * - 以 # 开头的行为注释
 * - 「密码同」只接受 用户名@主机，实现多个主机共用密码
 */

const COLUMNS = ['id', 'name', 'group', 'host', 'port', 'username', 'authType', 'privateKeyPath', 'agent', 'password', 'passwordFrom', 'inVault', 'jumpConnectionId', 'x11Forward', 'x11Display'];

const HEADER_ROW = ['id', '名称', '分组', '主机', '端口', '用户名', '认证方式', '私钥路径', 'Agent路径', '密码', '密码同', '保险箱', '跳板机', 'X11转发', 'X11显示'];

const ALIASES = {
  'id': 'id', '编号': 'id',
  'name': 'name', '名称': 'name', '名字': 'name', '连接名': 'name',
  'group': 'group', '分组': 'group', '组': 'group',
  'host': 'host', '主机': 'host', '主机地址': 'host', '地址': 'host',
  'port': 'port', '端口': 'port',
  'username': 'username', 'user': 'username', '用户': 'username', '用户名': 'username',
  'authtype': 'authType', 'auth': 'authType', '认证': 'authType', '认证方式': 'authType',
  'privatekeypath': 'privateKeyPath', 'key': 'privateKeyPath', '私钥': 'privateKeyPath', '私钥路径': 'privateKeyPath', '私钥文件': 'privateKeyPath',
  'agent': 'agent', 'agent路径': 'agent', 'agentpath': 'agent',
  'password': 'password', '密码': 'password',
  'passwordfrom': 'passwordFrom', '密码同': 'passwordFrom', '共用密码': 'passwordFrom', 'passwordshare': 'passwordFrom', 'share': 'passwordFrom',
  'invault': 'inVault', 'vault': 'inVault', '保险箱': 'inVault', '放入保险箱': 'inVault', '保险箱标识': 'inVault',
  'jumpconnectionid': 'jumpConnectionId', 'jump': 'jumpConnectionId', '跳板机': 'jumpConnectionId', '跳板机id': 'jumpConnectionId', '跳板': 'jumpConnectionId',
  'x11forward': 'x11Forward', 'x11forwarding': 'x11Forward', 'x11转发': 'x11Forward', 'x11': 'x11Forward', '启用x11': 'x11Forward',
  'x11display': 'x11Display', 'x11显示': 'x11Display', 'x11显示地址': 'x11Display', 'x11displayaddress': 'x11Display', '本地x显示': 'x11Display'
};

const AUTH_MAP = {
  '': 'password', 'password': 'password', 'pwd': 'password', '密码': 'password',
  'key': 'key', '私钥': 'key', '密钥': 'key', '私钥文件': 'key', 'privatekey': 'key',
  'agent': 'agent', 'ssh-agent': 'agent', 'sshagent': 'agent'
};

function aliasOf(label) {
  var key = String(label || '').trim();
  if (!key) return '';
  var lower = key.toLowerCase();
  return ALIASES[key] || ALIASES[lower] || '';
}

function parseVaultFlag(raw) {
  var s = String(raw === undefined || raw === null ? '' : raw).trim().toUpperCase();
  if (!s) return undefined;
  if (s === 'Y') return true;
  if (s === 'N') return false;
  return null;
}

function isShareRef(value) {
  return /^[^@\s]+@[^@\s]+$/.test(String(value || ''));
}

function shareRefFor(connection) {
  if (!connection) return '';
  var ref = String(connection.username || '') + '@' + String(connection.host || '');
  return isShareRef(ref) ? ref : '';
}

function parseDelimited(line, sep) {
  var fields = [];
  var cur = '';
  var curQuoted = false;
  var inQuote = false;
  for (var i = 0; i < line.length; i++) {
    var ch = line.charAt(i);
    if (inQuote) {
      if (ch === '"') {
        if (line.charAt(i + 1) === '"') { cur += '"'; i++; }
        else inQuote = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"' && cur.trim() === '') {
      inQuote = true;
      curQuoted = true;
      cur = '';
    } else if (ch === sep) {
      fields.push(curQuoted ? cur : cur.trim());
      cur = '';
      curQuoted = false;
    } else {
      cur += ch;
    }
  }
  if (inQuote) return null;
  fields.push(curQuoted ? cur : cur.trim());
  return fields;
}

function detectSeparator(line) {
  if (line.indexOf('\t') >= 0) return '\t';
  if (line.indexOf('|') >= 0) return '|';
  return '';
}

function parseHeader(fields) {
  if (!fields || fields.length < 2) return null;
  var cols = [];
  var unknown = [];
  var known = 0;
  for (var i = 0; i < fields.length; i++) {
    var col = aliasOf(fields[i]);
    if (col) known++;
    else unknown.push(fields[i]);
    cols.push(col || null);
  }
  if (known < 2 || !cols[0]) return null;
  if (['id', 'name', 'host', 'username'].indexOf(cols[0]) < 0) return null;
  return { cols: cols, unknown: unknown };
}

function escapeField(value, sep) {
  var s = value === undefined || value === null ? '' : String(value);
  if (s === '') return '';
  var needQuote = s.indexOf('|') >= 0 || s.indexOf('\t') >= 0 || s.indexOf('"') >= 0 || /[\r\n]/.test(s) || /^\s|\s$/.test(s);
  if (!needQuote) return s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function serialize(connections) {
  var list = Array.isArray(connections) ? connections : [];
  var byId = {};
  list.forEach(function (c) { byId[c.id] = c; });
  var lines = [HEADER_ROW.join(' | ')];
  list.forEach(function (c) {
    var shareRef = '';
    if (c.passwordFrom) {
      var src = byId[c.passwordFrom];
      if (src) shareRef = shareRefFor(src);
      else shareRef = c.passwordFrom;
    }
    var row = [
      c.id || '',
      c.name || '',
      c.group || '',
      c.host || '',
      c.port || 22,
      c.username || '',
      c.authType || 'password',
      c.privateKeyPath || '',
      c.agent || '',
      '',
      shareRef,
      c.inVault ? 'Y' : 'N',
      c.jumpConnectionId || '',
      c.x11Forward ? 'Y' : 'N',
      c.x11Display || ''
    ];
    lines.push(row.map(function (v) { return escapeField(v, '|'); }).join(' | '));
  });
  return lines.join('\n') + '\n';
}

function parse(text, existingConnections, opts) {
  opts = opts || {};
  var existing = Array.isArray(existingConnections) ? existingConnections : [];
  var lines = String(text === undefined || text === null ? '' : text).split(/\r?\n/);
  var errors = [];
  var items = [];

  var existingById = {};
  existing.forEach(function (c) { existingById[c.id] = c; });
  var existingIdsInText = {};
  var seenIds = {};

  var headerCols = null;
  var headerSeen = false;
  var order = COLUMNS;

  for (var lineNo = 0; lineNo < lines.length; lineNo++) {
    var raw = lines[lineNo];
    var trimmed = raw.trim();
    if (!trimmed || trimmed.charAt(0) === '#') continue;
    var errPrefix = '第 ' + (lineNo + 1) + ' 行：';
    var sep = detectSeparator(raw);
    if (!sep) {
      errors.push(errPrefix + '缺少列分隔符（请使用 | 或 Tab 分隔字段）');
      continue;
    }
    var fields = parseDelimited(raw, sep);
    if (!fields) {
      errors.push(errPrefix + '双引号未闭合');
      continue;
    }
    if (!headerSeen) {
      headerSeen = true;
      var parsedHeader = parseHeader(fields);
      if (parsedHeader) {
        headerCols = parsedHeader.cols;
        if (parsedHeader.unknown.length) errors.push(errPrefix + '表头包含无法识别的列：' + parsedHeader.unknown.join('、'));
        var uniq = {};
        for (var h = 0; h < headerCols.length; h++) {
          var hc = headerCols[h];
          if (!hc) continue;
          if (uniq[hc]) errors.push(errPrefix + '表头列重复：' + fields[h]);
          uniq[hc] = true;
        }
        order = headerCols;
        continue;
      }
      order = COLUMNS;
    }
    if (fields.length > order.length) {
      errors.push(errPrefix + '列数（' + fields.length + '）超过' + (headerCols ? '表头' : '默认') + '列数（' + order.length + '）');
      continue;
    }
    var row = {};
    order.forEach(function (col, idx) { if (col) row[col] = fields[idx] === undefined ? '' : fields[idx]; });

    var id = row.id || '';
    var base = id ? existingById[id] : null;
    if (id && !base) {
      errors.push(errPrefix + 'id 不存在：' + id);
      continue;
    }
    if (id) {
      if (seenIds[id]) { errors.push(errPrefix + 'id 重复：' + id); continue; }
      seenIds[id] = true;
      existingIdsInText[id] = true;
    }

    function hasCol(col) { return order.indexOf(col) >= 0; }
    var host = hasCol('host') ? (row.host || '') : ((base && base.host) || '');
    var username = hasCol('username') ? (row.username || '') : ((base && base.username) || '');
    var portRaw = hasCol('port') && row.port !== undefined && row.port !== null ? String(row.port).trim() : '';
    var port = portRaw === '' ? ((base && base.port) || 22) : (/^\d+$/.test(portRaw) ? parseInt(portRaw, 10) : NaN);
    var authRaw = hasCol('authType') ? String(row.authType || '').trim().toLowerCase() : '';
    var authType = hasCol('authType') ? AUTH_MAP[authRaw] : ((base && base.authType) || 'password');
    var name = hasCol('name') ? (row.name || '') : ((base && base.name) || '');
    var group = hasCol('group') ? (row.group || '') : ((base && base.group) || '');
    var privateKeyPath = hasCol('privateKeyPath') ? (row.privateKeyPath || '') : ((base && base.privateKeyPath) || '');
    var agent = hasCol('agent') ? (row.agent || '') : ((base && base.agent) || '');
    var passwordRaw = hasCol('password') && row.password !== undefined ? row.password : '';
    var passwordFromRef = hasCol('passwordFrom') ? (row.passwordFrom || '') : '';
    var inVaultRaw = hasCol('inVault') ? String(row.inVault || '').trim() : '';
    var parsedInVault = hasCol('inVault') ? parseVaultFlag(inVaultRaw) : undefined;
    var inVault = parsedInVault === undefined ? !!(base && base.inVault) : parsedInVault;
    var jumpConnectionId = hasCol('jumpConnectionId') ? String(row.jumpConnectionId || '').trim() : ((base && base.jumpConnectionId) || '');
    var x11ForwardRaw = hasCol('x11Forward') ? String(row.x11Forward || '').trim() : '';
    var parsedX11Forward = hasCol('x11Forward') ? parseVaultFlag(x11ForwardRaw) : undefined;
    var x11Forward = parsedX11Forward === undefined ? !!(base && base.x11Forward) : parsedX11Forward;
    var x11Display = hasCol('x11Display') ? String(row.x11Display || '').trim() : ((base && base.x11Display) || '');
    var lineErrors = [];

    var protocol = (base && base.protocol) || 'ssh';
    if (protocol !== 'ssh') {
      jumpConnectionId = '';
      x11Forward = false;
      x11Display = '';
    }
    if (!host) lineErrors.push('主机不能为空');
    else if (/[\s\u0000-\u001f]/.test(host)) lineErrors.push('主机地址包含非法字符');
    if (!username && protocol !== 'vnc') lineErrors.push('用户名不能为空');
    else if (/\s/.test(username)) lineErrors.push('用户名不能包含空格');
    if (!Number.isInteger(port) || port < 1 || port > 65535) lineErrors.push('端口必须在 1-65535 之间');
    if (host.charAt(0) === '-' || username.charAt(0) === '-') lineErrors.push('主机名和用户名不能以 - 开头');
    if (!authType) lineErrors.push('不支持的认证方式：' + row.authType + '（可选 password / key / agent）');
    if (authType === 'key' && !privateKeyPath) lineErrors.push('私钥认证需要填写私钥路径');
    if (authType && authType !== 'password' && passwordFromRef) lineErrors.push('只有密码认证支持“密码同”');
    if (passwordFromRef && passwordRaw && passwordRaw !== '-') lineErrors.push('“密码”和“密码同”只能填写一项');
    if (passwordFromRef && !isShareRef(passwordFromRef)) lineErrors.push('“密码同”只支持“用户名@主机”格式');
    if (passwordFromRef && passwordFromRef === username + '@' + host) lineErrors.push('“密码同”不能指向自身');
    if (parsedInVault === null) lineErrors.push('“保险箱”列只支持填写 Y 或 N');
    if (parsedX11Forward === null) lineErrors.push('“X11转发”列只支持填写 Y 或 N');
    if (x11Display && /[\s\u0000-\u001f\u007f]/.test(x11Display)) lineErrors.push('“X11显示”地址不能包含空白或控制字符');
    if (x11Display.length > 255) lineErrors.push('“X11显示”地址过长');
    if (jumpConnectionId) {
      if (jumpConnectionId === id || (base && jumpConnectionId === base.id)) lineErrors.push('跳板机不能是连接自身');
      var jumpExisting = existingById[jumpConnectionId];
      if (!jumpExisting) lineErrors.push('跳板机连接不存在：' + jumpConnectionId);
      else if ((jumpExisting.protocol || 'ssh') !== 'ssh') lineErrors.push('跳板机必须是 SSH 连接：' + jumpConnectionId);
    }
    if (!name) name = (username ? username + '@' : '') + host;
    if (lineErrors.length) {
      lineErrors.forEach(function (m) { errors.push(errPrefix + m); });
      continue;
    }

    var item = {
      line: lineNo + 1,
      id: id,
      isNew: !id,
      profile: {
        name: name, group: group, host: host, port: port, username: username,
        authType: authType, privateKeyPath: privateKeyPath, agent: agent, inVault: !!inVault,
        jumpConnectionId: jumpConnectionId, x11Forward: x11Forward, x11Display: x11Display
      },
      passwordRaw: passwordRaw,
      passwordFromRef: passwordFromRef,
      jumpConnectionId: jumpConnectionId,
      refItemIndex: null,
      refExistingId: ''
    };
    items.push(item);
  }

  // 参考目标解析：把所有“最终生效”的连接（未改动的已有 + 文本中更新/新建）作为候选
  var entities = [];
  items.forEach(function (item, idx) {
    entities.push({
      kind: 'item', itemIndex: idx, id: item.id || '',
      name: item.profile.name, host: item.profile.host, port: item.profile.port, username: item.profile.username
    });
  });
  existing.forEach(function (c) {
    if (existingIdsInText[c.id]) return;
    entities.push({
      kind: 'existing', itemIndex: -1, id: c.id,
      name: String(c.name || '').trim() || (c.username + '@' + c.host),
      host: c.host, port: c.port || 22, username: c.username
    });
  });

  var deleteIds = [];
  if (opts.deleteMissing) {
    existing.forEach(function (c) { if (!existingIdsInText[c.id]) deleteIds.push(c.id); });
  }
  var deletedSet = {};
  deleteIds.forEach(function (id) { deletedSet[id] = true; });

  items.forEach(function (item) {
    if (item.jumpConnectionId && deletedSet[item.jumpConnectionId]) {
      errors.push('第 ' + item.line + ' 行：跳板机连接已在本次编辑中被移除：' + item.jumpConnectionId);
    }
  });

  items.forEach(function (item, idx) {
    if (!item.passwordFromRef) return;
    var ref = String(item.passwordFromRef).trim();
    var matchedEntities = [];
    entities.forEach(function (e) {
      if (e.kind === 'item' && e.itemIndex === idx) return;
      if (ref !== e.username + '@' + e.host) return;
      var exists = matchedEntities.some(function (x) { return x.kind === e.kind && x.itemIndex === e.itemIndex && x.id === e.id; });
      if (!exists) matchedEntities.push(e);
    });
    if (matchedEntities.length > 1) {
      errors.push('第 ' + item.line + ' 行：“密码同”匹配到多个连接（' + matchedEntities.map(function (e) {
        return e.username + '@' + e.host;
      }).join('、') + '），请确保用户名@主机唯一');
      return;
    }
    var matched = matchedEntities[0] || null;
    if (!matched) {
      errors.push('第 ' + item.line + ' 行：“密码同”找不到连接：' + ref + '（格式：用户名@主机）');
      return;
    }
    if (matched.kind === 'existing' && matched.id && deletedSet[matched.id]) {
      errors.push('第 ' + item.line + ' 行：“密码同”指向的连接已在本次编辑中被移除：' + ref);
      return;
    }
    if (matched.kind === 'item') item.refItemIndex = matched.itemIndex;
    else item.refExistingId = matched.id;
  });

  // 批量内部循环引用检测
  var visit = [];
  function findCycle(idx) {
    if (visit[idx] === 2) return false;
    if (visit[idx] === 1) return true;
    visit[idx] = 1;
    var next = items[idx].refItemIndex;
    // items 索引与 entities 中 item 顺序一致，但 items 可能因错误跳过行？refItemIndex 指向 items 数组索引
    if (next !== null && next !== undefined && items[next] && findCycle(next)) return true;
    visit[idx] = 2;
    return false;
  }
  for (var i = 0; i < items.length; i++) {
    if (items[i].refItemIndex !== null && findCycle(i)) {
      errors.push('第 ' + items[i].line + ' 行：“密码同”存在循环引用');
      break;
    }
  }

  return {
    items: items,
    deleteIds: deleteIds,
    errors: errors,
    existingIdsInText: existingIdsInText
  };
}

module.exports = { COLUMNS, HEADER_ROW, serialize, parse, parseDelimited, detectSeparator, aliasOf, isShareRef, shareRefFor };
