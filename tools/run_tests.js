'use strict';

// 跨平台测试入口：Windows 的 cmd 不会展开 test/*.test.js 通配符，由 Node 自行收集测试文件。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const testDir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(testDir)
  .filter(function (name) { return name.endsWith('.test.js'); })
  .sort()
  .map(function (name) { return path.join(testDir, name); });

const result = spawnSync(process.execPath, ['--test'].concat(files), { stdio: 'inherit' });
if (result.error) throw result.error;
process.exit(result.status === null ? 1 : result.status);
