#!/usr/bin/env bash
# HTerm 开发与打包脚本
# 用法：./dev.sh help

S_DIR="$(cd "$(dirname "$0")" && pwd)"
PKG="$S_DIR/package.json"

function Info() { echo -e "\033[32m[HTerm]\033[0m $1"; }
function Error() { echo -e "\033[31m[HTerm] 错误:\033[0m $1" >&2; }
function CheckOption() { if [ $? -ne 0 ]; then Error "${1:-操作失败}"; exit 1; fi; }

function pkg_version() {
  node -e "console.log(require(process.argv[1]).version)" "$PKG"
}

function target_name() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) echo "win-x64" ;;
    Linux)
      case "$(uname -m)" in
        aarch64|arm64|armv8*) echo "linux-arm64" ;;
        *) echo "unknown" ;;
      esac
      ;;
    *) echo "unknown" ;;
  esac
}

function require_modules() {
  if [ ! -d "$S_DIR/node_modules" ]; then
    Error "未找到 node_modules，请先执行: npm install --omit=optional"
    exit 1
  fi
}

function cmd_run() {
  require_modules
  Info "启动 Electron 开发模式..."
  cd "$S_DIR" && npm start
}

function cmd_new() {
  local mode="${1:-}"
  local newver
  newver=$(node -e "
    const fs = require('fs');
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    const p = pkg.version.split('.').map(Number);
    if (process.argv[2] === 'major') { p[1]++; p[2] = 0; } else { p[2]++; }
    pkg.version = p.join('.');
    fs.writeFileSync(process.argv[1], JSON.stringify(pkg, null, 2) + '\n');
    console.log(pkg.version);
  " "$PKG" "$mode")
  CheckOption "更新版本号失败"
  local oldver
  oldver=$(node -e "console.log(require(process.argv[1]).version)" "$PKG" 2>/dev/null)
  Info "版本号已更新为 $newver"
  printf '\n%s\n- \n' "$newver" >> "$S_DIR/change_log.txt"
  Info "已在 change_log.txt 追加 $newver，请补充更新内容"
}

function cmd_build() {
  require_modules
  local target
  target=$(target_name)
  if [ "$target" = "unknown" ]; then
    Error "当前平台不受支持。Windows x64 使用 ./dev.sh build；Linux ARM64 请在 UOS ARM 机器上执行。"
    exit 1
  fi
  case "$target" in
    win-x64)
      Info "构建 Windows x64 目录版..."
      cd "$S_DIR" && npm run dist
      CheckOption "Windows 构建失败"
      Info "构建完成：dist/win-unpacked"
      ;;
    linux-arm64)
      Info "构建 Linux ARM64 目录版..."
      cd "$S_DIR" && npm run arm
      CheckOption "Linux ARM64 构建失败"
      Info "构建完成：dist/linux-arm64-unpacked"
      ;;
  esac
}

function cmd_pack() {
  local target ver
  target=$(target_name)
  ver=$(pkg_version)
  echo "$target" | grep -q "unknown" && { Error "当前平台不支持打包"; exit 1; }
  require_modules
  cmd_build
  local dist="$S_DIR/dist"
  local stage="$dist/.pack-$$"
  local name
  rm -rf "$stage"
  mkdir -p "$stage" || { Error "无法创建打包临时目录"; exit 1; }
  case "$target" in
    win-x64)
      local za="$S_DIR/node_modules/7zip-bin/win/x64/7za.exe"
      [ -f "$za" ] || { Error "缺少 7za：$za"; exit 1; }
      name="hterm-win32-x64-$ver"
      rm -f "$dist/$name.zip"
      cp -r "$dist/win-unpacked" "$stage/$name"
      CheckOption "复制构建目录失败"
      local packed=0
      for _try in 1 2 3; do
        rm -f "$dist/$name.zip"
        if (cd "$stage" && "$za" a -tzip "$dist/$name.zip" "$name" -bso0 -bsp0); then packed=1; break; fi
        Info "压缩时有文件被占用（常见于安全软件扫描），2 秒后重试 ($_try/3)..."
        sleep 2
      done
      if [ "$packed" -ne 1 ]; then rm -rf "$stage"; rm -f "$dist/$name.zip"; Error "压缩失败"; exit 1; fi
      rm -rf "$stage" 2>/dev/null || Info "提示：临时目录 $stage 暂时被占用，可稍后手动删除"
      Info "打包完成：dist/$name.zip"
      ;;
    linux-arm64)
      name="hterm-linux-arm64-$ver"
      rm -f "$dist/$name.tar.gz"
      cp -r "$dist/linux-arm64-unpacked" "$stage/$name"
      CheckOption "复制构建目录失败"
      tar -czf "$dist/$name.tar.gz" -C "$stage" "$name"
      CheckOption "压缩失败"
      rm -rf "$stage" 2>/dev/null || true
      Info "打包完成：dist/$name.tar.gz"
      ;;
  esac
}

function cmd_clean() {
  local dist="$S_DIR/dist"
  rm -rf "$dist/win-unpacked" "$dist/linux-arm64-unpacked" "$dist/hterm-win32-x64-"* "$dist/hterm-linux-arm64-"* "$dist/.icon-ico" 2>/dev/null || true
  Info "已清理 dist 下的构建目录与压缩包"
}

function cmd_test() {
  require_modules
  cd "$S_DIR" && npm test
}

function cmd_release() {
  local version
  version=$(pkg_version)
  CheckOption "无法读取版本号"
  if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    Error "版本号格式不支持: $version（期望 x.y.z）"
    exit 1
  fi
  Info "发布版本: $version"

  local dirty
  dirty=$(git status --porcelain)
  CheckOption "git status 执行失败"
  if [ -n "$dirty" ]; then
    Error "工作区存在未提交的改动，请先提交或清理后再发布"
    echo "$dirty"
    exit 1
  fi

  local branch
  branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null)
  CheckOption "获取当前分支失败"
  if [ "$branch" = "HEAD" ]; then
    Error "当前处于 detached HEAD 状态，请先切换到分支后再发布"
    exit 1
  fi
  local upstream
  if ! upstream=$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null); then
    Error "当前分支没有上游分支，请先设置 upstream 并推送"
    exit 1
  fi
  Info "当前分支: $branch（上游: $upstream）"
  git fetch origin
  CheckOption "git fetch 失败"
  local ahead behind
  ahead=$(git rev-list --count '@{u}..HEAD' 2>/dev/null)
  CheckOption "统计未推送提交失败"
  behind=$(git rev-list --count 'HEAD..@{u}' 2>/dev/null)
  CheckOption "统计远程领先提交失败"
  if [ "$ahead" -ne 0 ]; then
    Error "当前分支有 ${ahead} 个未推送提交，请先推送后再发布"
    exit 1
  fi
  if [ "$behind" -ne 0 ]; then
    Error "当前分支落后远程 ${behind} 个提交，请先拉取并同步后再发布"
    exit 1
  fi

  local changelog="$S_DIR/change_log.txt"
  if [ ! -f "$changelog" ]; then
    Error "未找到变更日志: $changelog"
    exit 1
  fi
  if ! awk -v ver="$version" '{ line=$0; sub(/^[ \t]+/, "", line); sub(/[ \t\r]+$/, "", line); sub(/:$/, "", line); if (line == ver) found=1 } END { exit !found }' "$changelog"; then
    Error "change_log.txt 中未找到版本 ${version} 的变更记录，请先补充后再发布"
    exit 1
  fi

  if git rev-parse -q --verify "refs/tags/$version" >/dev/null 2>&1; then
    Error "本地已存在 tag: $version"
    exit 1
  fi
  local remote_tag
  if ! remote_tag=$(git ls-remote --tags origin "refs/tags/$version"); then
    Error "查询远程 tag 失败，请检查网络或远程仓库配置"
    exit 1
  fi
  if [ -n "$remote_tag" ]; then
    Error "远程已存在 tag: $version"
    exit 1
  fi

  Info "创建 tag: $version"
  git tag "$version"
  CheckOption "创建 tag 失败"

  Info "推送 tag 到远程并触发 GitHub Actions 自动发布..."
  if ! git push origin "refs/tags/$version"; then
    Error "推送 tag 失败，已删除本地 tag: $version"
    git tag -d "$version" >/dev/null 2>&1
    exit 1
  fi

  Info "已推送 tag ${version}，请前往 GitHub Actions 查看构建和 Release 发布进度"
}

function cmd_icon() {
  require_modules
  cd "$S_DIR" && npm run icon
}

function show_help() {
  cat <<'EOF'
Usage: ./dev.sh <command>

Commands:
  run         启动 Electron 开发模式（npm start）
  build       按当前平台构建目录版：Windows x64 或 Linux ARM64
  pack        构建并打包：dist/hterm-win32-x64-<版本>.zip 或 hterm-linux-arm64-<版本>.tar.gz
  test        运行自动化测试（node --test）
  icon        从 res/icon.svg 重新生成 PNG/ICO 图标
  new         末位版本号 +1，并在 change_log.txt 追加记录
  new major   中间位版本号 +1、末位归零
  release     校验工作区、上游同步与 change_log 后创建并推送版本 tag，触发 GitHub Actions 构建并发布 Release
  clean       清理 dist 下的构建目录与压缩包
  help        显示本帮助

Linux ARM64（UOS ARM）说明：
  - 请在目标 ARM 机器上执行 build / pack，产物为解压即用的目录版，不依赖 AppImage/FUSE。
  - 首次解压后如果 Chromium 报 SUID sandbox 错误，请参考 README 的“UOS ARM 运行说明”处理 chrome-sandbox 权限。
EOF
}

cd "$S_DIR" || exit 1
case "${1:-help}" in
  run) cmd_run ;;
  build) cmd_build ;;
  pack) cmd_pack ;;
  test) cmd_test ;;
  icon) cmd_icon ;;
  new) shift; cmd_new "${1:-}" ;;
  release) cmd_release ;;
  clean) cmd_clean ;;
  help|-h|--help) show_help ;;
  *) Error "未知命令: $1"; show_help; exit 1 ;;
esac
