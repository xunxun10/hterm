'use strict';
// 手工/自动 UI 测试用常驻模拟 SSH 服务：node test/helpers/ui_server.js <info.json>
const fs = require('fs');
const path = require('path');
const { MockSshServer, HOME } = require('./mock_ssh_server');

(async function () {
  var infoFile = process.argv[2];
  var server = new MockSshServer();
  await server.start();
  fs.writeFileSync(path.join(server.home, 'welcome.txt'), 'Hello from remote server!\nThis file is served over SFTP.\n');
  fs.writeFileSync(path.join(server.home, 'notes.md'), '# 部署说明\n\n- 第一步：构建\n- 第二步：上传\n');
  fs.writeFileSync(path.join(server.home, '.env.example'), 'APP_ENV=production\n');
  fs.mkdirSync(path.join(server.home, 'releases'), { recursive: true });
  fs.writeFileSync(path.join(server.home, 'releases', 'app.tar.gz'), Buffer.alloc(256 * 1024, 7));
  fs.writeFileSync(path.join(server.home, 'releases', 'readme.txt'), 'release notes\n');
  fs.mkdirSync(path.join(server.home, 'docs'), { recursive: true });
  var info = { port: server.port, root: server.root, home: server.home, remoteHome: HOME, username: 'tester', password: 'secret' };
  if (infoFile) fs.writeFileSync(infoFile, JSON.stringify(info, null, 2));
  console.log('MOCK_READY ' + JSON.stringify(info));
  async function stop() {
    try { await server.close(); } catch (e) {}
    process.exit(0);
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdin.resume();
})().catch(function (e) { console.error(e); process.exit(1); });
