'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Vault } = require('../module/vault');
const batch = require('../module/connection_batch');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-batch-test-'));
}

function fakeSafeStorage() {
  return {
    isEncryptionAvailable: function () { return true; },
    encryptString: function (str) { return Buffer.from('SAFE::' + str, 'utf8'); },
    decryptString: function (buf) {
      var s = Buffer.from(buf).toString('utf8');
      if (s.indexOf('SAFE::') !== 0) throw new Error('bad safe storage data');
      return s.slice(6);
    },
    getSelectedStorageBackend: function () { return 'gnome_libsecret'; }
  };
}

async function newVault() {
  var dir = tmpDir();
  var v = new Vault({
    file: path.join(dir, 'vault.json'),
    safeStorage: fakeSafeStorage(),
    platform: 'win32',
    getMaterial: function () { return 'device-material-A'; },
    scrypt: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }
  });
  await v.init();
  return v;
}

function byName(v, name) {
  return v.listConnections().find(function (c) { return c.name === name; });
}

test('batch: 文本导出包含表头、不包含明文密码与共用密码来源', async function () {
  var v = await newVault();
  var base = v.upsertConnection({ name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'secret-123' });
  var web = v.upsertConnection({ name: 'web', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  var text = v.exportConnectionsText();
  assert.equal(/^#/m.test(text), false, '导出文本不包含重复注释');
  assert.match(text, /^id \| 名称 \| 分组 \| 主机 \| 端口 \| 用户名 \| 认证方式 \| 私钥路径 \| Agent路径 \| 密码 \| 密码同 \| 保险箱 \| 跳板机 \| X11转发 \| X11显示/m);
  assert.equal(text.indexOf('secret-123'), -1);
  var lines = text.split('\n').filter(function (l) { return l.indexOf(base.id) === 0; });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\| base \| .*\| password \|/);
  var webLine = text.split('\n').find(function (l) { return l.indexOf(web.id) === 0; });
  assert.ok(webLine.trimEnd().endsWith('| root@10.0.0.1 | N |  | N |'));

  // 导出的文本可以原样重新保存
  var res = v.applyConnectionBatch(text, {});
  assert.deepEqual({ created: res.created, updated: res.updated, deleted: res.deleted }, { created: 0, updated: 2, deleted: 0 });
  assert.equal(v.getConnectionForConnect(web.id).secret.password, 'secret-123');
});

test('batch: 保险箱列支持导出、导入与移动，锁定保险箱时阻止写入', async function () {
  var v = await newVault();
  var text = [
    'id | 名称 | 分组 | 主机 | 端口 | 用户名 | 认证方式 | 私钥路径 | Agent路径 | 密码 | 密码同 | 保险箱',
    ' | normal | 组 | 10.0.10.1 | 22 | root | password |  |  | n-pass |  | N',
    ' | secret | 组 | 10.0.10.2 | 22 | root | password |  |  | s-pass |  | Y',
    ' | shared | 组 | 10.0.10.3 | 22 | root | password |  |  |  | root@10.0.10.2 | Y'
  ].join('\n');
  var res = v.applyConnectionBatch(text, {});
  assert.equal(res.created, 3);
  var normal = byName(v, 'normal');
  var secret = byName(v, 'secret');
  var shared = byName(v, 'shared');
  assert.equal(normal.inVault, false);
  assert.equal(secret.inVault, true);
  assert.equal(shared.inVault, true);
  assert.equal(v.getConnectionForConnect(secret.id).secret.password, 's-pass');
  assert.equal(v.getConnectionForConnect(shared.id).secret.password, 's-pass');
  assert.equal(v.vaultPayload.secrets[secret.id].password, 's-pass');
  assert.equal(v.normalPayload.secrets[secret.id], undefined);

  // 导出带“保险箱”列，且不包含明文密码；重新导入后保持标识
  var exported = v.exportConnectionsText();
  assert.match(exported, /\| 保险箱/);
  assert.equal(exported.includes('s-pass'), false);
  var secretLine = exported.split('\n').find(function (l) { return l.indexOf(secret.id) === 0; });
  assert.ok(secretLine.trimEnd().endsWith('| Y |  | N |'));
  var normalLine = exported.split('\n').find(function (l) { return l.indexOf(normal.id) === 0; });
  assert.ok(normalLine.trimEnd().endsWith('| N |  | N |'));
  var re = v.applyConnectionBatch(exported, {});
  assert.equal(re.updated, 3);
  assert.equal(byName(v, 'secret').inVault, true);
  assert.equal(v.getConnectionForConnect(secret.id).secret.password, 's-pass');

  // 锁定时批量修改/新增保险箱连接需要先解锁，普通连接仍可批量修改
  await v.setMasterPassword('', 'master-pass-1');
  v.lockVault();
  v.applyConnectionBatch('id | 名称\n' + normal.id + ' | normal-2', {});
  assert.equal(byName(v, 'normal-2').inVault, false);
  assert.throws(function () {
    v.applyConnectionBatch('id | 名称 | 保险箱\n' + normal.id + ' | normal-2 | Y', {});
  }, function (e) { return e.code === 'VAULT_LOCKED'; });
  assert.throws(function () {
    v.applyConnectionBatch('名称 | 主机 | 用户名 | 密码 | 保险箱\nnewv | 10.0.10.4 | root | np | Y', {});
  }, function (e) { return e.code === 'VAULT_LOCKED'; });

  // 未包含保险箱列的旧格式文本更新现有连接时保持原标识
  await v.unlockWithMaster('master-pass-1');
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名\n' + secret.id + ' | secret-2 | 10.0.10.2 | root', {});
  assert.equal(byName(v, 'secret-2').inVault, true);
  assert.equal(v.getConnectionForConnect(secret.id).secret.password, 's-pass');

  // 在普通区与保险箱之间移动连接时，密码跟随迁移
  v.applyConnectionBatch('id | 名称 | 保险箱\n' + normal.id + ' | normal-2 | Y', {});
  assert.equal(byName(v, 'normal-2').inVault, true);
  assert.equal(v.normalPayload.secrets[normal.id], undefined);
  assert.equal(v.vaultPayload.secrets[normal.id].password, 'n-pass');
  v.applyConnectionBatch('id | 名称 | 保险箱\n' + normal.id + ' | normal-2 | N', {});
  assert.equal(byName(v, 'normal-2').inVault, false);
  assert.equal(v.normalPayload.secrets[normal.id].password, 'n-pass');
  assert.equal(v.vaultPayload.secrets[normal.id], undefined);

  // 支持“放入保险箱”别名与小写 y/n，非法值报错
  var alias = v.applyConnectionBatch('名称 | 主机 | 用户名 | 密码 | 放入保险箱\nalias-v | 10.0.10.5 | root | ap | y', {});
  assert.equal(alias.created, 1);
  assert.equal(byName(v, 'alias-v').inVault, true);
  var bad = batch.parse('名称 | 主机 | 用户名 | 放入保险箱\nx | 10.0.10.6 | root | 是', []);
  assert.ok(bad.errors.some(function (e) { return e.includes('“保险箱”列只支持填写 Y 或 N'); }));
});

test('batch: 新建多个主机并共用指定主机密码，来源改密码后自动同步', async function () {
  var v = await newVault();
  var text = [
    '# 测试环境批量导入',
    'id | 名称 | 分组 | 主机 | 端口 | 用户名 | 认证方式 | 私钥路径 | Agent路径 | 密码 | 密码同',
    ' | test-base | 测试 | 10.0.0.1 | 22 | root | password |  |  | test-pass | ',
    ' | test-web1 | 测试 | 10.0.0.2 | 2222 | root | password |  |  |  | root@10.0.0.1',
    ' | test-web2 | 测试 | 10.0.0.3 |  | root | 密码 |  |  |  | root@10.0.0.2',
    ' | test-db | 数据库 | 10.0.0.4 | 22 | tester | password |  |  |  | root@10.0.0.1'
  ].join('\n');
  var res = v.applyConnectionBatch(text, {});
  assert.equal(res.created, 4);
  var base = byName(v, 'test-base');
  var web1 = byName(v, 'test-web1');
  var web2 = byName(v, 'test-web2');
  var db = byName(v, 'test-db');
  assert.equal(base.hasPassword, true);
  assert.equal(web1.passwordFrom, base.id);
  assert.equal(web1.hasPassword, true);
  assert.equal(web2.port, 22);
  assert.equal(web2.passwordFrom, web1.id);
  assert.equal(db.passwordFrom, base.id);

  // 新主机不保存自己的明文副本，连接时动态解析来源密码（支持链式共用）
  assert.equal(v.getConnectionForConnect(base.id).secret.password, 'test-pass');
  assert.equal(v.getConnectionForConnect(web1.id).secret.password, 'test-pass');
  assert.equal(v.getConnectionForConnect(web2.id).secret.password, 'test-pass');
  assert.equal(v.getConnectionForConnect(db.id).secret.password, 'test-pass');
  assert.equal(v.normalPayload.secrets[web1.id], undefined);
  assert.equal(v.normalPayload.secrets[web2.id], undefined);
  assert.equal(v.normalPayload.secrets[db.id], undefined);

  // 来源连接通过普通编辑改密码，共用主机立即跟随
  v.upsertConnection({ id: base.id, name: 'test-base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'changed-pass' });
  assert.equal(v.getConnectionForConnect(web1.id).secret.password, 'changed-pass');
  assert.equal(v.getConnectionForConnect(web2.id).secret.password, 'changed-pass');

  // 批量文本中修改来源密码（留空表头只改密码），其他列保持不变
  var patch = [
    'id | 名称 | 密码',
    base.id + ' | test-base | patched-pass'
  ].join('\n');
  var res2 = v.applyConnectionBatch(patch, {});
  assert.equal(res2.updated, 1);
  assert.equal(v.getConnectionForConnect(base.id).secret.password, 'patched-pass');
  assert.equal(v.getConnectionForConnect(web2.id).secret.password, 'patched-pass');

  // 解除共用（密码同留空）后不再拥有来源密码
  var unlink = 'id | 名称 | 密码同\n' + web1.id + ' | test-web1 | ';
  v.applyConnectionBatch(unlink, {});
  assert.equal(byName(v, 'test-web1').passwordFrom, '');
  assert.equal(byName(v, 'test-web1').hasPassword, false);
  assert.equal(v.getConnectionForConnect(web1.id).secret.password, undefined);
  // web2 仍共用 web1；web1 已无密码，因此 web2 也无有效密码
  assert.equal(v.getConnectionForConnect(web2.id).secret.password, undefined);

  // 再次给 web1 设密码，web2 跟随
  v.applyConnectionBatch('id | 名称 | 密码\n' + web1.id + ' | test-web1 | own-pass', {});
  assert.equal(v.getConnectionForConnect(web2.id).secret.password, 'own-pass');
});

test('batch: 密码列 留空保持不变 / - 清除 / 新值覆盖；删除连接清理共用引用', async function () {
  var v = await newVault();
  v.applyConnectionBatch([
    'id | 名称 | 主机 | 用户名 | 密码',
    ' | base | 10.0.0.1 | root | p1'
  ].join('\n'), {});
  var base = byName(v, 'base');
  v.applyConnectionBatch([
    'id | 名称 | 主机 | 用户名 | 密码 | 密码同',
    ' | linked | 10.0.0.2 | root |  | root@10.0.0.1'
  ].join('\n'), {});
  var linked = byName(v, 'linked');

  // 留空保持
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码\n' + base.id + ' | base | 10.0.0.1 | root | ', {});
  assert.equal(v.getConnectionForConnect(base.id).secret.password, 'p1');
  // 新值覆盖
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码\n' + base.id + ' | base | 10.0.0.1 | root | p2', {});
  assert.equal(v.getConnectionForConnect(base.id).secret.password, 'p2');
  assert.equal(v.getConnectionForConnect(linked.id).secret.password, 'p2');
  // - 清除
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码\n' + base.id + ' | base | 10.0.0.1 | root | -', {});
  assert.equal(v.getConnectionForConnect(base.id).secret.password, undefined);
  assert.equal(byName(v, 'base').hasPassword, false);
  assert.equal(v.getConnectionForConnect(linked.id).secret.password, undefined);

  // 删除来源连接时，其他连接的密码同引用被清理
  v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'p3' });
  v.deleteConnection(base.id);
  assert.equal(byName(v, 'linked').passwordFrom, '');
  assert.equal(v.getConnectionForConnect(linked.id).secret.password, undefined);

  // 批量删除：deleteMissing 生效并清理引用
  var keepId = linked.id;
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码\n' + keepId + ' | linked | 10.0.0.2 | root | keep-pass', {});
  var src = byName(v, 'linked');
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码 | 密码同\n | child | 10.0.0.3 | root |  | root@10.0.0.2', {});
  var child = byName(v, 'child');
  var delRejected = false;
  try {
    v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码 | 密码同\n' + child.id + ' | child | 10.0.0.3 | root |  | root@10.0.0.2', { deleteMissing: true });
  } catch (e) { delRejected = e.code === 'BATCH_INVALID' && /本次编辑中被移除/.test(e.message); }
  assert.equal(delRejected, true);
  // 去掉对已删除来源的引用后可以正常批量删除，并清理其他连接上的引用
  var del = v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码 | 密码同\n' + child.id + ' | child | 10.0.0.3 | root |  | ', { deleteMissing: true });
  assert.equal(del.deleted, 1);
  assert.equal(byName(v, 'linked'), undefined);
  assert.equal(byName(v, 'child').passwordFrom, '');
  assert.equal(src.id, keepId);
});

test('batch: 跳板机与 X11 转发列支持导出导入、校验引用并清理失效引用', async function () {
  var v = await newVault();
  v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码\n | jump | 10.0.0.9 | root | jp\n | target | 10.0.0.10 | root | tp', {});
  var jump = byName(v, 'jump');
  var target = byName(v, 'target');

  var res = v.applyConnectionBatch('id | 跳板机 | X11转发 | X11显示\n' + target.id + ' | ' + jump.id + ' | Y | :0', {});
  assert.equal(res.updated, 1);
  var updated = byName(v, 'target');
  assert.equal(updated.jumpConnectionId, jump.id);
  assert.equal(updated.x11Forward, true);
  assert.equal(updated.x11Display, ':0');
  assert.equal(byName(v, 'jump').x11Forward, false);

  // 导出带列名与三列值，重新导入保持原值
  var exported = v.exportConnectionsText();
  assert.match(exported, /^id \| .*\| 保险箱 \| 跳板机 \| X11转发 \| X11显示/m);
  var targetLine = exported.split('\n').find(function (l) { return l.indexOf(target.id) === 0; });
  assert.ok(targetLine.includes('| ' + jump.id + ' | Y | :0'));
  var re = v.applyConnectionBatch(exported, {});
  assert.equal(re.updated, 2);
  assert.equal(byName(v, 'target').jumpConnectionId, jump.id);
  assert.equal(byName(v, 'target').x11Display, ':0');

  // 循环引用通过批量保存拒绝且不落盘
  assert.throws(function () {
    v.applyConnectionBatch('id | 名称 | 主机 | 用户名 | 密码 | 跳板机\n' + jump.id + ' | jump | 10.0.0.9 | root |  | ' + target.id, {});
  }, function (e) { return e.code === 'BATCH_INVALID' && /循环引用/.test(e.message); });
  assert.equal(byName(v, 'jump').jumpConnectionId, '');

  // 不存在的跳板机、非 SSH 跳板机、非法 X11 标记与地址
  var missing = batch.parse('id | 跳板机\n' + target.id + ' | missing-id', [jump, target]);
  assert.ok(missing.errors.some(function (e) { return e.includes('跳板机连接不存在'); }));
  var vnc = v.upsertConnection({ name: 'v', protocol: 'vnc', host: '10.0.0.20', port: 5900, username: 'root', authType: 'password' }, { password: 'v' });
  var nonSsh = batch.parse('id | 跳板机\n' + target.id + ' | ' + vnc.id, [jump, target, vnc]);
  assert.ok(nonSsh.errors.some(function (e) { return e.includes('跳板机必须是 SSH 连接'); }));
  var badFlag = batch.parse('名称 | 主机 | 用户名 | 密码 | X11转发\nx | 10.0.0.30 | root | p | maybe', []);
  assert.ok(badFlag.errors.some(function (e) { return e.includes('“X11转发”列只支持填写 Y 或 N'); }));
  var badDisplay = batch.parse('名称 | 主机 | 用户名 | 密码 | X11显示\nx | 10.0.0.30 | root | p | bad display', []);
  assert.ok(badDisplay.errors.some(function (e) { return e.includes('“X11显示”地址不能包含空白或控制字符'); }));

  // 删除跳板机连接时，依赖它的连接自动解除跳板机引用
  v.deleteConnection(jump.id);
  assert.equal(byName(v, 'target').jumpConnectionId, '');
});

test('batch: Tab 分隔、引号转义、无表头默认列顺序与校验错误', async function () {
  // Tab 分隔（Excel 粘贴）+ 引号包含分隔符的密码
  var v = await newVault();
  var tsv = [
    '名称\t分组\t主机\t端口\t用户名\t认证方式\t私钥路径\tAgent路径\t密码\t密码同',
    'tab-host\t组A\t10.0.1.1\t2200\troot\tpassword\t\t\t"p|a""ss"\t',
    'tab-share\t组A\t10.0.1.2\t22\troot\tpassword\t\t\t\troot@10.0.1.1'
  ].join('\n');
  var parsed = batch.parse(tsv, []);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0].passwordRaw, 'p|a"ss');
  assert.equal(parsed.items[1].refItemIndex, 0);
  v.applyConnectionBatch(tsv, {});
  assert.equal(v.getConnectionForConnect(byName(v, 'tab-share').id).secret.password, 'p|a"ss');

  // 无表头按默认列顺序
  var noHeader = ' | plain | g | 10.0.2.1 | 22 | u | password |  |  | pw | ';
  var p2 = batch.parse(noHeader, []);
  assert.deepEqual(p2.errors, []);
  assert.equal(p2.items[0].profile.host, '10.0.2.1');
  assert.equal(p2.items[0].passwordRaw, 'pw');

  // 错误：密码同与密码同时填写、找不到来源、非密码认证共用、id 不存在、非法端口
  var bad = [
    'id | 名称 | 主机 | 端口 | 用户名 | 认证方式 | 密码 | 密码同',
    ' | a | 10.0.3.1 | 22 | root | password | p | root@10.0.3.2',
    ' | b | 10.0.3.2 | 22 | root | password |  | missing@10.0.3.9',
    ' | c | 10.0.3.3 | 22 | root | key |  | root@10.0.3.1',
    'nope | d | 10.0.3.4 | 22 | root | password |  | ',
    ' | e | 10.0.3.5 | 70000 | root | password |  | ',
    ' | f | 10.0.3.6 | 22 | root | password |  | 10.0.3.1',
    ' | g | 10.0.3.7 | 22 | root | password |  | root@10.0.3.7'
  ].join('\n');
  var badParsed = batch.parse(bad, []);
  assert.ok(badParsed.errors.some(function (e) { return e.includes('只能填写一项'); }));
  assert.ok(badParsed.errors.some(function (e) { return e.includes('找不到连接：missing@10.0.3.9'); }));
  assert.ok(badParsed.errors.some(function (e) { return e.includes('只有密码认证支持'); }));
  assert.ok(badParsed.errors.some(function (e) { return e.includes('id 不存在'); }));
  assert.ok(badParsed.errors.some(function (e) { return e.includes('端口必须在 1-65535 之间'); }));
  assert.ok(badParsed.errors.some(function (e) { return e.includes('只支持“用户名@主机”格式'); }));
  assert.ok(badParsed.errors.some(function (e) { return e.includes('“密码同”不能指向自身'); }));
  assert.throws(function () { v.applyConnectionBatch(bad, {}); }, function (e) { return e.code === 'BATCH_INVALID'; });

  // 错误：循环引用与对应行号
  var cycle = [
    'id | 名称 | 主机 | 用户名 | 认证方式 | 密码同',
    ' | a | 10.0.4.1 | root | password | root@10.0.4.2',
    ' | b | 10.0.4.2 | root | password | root@10.0.4.1'
  ].join('\n');
  var cycleParsed = batch.parse(cycle, []);
  assert.ok(cycleParsed.errors.some(function (e) { return e.includes('循环引用'); }));

  // 错误：用户名@主机匹配到多个连接
  var v2 = await newVault();
  v2.applyConnectionBatch('id | 名称 | 主机 | 端口 | 用户名 | 密码\n | dup1 | 10.0.5.1 | 22 | root | p\n | dup2 | 10.0.5.1 | 2200 | root | p\n | uniq | 10.0.5.2 | 22 | root | p', {});
  var dupParsed = batch.parse('名称 | 主机 | 用户名 | 认证方式 | 密码同\nx | 10.0.5.3 | root | password | root@10.0.5.1', v2.listConnections());
  assert.ok(dupParsed.errors.some(function (e) { return e.includes('匹配到多个连接'); }));
  // 唯一的 用户名@主机 可以精确指定
  var uniqParsed = batch.parse('名称 | 主机 | 用户名 | 认证方式 | 密码同\nx | 10.0.5.3 | root | password | root@10.0.5.2', v2.listConnections());
  assert.deepEqual(uniqParsed.errors, []);
});

test('sharing: 单连接编辑直接输入新密码会解除共用，来源 rememberPassword=false 时共用失效', async function () {
  var v = await newVault();
  var base = v.upsertConnection({ name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'p1' });
  var web = v.upsertConnection({ name: 'web', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.equal(byName(v, 'web').hasPassword, true);
  // 单连接保存时未输入密码且保留 passwordFrom，则保持共用
  v.upsertConnection({ id: web.id, name: 'web2', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.equal(v.getConnectionForConnect(web.id).secret.password, 'p1');
  // 直接输入新密码 -> 解除共用并保存自己的密码
  var updated = v.upsertConnection({ id: web.id, name: 'web2', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, { password: 'own' });
  assert.equal(updated.passwordFrom, '');
  assert.equal(v.getConnectionForConnect(web.id).secret.password, 'own');
  // 来源关闭“保存密码”后，共用主机不再有可用密码
  v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password', rememberPassword: false }, {});
  var web3 = v.upsertConnection({ name: 'web3', host: '10.0.0.3', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  assert.equal(v.getConnectionForConnect(web3.id).secret.password, undefined);
  assert.equal(byName(v, 'web3').hasPassword, false);
  // passwordFrom 指向自身被拒绝
  assert.throws(function () {
    v.upsertConnection({ id: base.id, name: 'base', host: '10.0.0.1', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  }, /不能是连接自身/);
});
