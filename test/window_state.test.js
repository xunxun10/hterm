'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const WindowState = require('../module/window_state');

test('window state: 解析并校验保存的窗口状态', function () {
  assert.deepEqual(WindowState.normalize({
    x: 120.4, y: -30.6, width: 1360.2, height: 860.8, maximized: true
  }), {
    x: 120, y: -31, width: 1360, height: 861, maximized: true
  });

  assert.equal(WindowState.normalize(null), null);
  assert.equal(WindowState.normalize({}), null);
  assert.equal(WindowState.normalize({ x: 'a', y: 0, width: 1000, height: 700 }), null);
  assert.equal(WindowState.normalize({ x: 0, y: 0, width: 0, height: 700 }), null);
  assert.equal(WindowState.normalize({ x: 0, y: 0, width: 99999, height: 700 }), null);
  assert.equal(WindowState.normalize({ x: 0, y: 0, width: 1000, height: 700 }).maximized, false);
});

test('window state: 窗口超出屏幕时移回并收敛到工作区', function () {
  var displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
  var state = WindowState.normalize({ x: 1800, y: 900, width: 1360, height: 860, maximized: false });
  var bounds = WindowState.clamp(state, displays, { minWidth: 1040, minHeight: 660 });
  assert.deepEqual(bounds, { x: 560, y: 180, width: 1360, height: 860 });

  // 尺寸大于屏幕时缩到工作区大小
  var huge = WindowState.normalize({ x: 0, y: 0, width: 3000, height: 2000, maximized: false });
  var shrunk = WindowState.clamp(huge, displays, { minWidth: 1040, minHeight: 660 });
  assert.deepEqual(shrunk, { x: 0, y: 0, width: 1920, height: 1040 });
});

test('window state: 保留多显示器坐标并满足最小尺寸', function () {
  var displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } }
  ];
  var onSecond = WindowState.normalize({ x: 2200, y: 100, width: 1200, height: 800, maximized: false });
  var kept = WindowState.clamp(onSecond, displays, { minWidth: 800, minHeight: 600 });
  assert.deepEqual(kept, { x: 2200, y: 100, width: 1200, height: 800 });

  var tiny = WindowState.normalize({ x: 2200, y: 100, width: 300, height: 200, maximized: false });
  var enlarged = WindowState.clamp(tiny, displays, { minWidth: 800, minHeight: 600 });
  assert.deepEqual(enlarged, { x: 2200, y: 100, width: 800, height: 600 });
});

test('window state: 原显示器断开后回落到最近的可用屏幕', function () {
  var displays = [
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } }
  ];
  var disconnected = WindowState.normalize({ x: 5000, y: 200, width: 1000, height: 700, maximized: false });
  var bounds = WindowState.clamp(disconnected, displays, { minWidth: 640, minHeight: 480 });
  assert.deepEqual(bounds, { x: 2840, y: 200, width: 1000, height: 700 });

  // 没有可用屏幕信息时保持原值但不小于最小尺寸
  var fallback = WindowState.clamp(
    WindowState.normalize({ x: 10, y: 20, width: 300, height: 200, maximized: false }),
    [],
    { minWidth: 640, minHeight: 480 }
  );
  assert.deepEqual(fallback, { x: 10, y: 20, width: 640, height: 480 });
});
