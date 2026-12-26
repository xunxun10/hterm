'use strict';

// 下载固定版本的 VcXsrv 便携文件到 vendor/vcxsrv，供 Windows 构建打包内置隔离 X 服务器。
// 固定版本与 SHA-256，避免构建时静默使用被替换的第三方二进制。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const childProcess = require('child_process');

const VERSION = '21.1.16.1';
const INSTALLER_NAME = 'vcxsrv-64.21.1.16.1.installer.exe';
const INSTALLER_URL = 'https://github.com/marchaesen/vcxsrv/releases/download/' + VERSION + '/' + INSTALLER_NAME;
const INSTALLER_SHA256 = 'df7fed8f49665d0592528ab6be9d07111ea73c6848283d128b77690e05b8f90b';
// 精简布局版本；递增后旧缓存会自动重新准备
const LAYOUT_VERSION = 5;

const ROOT = path.join(__dirname, '..');
const TARGET = path.join(ROOT, 'vendor', 'vcxsrv');
const LICENSE_DIR = path.join(__dirname, 'licenses');
const OPTIONAL = process.argv.indexOf('--optional') >= 0;

// 运行时文件完整保留，只裁剪字体与 XKB 数据。
// 直接复制解压目录后再删除下列不需要的文件/目录，避免遗漏运行时依赖。
const REMOVED_FONT_DIRS = [
  '100dpi', '75dpi', 'OTF', 'Speedo', 'TTF', 'Type1', 'cyrillic', 'encodings', 'terminus-font'
];
const REMOVED_FONT_FILES = ['fonts/misc/fonts.scale'];
const REMOVED_FONT_MISC_PATTERNS = [
  /-ISO8859-(?:2|3|4|5|7|8|9|10|11|13|14|16)\.pcf\.gz$/,
  /-KOI8-R\.pcf\.gz$/,
  /^(?:12x13ja|18x18ja|18x18ko|12x24rk|8x16rk|arabic24|cu12|cuarabic12|cudevnag12|decsess|k14|micro)\.pcf\.gz$/,
  /^(?:gb|hangl|jiskan|clB|clI|clR|olgl).*\.pcf\.gz$/
];
const REMOVED_XKB_DIRS = ['share'];
const REMOVED_XKB_RULES = [
  'xorg.xml', 'evdev.xml', 'base.xml', 'evdev.extras.xml', 'base.extras.xml',
  'xorg.lst', 'evdev.lst', 'base.lst', 'xkb.dtd', 'README', 'makefile'
];
const REMOVED_XKB_GEOMETRY = [
  'README', 'amiga', 'ataritt', 'chicony', 'dell', 'digital_vndr', 'everex', 'fujitsu', 'hhk',
  'hp', 'keytronic', 'kinesis', 'macintosh', 'makefile', 'microsoft', 'nec', 'northgate',
  'obj64', 'sanwa', 'sgi_vndr', 'sony', 'steelseries', 'sun', 'teck', 'thinkpad',
  'typematrix', 'winbook'
];
// 安装包附带的示例客户端、启动器、卸载器及非运行必需数据不随 HTerm 分发。
const REMOVED_EXTRA_DIRS = ['bitmaps', 'locale'];
const REMOVED_EXTRA_FILES = [
  '.Xdefaults', 'XCalc', 'XCalc-color', 'XClock', 'XClock-color',
  'plink.exe', 'swrast_dri.dll', 'uninstall.exe',
  'xcalc.exe', 'xclock.exe', 'xhost.exe', 'xlaunch.exe', 'xrdb.exe', 'xwininfo.exe'
];

function log(msg) { console.log('[fetch-vcxsrv] ' + msg); }
function warn(msg) { console.warn('[fetch-vcxsrv] ' + msg); }

function sleep(ms) {
  var end = Date.now() + ms;
  while (Date.now() < end) {}
}

function removeDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    try {
      for (var i = 0; i < 5; i++) {
        sleep(150);
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      }
    } catch (err) {}
  }
}

function windowsShortPath(p) {
  if (process.platform !== 'win32') return p;
  try {
    fs.mkdirSync(p, { recursive: true });
    var env = Object.assign({}, process.env, { HTERM_SHORT_PATH: p });
    var r = childProcess.spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:HTERM_SHORT_PATH).ShortPath'
    ], { encoding: 'utf8', env: env, windowsHide: true, timeout: 15000 });
    if (r.status === 0) {
      var lines = String(r.stdout || '').trim().split(/\r?\n/);
      var shortPath = lines[lines.length - 1].trim();
      if (shortPath) return shortPath;
    }
  } catch (e) {}
  return p;
}

function sha256File(file) {
  return new Promise(function (resolve, reject) {
    var hash = crypto.createHash('sha256');
    var stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', function (chunk) { hash.update(chunk); });
    stream.on('end', function () { resolve(hash.digest('hex')); });
  });
}

function download(url, dest, redirects) {
  redirects = redirects || 0;
  return new Promise(function (resolve, reject) {
    if (redirects > 6) { reject(new Error('下载重定向次数过多')); return; }
    var req = https.get(url, { headers: { 'User-Agent': 'HTerm-build-script' } }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        var next = new URL(res.headers.location, url).toString();
        download(next, dest, redirects + 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('下载失败 HTTP ' + res.statusCode + ': ' + url));
        return;
      }
      var out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', function () { out.close(function (err) { if (err) reject(err); else resolve(); }); });
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120000, function () { req.destroy(new Error('下载超时')); });
  });
}

function isFresh() {
  try {
    if (!fs.existsSync(path.join(TARGET, 'vcxsrv.exe'))) return false;
    var stamp = JSON.parse(fs.readFileSync(path.join(TARGET, '.vendor.json'), 'utf8'));
    return stamp.version === VERSION && stamp.sha256 === INSTALLER_SHA256 && stamp.layout === LAYOUT_VERSION;
  } catch (e) {
    return false;
  }
}

function pruneFonts(staging) {
  REMOVED_FONT_DIRS.forEach(function (name) {
    fs.rmSync(path.join(staging, 'fonts', name), { recursive: true, force: true });
  });
  REMOVED_FONT_FILES.forEach(function (name) {
    fs.rmSync(path.join(staging, name), { force: true });
  });
  var dstMisc = path.join(staging, 'fonts', 'misc');
  fs.readdirSync(dstMisc).forEach(function (name) {
    if (name === 'fonts.dir' || name === 'fonts.alias') return;
    var remove = REMOVED_FONT_MISC_PATTERNS.some(function (re) { return re.test(name); });
    if (remove) fs.rmSync(path.join(dstMisc, name), { force: true });
  });
  var dirFile = path.join(dstMisc, 'fonts.dir');
  if (!fs.existsSync(dirFile)) throw new Error('VcXsrv 安装目录缺少字体索引: fonts/misc/fonts.dir');
  var dirLines = fs.readFileSync(dirFile, 'utf8').split(/\r?\n/).filter(function (line) {
    if (!line.trim()) return false;
    var first = line.split(/\s/)[0];
    return line.charAt(0) === '!' || fs.existsSync(path.join(dstMisc, first));
  });
  fs.writeFileSync(dirFile, dirLines.join('\n') + '\n');
}

function pruneXkb(staging) {
  var dstRoot = path.join(staging, 'xkbdata');
  REMOVED_XKB_DIRS.forEach(function (name) {
    fs.rmSync(path.join(dstRoot, name), { recursive: true, force: true });
  });
  REMOVED_XKB_RULES.forEach(function (name) {
    fs.rmSync(path.join(dstRoot, 'rules', name), { force: true });
  });
  REMOVED_XKB_GEOMETRY.forEach(function (name) {
    fs.rmSync(path.join(dstRoot, 'geometry', name), { recursive: true, force: true });
  });
  var geometryDir = path.join(dstRoot, 'geometry.dir');
  if (fs.existsSync(geometryDir)) {
    var lines = fs.readFileSync(geometryDir, 'utf8').split(/\r?\n/).filter(function (line) {
      if (!line.trim()) return false;
      var parts = line.trim().split(/\s+/);
      return parts[parts.length - 1].indexOf('pc(') === 0;
    });
    fs.writeFileSync(geometryDir, lines.join('\n') + '\n');
  }
}

function copyRuntime(extracted, staging) {
  fs.cpSync(extracted, staging, { recursive: true });
  REMOVED_EXTRA_DIRS.forEach(function (name) {
    fs.rmSync(path.join(staging, name), { recursive: true, force: true });
  });
  REMOVED_EXTRA_FILES.forEach(function (name) {
    fs.rmSync(path.join(staging, name), { force: true });
  });
  pruneFonts(staging);
  pruneXkb(staging);
  ['GPL-3.0.txt', 'VcXsrv-NOTICE.txt'].forEach(function (name) {
    var src = path.join(LICENSE_DIR, name);
    if (!fs.existsSync(src)) throw new Error('缺少许可证文件: ' + src);
    fs.copyFileSync(src, path.join(staging, name));
  });
  fs.writeFileSync(path.join(staging, '.vendor.json'), JSON.stringify({
    name: 'VcXsrv',
    version: VERSION,
    layout: LAYOUT_VERSION,
    installer: INSTALLER_NAME,
    sha256: INSTALLER_SHA256,
    source: 'https://github.com/marchaesen/vcxsrv/tree/' + VERSION
  }, null, 2) + '\n');
}

function dirSize(dir) {
  var total = 0;
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
    var p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else total += fs.statSync(p).size;
  });
  return total;
}

async function main() {
  if (process.platform !== 'win32') {
    log('非 Windows 平台，跳过内置 VcXsrv 准备');
    return;
  }
  if (isFresh()) {
    log('VcXsrv ' + VERSION + ' 已准备完成，跳过下载');
    return;
  }
  var work = fs.mkdtempSync(path.join(os.tmpdir(), 'hterm-vcxsrv-'));
  var installerFile = path.join(work, INSTALLER_NAME);
  var extractDir = path.join(work, 'extract');
  var staging = path.join(ROOT, 'vendor', 'vcxsrv.staging-' + process.pid);
  try {
    log('下载 VcXsrv ' + VERSION + '...');
    await download(INSTALLER_URL, installerFile);
    var actual = await sha256File(installerFile);
    if (actual !== INSTALLER_SHA256) {
      throw new Error('VcXsrv 安装包 SHA-256 不匹配: ' + actual);
    }
    log('校验通过，解压便携文件...');
    var winExtract = windowsShortPath(extractDir);
    var result = null;
    for (var attempt = 0; attempt < 15; attempt++) {
      result = childProcess.spawnSync(installerFile, ['/S', '/D=' + winExtract], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 120000
      });
      if (!result.error) break;
      if (!/EBUSY|EPERM|EACCES/.test(String(result.error.code || result.error.message || ''))) break;
      sleep(300);
    }
    if (result && result.error) throw result.error;
    if (!result || !fs.existsSync(path.join(extractDir, 'vcxsrv.exe'))) {
      throw new Error('VcXsrv 解压失败（退出码 ' + (result && result.status) + '）');
    }
    removeDir(staging);
    fs.mkdirSync(staging, { recursive: true });
    copyRuntime(extractDir, staging);
    removeDir(TARGET);
    fs.mkdirSync(TARGET, { recursive: true });
    try {
      fs.cpSync(staging, TARGET, { recursive: true });
    } catch (copyErr) {
      removeDir(TARGET);
      throw copyErr;
    }
    log('已准备 vendor/vcxsrv（' + VERSION + '，' + (dirSize(TARGET) / 1048576).toFixed(1) + ' MB）');
  } finally {
    removeDir(staging);
    removeDir(work);
  }
}

main().catch(function (err) {
  if (OPTIONAL) {
    warn('准备内置 VcXsrv 失败（已忽略）：' + ((err && err.message) || err));
    process.exit(0);
  }
  console.error('[fetch-vcxsrv] 错误: ' + ((err && err.stack) || err));
  process.exit(1);
});
