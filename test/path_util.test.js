'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const pu = require('../util/path_util');

test('remote path helpers (posix)', function () {
  assert.equal(pu.rjoin('/home/u', 'docs', 'a.txt'), '/home/u/docs/a.txt');
  assert.equal(pu.rnormalize('/home/u/'), '/home/u');
  assert.equal(pu.rnormalize('/'), '/');
  assert.equal(pu.rdirname('/home/u'), '/home');
  assert.equal(pu.rdirname('/home'), '/');
  assert.equal(pu.rdirname('/'), '/');
  assert.equal(pu.rbasename('/home/u/a.txt'), 'a.txt');
});

test('dedupeName keeps extension for common archives', function () {
  assert.equal(pu.dedupeName('report.tar.gz', 1), 'report.tar (1).gz');
  assert.equal(pu.dedupeName('notes.txt', 2), 'notes (2).txt');
  assert.equal(pu.dedupeName('README', 1), 'README (1)');
  assert.equal(pu.dedupeName('.env', 1), '.env (1)');
});

test('safeLocalName prevents traversal / illegal names on Windows', function () {
  assert.equal(pu.safeLocalName('normal.txt', true), 'normal.txt');
  assert.equal(pu.safeLocalName('..', true), '_');
  assert.equal(pu.safeLocalName('a:b*c?.txt', true), 'a_b_c_.txt');
  assert.equal(pu.safeLocalName('trailing. ', true), 'trailing');
  assert.equal(pu.safeLocalName('CON', true), '_CON');
  assert.equal(pu.safeLocalName('con.txt', true), '_con.txt');
  assert.equal(pu.safeLocalName('a/b', false), 'a_b');
  assert.equal(pu.safeLocalName('.', false), '_.');
  assert.equal(pu.safeLocalName('ok:file?.txt', false), 'ok:file?.txt');
  assert.equal(pu.safeLocalName('', true), '_');
});

test('safeTempSuffix is url/path safe and unique', function () {
  var a = pu.safeTempSuffix();
  var b = pu.safeTempSuffix();
  assert.notEqual(a, b);
  assert.match(a, /^[a-z0-9-]+$/);
});
