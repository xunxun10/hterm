'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const hostRange = require('../module/host_range');
const { Vault } = require('../module/vault');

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

async function newVault(dir) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-range-test-'));
  var v = new Vault({
    file: path.join(dir, 'vault.json'),
    safeStorage: fakeSafeStorage(),
    platform: 'win32',
    getMaterial: function () { return 'device-material-A'; },
    scrypt: { N: 1024, r: 8, p: 1, maxmem: 32 * 1024 * 1024 }
  });
  await v.init();
  return { v: v, dir: dir };
}

test('host range: 展开 IPv4 简写、完整范围与多段范围', function () {
  assert.deepEqual(hostRange.expandHosts('192.168.1.1-3'), ['192.168.1.1', '192.168.1.2', '192.168.1.3']);
  assert.deepEqual(hostRange.expandHosts('192.168.1.1-192.168.1.3'), ['192.168.1.1', '192.168.1.2', '192.168.1.3']);
  assert.deepEqual(hostRange.expandHosts('192.168.1-2.3-4'), [
    '192.168.1.3', '192.168.1.4', '192.168.2.3', '192.168.2.4'
  ]);
  assert.deepEqual(hostRange.expandHosts('192.168.1.1-1'), ['192.168.1.1']);
  assert.deepEqual(hostRange.expandHosts('192.168.1.1 - 3'), ['192.168.1.1', '192.168.1.2', '192.168.1.3']);
  // 普通主机名（含 -）不受影响
  assert.deepEqual(hostRange.expandHosts('web-01.example.com'), ['web-01.example.com']);
  assert.deepEqual(hostRange.expandHosts('web-1-2'), ['web-1-2']);
  assert.throws(function () { hostRange.expandHosts('10-20-30-40'); }, /格式错误/);
  assert.throws(function () { hostRange.expandHosts(''); }, /主机地址不能为空/);
  assert.throws(function () { hostRange.expandHosts('192.168.1.30-1'); }, /起始值不能大于结束值/);
  assert.throws(function () { hostRange.expandHosts('192.168.1.1-300'); }, /超出 0-255/);
  assert.throws(function () { hostRange.expandHosts('192.168.1.1-'); }, /格式错误/);
  assert.throws(function () { hostRange.expandHosts('1-30'); }, /格式错误/);
  assert.throws(function () { hostRange.expandHosts('10.0.0.1-10.0.4.1'); }, /一次最多展开 1024/);
});

test('host range: 新建连接自动展开为多个连接并保存凭据', async function () {
  var env = await newVault();
  var v = env.v;
  var res = v.upsertConnection({
    name: 'web', group: '测试', host: '192.168.1.1-3', port: 2222,
    username: 'root', authType: 'password'
  }, { password: 'shared-pw' });
  assert.equal(res.created, 3);
  assert.deepEqual(res.hosts, ['192.168.1.1', '192.168.1.2', '192.168.1.3']);
  var list = v.listConnections();
  assert.equal(list.length, 3);
  assert.deepEqual(list.map(function (c) { return c.name; }), ['web-1', 'web-2', 'web-3']);
  assert.deepEqual(list.map(function (c) { return c.host; }), ['192.168.1.1', '192.168.1.2', '192.168.1.3']);
  var ids = new Set(list.map(function (c) { return c.id; }));
  assert.equal(ids.size, 3);
  list.forEach(function (c) {
    assert.equal(c.port, 2222);
    assert.equal(c.group, '测试');
    assert.equal(c.hasPassword, true);
    assert.equal(v.getConnectionForConnect(c.id).secret.password, 'shared-pw');
  });
  assert.equal(res.connections.length, 3);

  // 未填写名称时按“用户名@主机”命名
  var res2 = v.upsertConnection({ host: '10.0.0.1-2', username: 'tester', authType: 'password', rememberPassword: false }, { password: 'no-save' });
  assert.equal(res2.created, 2);
  assert.deepEqual(res2.connections.map(function (c) { return c.name; }), ['tester@10.0.0.1', 'tester@10.0.0.2']);
  assert.equal(res2.connections[0].hasPassword, false);

  // 非同一 /24 的完整范围用 1..N 序号命名
  var res3 = v.upsertConnection({ name: 'node', host: '10.0.0.254-10.0.1.1', username: 'root', authType: 'agent' }, {});
  assert.equal(res3.created, 4);
  assert.deepEqual(res3.connections.map(function (c) { return c.name; }), ['node-1', 'node-2', 'node-3', 'node-4']);

  // 编辑已有连接时不允许范围写法，且失败不会新增连接
  var before = v.listConnections().length;
  assert.throws(function () {
    v.upsertConnection({ id: list[0].id, name: 'web', host: '192.168.1.10-12', username: 'root', authType: 'password' }, {});
  }, /编辑已有连接时主机地址不支持范围格式/);
  assert.throws(function () {
    v.upsertConnection({ host: '192.168.1.300-301', username: 'root', authType: 'password' }, {});
  }, /超出 0-255/);
  assert.equal(v.listConnections().length, before);
});

test('host range: 批量删除连接并清理凭据与共用密码引用', async function () {
  var env = await newVault();
  var v = env.v;
  var base = v.upsertConnection({ name: 'base', host: '10.0.0.1', username: 'root', authType: 'password' }, { password: 'p1' });
  var web1 = v.upsertConnection({ name: 'web1', host: '10.0.0.2', username: 'root', authType: 'password', passwordFrom: base.id }, {});
  var web2 = v.upsertConnection({ name: 'web2', host: '10.0.0.3', username: 'root', authType: 'password' }, { password: 'p2' });
  var other = v.upsertConnection({ name: 'other', host: '10.0.0.4', username: 'root', authType: 'key', privateKeyPath: '~/.ssh/id_ed25519' }, { passphrase: 'pp' });

  assert.throws(function () { v.deleteConnections([]); }, /请选择要删除的连接/);
  assert.throws(function () { v.deleteConnections(['missing-id']); }, /连接不存在/);

  var res = v.deleteConnections([base.id, web2.id, 'missing-id']);
  assert.equal(res.deleted, 2);
  assert.deepEqual(res.ids.sort(), [base.id, web2.id].sort());
  var left = v.listConnections();
  assert.deepEqual(left.map(function (c) { return c.name; }).sort(), ['other', 'web1']);
  var web1After = left.find(function (c) { return c.id === web1.id; });
  assert.equal(web1After.passwordFrom, '');
  assert.equal(web1After.hasPassword, false);
  assert.equal(v.normalPayload.secrets[base.id], undefined);
  assert.equal(v.normalPayload.secrets[web2.id], undefined);
  assert.equal(v.getConnectionForConnect(other.id).secret.passphrase, 'pp');

  // 重新打开保险箱后删除结果与清理结果保持不变
  var env2 = await newVault(env.dir);
  assert.deepEqual(env2.v.listConnections().map(function (c) { return c.name; }).sort(), ['other', 'web1']);
  var web1Reloaded = env2.v.listConnections().find(function (c) { return c.name === 'web1'; });
  assert.equal(web1Reloaded.passwordFrom, '');
});
