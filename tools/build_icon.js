'use strict';

/**
 * 图标生成脚本：
 *   用 Electron 自带的 Chromium 把 res/icon.svg 光栅化为透明 PNG，
 *   再导出各尺寸 PNG 与 Windows 多尺寸 ICO，不引入额外图像依赖。
 * 运行：npm run icon
 */
const { app, BrowserWindow, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const IMG_DIR = path.join(ROOT, 'res', 'img');
const SVG_FILE = path.join(ROOT, 'res', 'icon.svg');
const MASTER = 1024;
const SIZES = [512, 256, 128, 64, 48, 32, 24, 16];
const ICO_SIZES = [256, 128, 64, 48, 32, 24, 16];

function buildIco(pngBySize) {
  var count = ICO_SIZES.length;
  var header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  var entries = [];
  var offset = 6 + 16 * count;
  var blobs = [];
  ICO_SIZES.forEach(function (size) {
    var png = pngBySize[size];
    var entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
    blobs.push(png);
  });
  return Buffer.concat([header].concat(entries).concat(blobs));
}

async function renderMaster() {
  var win = new BrowserWindow({
    width: MASTER,
    height: MASTER,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true }
  });
  var svg = fs.readFileSync(SVG_FILE, 'utf8');
  var html = '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden;width:1024px;height:1024px}svg{display:block;width:1024px;height:1024px}</style></head><body>' + svg + '</body></html>';
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise(function (resolve) { setTimeout(resolve, 500); });
  var img = await win.webContents.capturePage({ x: 0, y: 0, width: MASTER, height: MASTER });
  win.destroy();
  var png = img.toPNG();
  if (!png || png.length < 1000) throw new Error('图标光栅化失败');
  return img;
}

app.whenReady().then(async function () {
  try {
    fs.mkdirSync(IMG_DIR, { recursive: true });
    var master = await renderMaster();
    fs.writeFileSync(path.join(IMG_DIR, 'icon-master.png'), master.toPNG());
    var pngBySize = {};
    SIZES.forEach(function (size) {
      var resized = master.resize({ width: size, height: size, quality: 'best' });
      var png = resized.toPNG();
      pngBySize[size] = png;
      fs.writeFileSync(path.join(IMG_DIR, 'icon-' + size + '.png'), png);
    });
    fs.writeFileSync(path.join(IMG_DIR, 'hterm.png'), pngBySize[512]);
    fs.writeFileSync(path.join(IMG_DIR, 'hterm.ico'), buildIco(pngBySize));
    console.log('图标已生成：res/img/hterm.png (512), res/img/hterm.ico, icon-master.png, icon-<size>.png');
    app.exit(0);
  } catch (e) {
    console.error('图标生成失败:', e);
    app.exit(1);
  }
});
