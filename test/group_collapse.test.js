'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const GroupCollapse = require('../module/group_collapse');

test('分组折叠状态：规范化去重并忽略非法名称', function () {
  var normalized = GroupCollapse.normalize([
    '生产', '', '测试', '生产', 'bad\nname', 123, null, 'x'.repeat(101), '未分组'
  ]);
  assert.deepEqual(normalized, ['生产', '', '测试', '未分组']);
  assert.deepEqual(GroupCollapse.normalize(null), []);
  assert.deepEqual(GroupCollapse.normalize('生产'), []);
});

test('分组折叠状态：设置与取消折叠，未分组使用空字符串', function () {
  var list = GroupCollapse.setCollapsed([], '', true);
  assert.deepEqual(list, ['']);
  list = GroupCollapse.setCollapsed(list, '生产', true);
  assert.deepEqual(list, ['', '生产']);
  list = GroupCollapse.setCollapsed(list, '', false);
  assert.deepEqual(list, ['生产']);
  list = GroupCollapse.setCollapsed(list, '生产', true);
  assert.deepEqual(list, ['生产']);
});

test('分组折叠状态：非法分组名不会修改已有状态，数量受限', function () {
  var current = ['生产'];
  assert.deepEqual(GroupCollapse.setCollapsed(current, 'bad\x00name', true), ['生产']);
  var many = [];
  for (var i = 0; i < GroupCollapse.MAX_GROUPS + 20; i++) many.push('组' + i);
  assert.equal(GroupCollapse.normalize(many).length, GroupCollapse.MAX_GROUPS);
  assert.equal(GroupCollapse.setCollapsed(many, '额外', true).length, GroupCollapse.MAX_GROUPS);
});
