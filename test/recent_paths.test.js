'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const RecentPaths = require('../module/recent_paths');

function p(name) {
  return path.resolve(__dirname, 'fixtures', name);
}

test('recent paths: normalize 去重、过滤非法项并只保留最近 5 个', function () {
  var raw = [
    p('a'),
    '',
    null,
    p('b'),
    p('a'),
    p('c'),
    p('d'),
    p('e'),
    p('f')
  ];
  var out = RecentPaths.normalize(raw);
  assert.equal(out.length, 5);
  assert.deepEqual(out, [p('a'), p('b'), p('c'), p('d'), p('e')]);
  assert.deepEqual(RecentPaths.normalize(null), []);
});

test('recent paths: add 将新路径放到最前并保持总数不超过 5 个', function () {
  var list = [p('a'), p('b'), p('c'), p('d'), p('e')];
  var next = RecentPaths.add(list, p('c'));
  assert.deepEqual(next, [p('c'), p('a'), p('b'), p('d'), p('e')]);
  var added = RecentPaths.add(list, p('f'));
  assert.deepEqual(added, [p('f'), p('a'), p('b'), p('c'), p('d')]);
  assert.equal(added.length, RecentPaths.MAX_RECENT_PATHS);
});

test('recent paths: Windows 路径去重不区分大小写', function () {
  var first = path.resolve('Data');
  var second = path.resolve('data');
  assert.deepEqual(RecentPaths.add([first], second, true), [second]);
});
