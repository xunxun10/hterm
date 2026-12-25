'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { KnownHosts, parseHostKey, hostPattern } = require('../module/known_hosts');

function makeKey(type, seed) {
  var keyType = type || 'ssh-ed25519';
  var keyData = crypto.createHash('sha256').update(seed).digest();
  var tb = Buffer.from(keyType, 'ascii');
  var header = Buffer.alloc(4);
  header.writeUInt32BE(tb.length, 0);
  var blob = Buffer.concat([header, tb, keyData]);
  return { blob: blob, b64: blob.toString('base64'), type: keyType };
}

function tmpFile() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-kh-test-'));
  return path.join(dir, 'known_hosts');
}

test('known_hosts: 解析 raw blob 与 OpenSSH 文本得到相同指纹', function () {
  var k = makeKey('ssh-ed25519', 'a');
  var a = parseHostKey(k.blob);
  var b = parseHostKey(k.type + ' ' + k.b64 + ' comment');
  assert.equal(a.keyType, 'ssh-ed25519');
  assert.equal(a.fingerprint, b.fingerprint);
  assert.match(a.fingerprint, /^SHA256:[A-Za-z0-9+/]+$/);
  assert.equal(a.base64, k.b64);
});

test('known_hosts: 未知主机 -> 信任 -> 匹配 -> 密钥变化 -> 替换', function () {
  var file = tmpFile();
  var kh = new KnownHosts(file);
  var k1 = makeKey('ssh-ed25519', 'one');
  var k2 = makeKey('ssh-ed25519', 'two');

  assert.equal(kh.check('example.com', 22, k1.blob).status, 'unknown');
  kh.trust('example.com', 22, k1.blob, false);
  assert.equal(kh.check('example.com', 22, k1.blob).status, 'match');
  assert.equal(kh.check('EXAMPLE.COM', 22, k1.type + ' ' + k1.b64).status, 'match');
  // 非 22 端口与 22 端口互不混淆
  assert.equal(kh.check('example.com', 2222, k1.blob).status, 'unknown');
  kh.trust('example.com', 2222, k1.blob, false);
  assert.equal(kh.check('example.com', 2222, k1.blob).status, 'match');
  assert.equal(kh.check('example.com', 22, k1.blob).status, 'match');

  var changed = kh.check('example.com', 22, k2.blob);
  assert.equal(changed.status, 'changed');
  assert.equal(changed.fingerprint, parseHostKey(k2.blob).fingerprint);
  assert.equal(changed.expectedFingerprints.length, 1);
  assert.equal(changed.expectedFingerprints[0], parseHostKey(k1.blob).fingerprint);
  // 变化后不自动信任
  assert.equal(kh.check('example.com', 22, k2.blob).status, 'changed');

  kh.trust('example.com', 22, k2.blob, true);
  assert.equal(kh.check('example.com', 22, k2.blob).status, 'match');
  // 替换仅影响 22 端口，2222 端口保留
  assert.equal(kh.check('example.com', 2222, k1.blob).status, 'match');
  var text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('[example.com]:2222'));
  assert.ok(!/^example\.com ssh-ed25519/.test(text) || text.includes(k2.b64));
  assert.ok(!text.includes(hostPattern('example.com', 22) + ' ' + k1.type + ' ' + k1.b64));
});

test('known_hosts: 支持哈希主机名', function () {
  var file = tmpFile();
  var salt = crypto.randomBytes(20);
  var host = 'secret.example.com';
  var hash = crypto.createHmac('sha1', salt).update(host).digest('base64');
  var k = makeKey('ssh-ed25519', 'hashed');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '|1|' + salt.toString('base64') + '|' + hash + ' ' + k.type + ' ' + k.b64 + '\n');
  var kh = new KnownHosts(file);
  assert.equal(kh.check(host, 22, k.blob).status, 'match');
  assert.equal(kh.check('other.example.com', 22, k.blob).status, 'unknown');
  // 替换时应移除哈希条目
  var k2 = makeKey('ssh-ed25519', 'hashed2');
  kh.trust(host, 22, k2.blob, true);
  var lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].indexOf(host + ' ') === 0);
  assert.equal(kh.check(host, 22, k2.blob).status, 'match');
});

test('known_hosts: 吊销条目与通配符', function () {
  var file = tmpFile();
  var k = makeKey('ssh-rsa', 'rev');
  var k2 = makeKey('ssh-rsa', 'ok');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '*.example.com ' + k.type + ' ' + k.b64,
    '@revoked *.bad.example.com ' + k.type + ' ' + k.b64
  ].join('\n') + '\n');
  var kh = new KnownHosts(file);
  assert.equal(kh.check('a.example.com', 22, k.blob).status, 'match');
  assert.equal(kh.check('a.example.com', 22, k2.blob).status, 'changed');
  assert.equal(kh.check('x.bad.example.com', 22, k.blob).status, 'revoked'); // @revoked 优先于普通条目
  var file2 = tmpFile();
  fs.mkdirSync(path.dirname(file2), { recursive: true });
  fs.writeFileSync(file2, '@revoked revoked.example.com ' + k.type + ' ' + k.b64 + '\n');
  var kh2 = new KnownHosts(file2);
  assert.equal(kh2.check('revoked.example.com', 22, k.blob).status, 'revoked');
});

test('known_hosts: 信任时拒绝类型与内容不一致的密钥', function () {
  var kh = new KnownHosts(tmpFile());
  var k = makeKey('ssh-ed25519', 'x');
  assert.throws(function () { kh.trust('h', 22, { keyType: 'ssh-rsa', blob: k.b64 }, false); }, /类型与内容不一致/);
});
