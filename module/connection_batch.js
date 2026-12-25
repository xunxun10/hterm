'use strict';

/**
 * 批量连接配置的文本导入 / 导出：
 * - 每行一个连接，列之间用 `|` 或 Tab 分隔，支持双引号转义（""）
 * - 首行可保留中文表头，也可以删除表头按默认列顺序填写
 * - 以 # 开头的行为注释
 * - 「密码同」可以填写另一个连接的 id、名称、用户名@主机 或 主机，实现多个主机共用密码
 */

const COLUMNS = ['id', 'name', 'group', 'host', 'port', 'username', 'authType', 'privateKeyPath', 'agent', 'password', 'passwordFrom'];

const HEADER_LINES = [
  '# HTerm 连接批量设置：每行一个连接，列之间用 | 或 Tab 分隔，双引号包裹含分隔符的内容',
  '# 列顺序：id | 名称 | 分组 | 主机 | 端口 | 用户名 | 认证方式 | 私钥路径 | Agent路径 | 密码 | 密码同',
  '# 认证方式：password / key / agent；密码留空表示不修改（新连接则不保存），填 - 表示清除已保存密码',
  '# 密码同：填写另一个连接的 id、名称、用户名@主机 或 主机，多个主机共用该连接的密码（修改来源密码后自动同步）',
  '# id 由程序维护，留空表示新建；删除行不会删除已有连接，除非勾选“删除文本中移除的已有连接”'
];

const HEADER_ROW = ['id', '名称', '分组', '主机', '端口', '用户名', '认证方式', '私钥路径', 'Agent路径', '密码', '密码同'];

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
  'passwordfrom': 'passwordFrom', '密码同': 'passwordFrom', '共用密码': 'passwordFrom', 'passwordshare': 'passwordFrom', 'share': 'passwordFrom'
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
  var nameCount = {};
  list.forEach(function (c) {
    var n = String(c.name || '').trim();
    if (n) nameCount[n] = (nameCount[n] || 0) + 1;
  });
  var byId = {};
  list.forEach(function (c) { byId[c.id] = c; });
  var lines = HEADER_LINES.concat([HEADER_ROW.join(' | ')]);
  list.forEach(function (c) {
    var shareRef = '';
    if (c.passwordFrom) {
      var src = byId[c.passwordFrom];
      if (src) {
        var srcName = String(src.name || '').trim();
        shareRef = (srcName && nameCount[srcName] === 1) ? srcName : src.id;
      } else {
        shareRef = c.passwordFrom;
      }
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
      shareRef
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
    var lineErrors = [];

    var protocol = (base && base.protocol) || 'ssh';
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
    if (passwordFromRef && id && passwordFromRef === id) lineErrors.push('“密码同”不能指向自身');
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
        authType: authType, privateKeyPath: privateKeyPath, agent: agent
      },
      passwordRaw: passwordRaw,
      passwordFromRef: passwordFromRef,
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

  items.forEach(function (item, idx) {
    if (!item.passwordFromRef) return;
    var ref = String(item.passwordFromRef).trim();
    var buckets = [[], [], [], []];
    entities.forEach(function (e) {
      if (e.kind === 'item' && e.itemIndex === idx) return;
      if (e.kind === 'existing' && e.id && e.id === ref) buckets[0].push(e);
      else if (e.name && e.name === ref) buckets[1].push(e);
      else if (ref === e.username + '@' + e.host || ref === e.username + '@' + e.host + ':' + e.port) buckets[2].push(e);
      else if (ref === e.host || ref === e.host + ':' + e.port) buckets[3].push(e);
    });
    var matched = null;
    for (var b = 0; b < buckets.length; b++) {
      if (!buckets[b].length) continue;
      var uniqEntities = [];
      buckets[b].forEach(function (e) {
        var exists = uniqEntities.some(function (x) { return x.kind === e.kind && x.itemIndex === e.itemIndex && x.id === e.id; });
        if (!exists) uniqEntities.push(e);
      });
      if (uniqEntities.length > 1) {
        errors.push('第 ' + item.line + ' 行：“密码同”匹配到多个连接（' + uniqEntities.map(function (e) {
          return e.name || e.host || e.id;
        }).join('、') + '），请改用 id 或 用户名@主机 指定');
        matched = null;
        buckets = [];
        break;
      }
      matched = uniqEntities[0];
      break;
    }
    if (!matched) {
      if (!errors.some(function (m) { return m.indexOf('第 ' + item.line + ' 行：“密码同”') === 0; })) {
        errors.push('第 ' + item.line + ' 行：“密码同”找不到连接：' + ref);
      }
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

module.exports = { COLUMNS, HEADER_ROW, HEADER_LINES, serialize, parse, parseDelimited, detectSeparator, aliasOf };
