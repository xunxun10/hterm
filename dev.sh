#!/usr/bin/env bash
# HTerm 开发与打包脚本
# 用法：./dev.sh help

S_DIR="$(cd "$(dirname "$0")" && pwd)"
PKG="$S_DIR/package.json"

function Info() { echo -e "\033[32m[$(date '+%Y-%m-%d %H:%M:%S')] [HTerm]\033[0m $1"; }
function Error() { echo -e "\033[31m[$(date '+%Y-%m-%d %H:%M:%S')] [HTerm] 错误:\033[0m $1" >&2; }
function CheckOption() { if [ $? -ne 0 ]; then Error "${1:-操作失败}"; exit 1; fi; }

function _elapsed() {
  local t_start=$1
  local elapsed=$(($(date +%s) - t_start))
  Info "耗时: ${elapsed}s"
}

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

function _detect_platform() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      dist_dir="dist/win-unpacked"
      ZA="$S_DIR/node_modules/7zip-bin/win/x64/7za.exe"
      label_file="dist.files.md5.win.txt"
      platform_suffix="win32-x64"
      ;;
    Linux)
      case "$(uname -m)" in
        aarch64|arm64|armv8*)
          dist_dir="dist/linux-arm64-unpacked"
          ZA="$S_DIR/node_modules/7zip-bin/linux/arm64/7za"
          label_file="dist.files.md5.txt"
          platform_suffix="linux-arm64"
          ;;
        *)
          Error "不支持的平台架构: $(uname -m)"
          exit 1
          ;;
      esac
      ;;
    *)
      Error "不支持的平台: $(uname -s)"
      exit 1
      ;;
  esac
}

# 生成目录内文件 md5 标签，失败时返回非 0
# $1=目标目录 $2=标签文件
function _md5_label() {
  local dir=$1
  local out=$2
  ( set -o pipefail; find "$dir" -type f -print0 | xargs -0 -r md5sum | sort ) > "$out"
}

function require_modules() {
  if [ ! -d "$S_DIR/node_modules" ]; then
    Error "未找到 node_modules，请先执行: npm install --omit=optional"
    exit 1
  fi
}

# 构建前停止本项目已启动的开发版 Electron 或已打包目录版 HTerm 进程，避免 Windows 文件占用导致构建失败
function stop_running_processes() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      local root_win
      root_win=$(cygpath -w "$S_DIR" 2>/dev/null || echo "$S_DIR")
      local stopped
      stopped=$(HTerm_ROOT="$root_win" powershell.exe -NoProfile -ExecutionPolicy Bypass -Command '
        $root = $env:HTerm_ROOT.TrimEnd("\")
        $procs = @(Get-CimInstance Win32_Process | Where-Object {
          ($_.Name -ieq "HTerm.exe" -or $_.Name -ieq "electron.exe") -and
          $_.ExecutablePath -and
          $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
        })
        foreach ($p in $procs) {
          try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
        }
        $deadline = (Get-Date).AddSeconds(3)
        do {
          Start-Sleep -Milliseconds 150
          $left = @(Get-CimInstance Win32_Process | Where-Object {
            ($_.Name -ieq "HTerm.exe" -or $_.Name -ieq "electron.exe") -and
            $_.ExecutablePath -and
            $_.ExecutablePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
          })
          foreach ($p in $left) {
            try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
          }
        } while ($left.Count -gt 0 -and (Get-Date) -lt $deadline)
        Write-Output $procs.Count
      ' 2>/dev/null) || true
      stopped=$(printf '%s' "$stopped" | tr -d '\r\n')
      if [ -n "$stopped" ] && [ "$stopped" -gt 0 ] 2>/dev/null; then
        Info "已自动停止 $stopped 个已启动的 HTerm / Electron 进程"
      fi
      ;;
    Linux)
      pkill -f "$S_DIR/dist/linux-arm64-unpacked" >/dev/null 2>&1 || true
      pkill -f "$S_DIR/node_modules/electron/dist/electron" >/dev/null 2>&1 || true
      ;;
  esac
}

function cmd_run() {
  require_modules
  Info "启动 Electron 开发模式..."
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      node "$S_DIR/tools/fetch_vcxsrv.js" --optional || true
      ;;
  esac
  # 直接调用本地 Electron 二进制，避免 npm 启动开销
  local electron_bin="$S_DIR/node_modules/electron/dist/electron"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) electron_bin="$S_DIR/node_modules/electron/dist/electron.exe" ;;
  esac
  if [ -f "$electron_bin" ]; then
    cd "$S_DIR" && "$electron_bin" "$S_DIR"
  else
    cd "$S_DIR" && npm start
  fi
}

function cmd_new() {
  local t_start=$(date +%s)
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
  # 同步更新 README 中的版本徽章（如 shields.io/badge/version-x.y.z）
  node -e "
    const fs = require('fs');
    const p = process.argv[1];
    if (fs.existsSync(p)) {
      const s = fs.readFileSync(p, 'utf8');
      const next = s.replace(/(shields\.io\/badge\/version-)[0-9]+\.[0-9]+\.[0-9]+/g, '\$1' + process.argv[2]);
      if (next !== s) { fs.writeFileSync(p, next); console.log('updated'); }
    }
  " "$S_DIR/README.md" "$newver"
  if [ -f "$S_DIR/README.md" ]; then Info "已同步 README 版本徽章为 $newver"; fi
  # 同步 package-lock.json 根版本号
  node -e "
    const fs = require('fs');
    const p = process.argv[1];
    if (fs.existsSync(p)) {
      const lock = JSON.parse(fs.readFileSync(p, 'utf8'));
      lock.version = process.argv[2];
      if (lock.packages && lock.packages['']) lock.packages[''].version = process.argv[2];
      fs.writeFileSync(p, JSON.stringify(lock, null, 2) + '\n');
    }
  " "$S_DIR/package-lock.json" "$newver"
  Info "已同步 package-lock.json 版本为 $newver"
  printf '\n%s\n- \n' "$newver" >> "$S_DIR/change_log.txt"
  Info "已在 change_log.txt 追加 $newver，请补充更新内容"
  _elapsed $t_start
}

function cmd_build() {
  local t_start=$(date +%s)
  require_modules
  stop_running_processes
  local target
  target=$(target_name)
  if [ "$target" = "unknown" ]; then
    Error "当前平台不受支持。Windows x64 使用 ./dev.sh build；Linux ARM64 请在 UOS ARM 机器上执行。"
    exit 1
  fi
  case "$target" in
    win-x64)
      Info "准备内置 VcXsrv 便携文件..."
      node "$S_DIR/tools/fetch_vcxsrv.js"
      CheckOption "准备内置 VcXsrv 失败"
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
  _elapsed $t_start
}

function zip_pack() {
  local zipfile="$1"
  local workdir="$2"
  local dirname="$3"
  local za="$4"
  local split="${5:-200m}"
  rm -f "$zipfile" "$zipfile".[0-9][0-9][0-9]
  if ! (cd "$workdir" && "$za" a -tzip -bso0 -bsp0 -v"$split" "$zipfile" "$dirname"); then
    return 1
  fi
  # 兜底：仅一个分卷时重命名为普通 .zip（与 repo_viewer 一致）
  if [ -f "$zipfile.001" ] && [ ! -f "$zipfile.002" ]; then
    mv "$zipfile.001" "$zipfile" || return 1
  fi
  return 0
}

function cmd_pack() {
  local t_start=$(date +%s)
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
      rm -f "$dist"/hterm-win32-x64-*.zip "$dist"/hterm-win32-x64-*.zip.[0-9][0-9][0-9] "$dist"/hterm-win32-x64-*.tar.gz
      cp -r "$dist/win-unpacked" "$stage/$name"
      CheckOption "复制构建目录失败"
      local packed=0
      for _try in 1 2 3; do
        if zip_pack "$dist/$name.zip" "$stage" "$name" "$za"; then packed=1; break; fi
        Info "压缩时有文件被占用（常见于安全软件扫描），2 秒后重试 ($_try/3)..."
        sleep 2
      done
      if [ "$packed" -ne 1 ]; then rm -rf "$stage"; rm -f "$dist/$name.zip" "$dist/$name.zip".[0-9][0-9][0-9]; Error "压缩失败"; exit 1; fi
      rm -rf "$stage" 2>/dev/null || Info "提示：临时目录 $stage 暂时被占用，可稍后手动删除"
      Info "打包完成：dist/$name.zip"
      ;;
    linux-arm64)
      local za="$S_DIR/node_modules/7zip-bin/linux/arm64/7za"
      [ -f "$za" ] || { Error "缺少 7za：$za"; exit 1; }
      chmod +x "$za" 2>/dev/null || true
      name="hterm-linux-arm64-$ver"
      rm -f "$dist"/hterm-linux-arm64-*.zip "$dist"/hterm-linux-arm64-*.zip.[0-9][0-9][0-9] "$dist"/hterm-linux-arm64-*.tar.gz
      cp -r "$dist/linux-arm64-unpacked" "$stage/$name"
      CheckOption "复制构建目录失败"
      zip_pack "$dist/$name.zip" "$stage" "$name" "$za"
      CheckOption "压缩失败"
      rm -rf "$stage" 2>/dev/null || true
      Info "打包完成：dist/$name.zip"

      # Linux 同时生成增量包（与 repo_viewer 一致）
      cmd_incr
      ;;
  esac
  _elapsed $t_start
}

function cmd_incr() {
  _detect_platform

  # 7za 由 electron-builder 依赖（7zip-bin）提供，所有平台统一使用，避免依赖系统 zip 命令
  if [ ! -f "$ZA" ]; then
    Error "未找到 7za（$ZA），请先执行 npm install"
    exit 1
  fi

  local t_start=$(date +%s)
  local label_flag="${1:-}"
  local version
  version=$(pkg_version)

  cd "$S_DIR" || exit 1
  if [ ! -d "./$dist_dir" ]; then
    Error "构建目录不存在: ./$dist_dir，请先执行构建"
    exit 1
  fi
  if [ -n "$label_flag" ]; then
    _md5_label "./$dist_dir/" "$label_file"
    CheckOption "生成标签文件失败"
    Info "已生成标签文件: $label_file"
    _elapsed $t_start
    return 0
  fi

  # 首次没有标签文件时先生成标签作为基线，跳过本次增量包
  if [ ! -f "$label_file" ]; then
    Info "标签文件不存在，先生成标签文件: $label_file"
    _md5_label "./$dist_dir/" "$label_file"
    CheckOption "生成标签文件失败"
    Info "已生成标签文件，本次跳过增量包"
    _elapsed $t_start
    return 0
  fi

  local new_md5
  new_md5=$(find "./$dist_dir/" -type f -print0 | xargs -0 -r md5sum | sort)
  local old_md5
  old_md5=$(sort "$label_file")

  if [ "$new_md5" == "$old_md5" ]; then
    Info "文件未变化"
    _elapsed $t_start
    return 0
  fi

  local incr_dir="./dist/incr"
  local diff_raw
  diff_raw=$(diff <(echo "$new_md5") <(echo "$old_md5")) || true
  local diff_files
  diff_files=$(printf '%s\n' "$diff_raw" | grep "^< " | sed -r 's#.*\s\*?./dist#./dist#g' || true)
  local deleted_files
  deleted_files=$(printf '%s\n' "$diff_raw" | grep "^> " | sed -r 's#.*\s\*?./dist#./dist#g' || true)
  local deleted_rel=""
  while IFS= read -r file; do
    [ -z "$file" ] && continue
    deleted_rel+="${file#./$dist_dir/}"$'\n'
  done <<< "$deleted_files"
  Info "文件有变化:\n${diff_files:-（无新增或修改）}"
  if [ -n "$deleted_rel" ]; then
    Info "删除的文件:\n$deleted_rel"
  fi

  local base_suffix=""
  if [ -n "${INCR_BASE_VERSION:-}" ] && [ "${INCR_BASE_VERSION}" != "$version" ]; then
    base_suffix="-from-${INCR_BASE_VERSION}"
  fi
  local incr_zip="dist/hterm-$platform_suffix-$version-incr${base_suffix}.zip"

  # 清理所有历史增量包及解包目录（用通配符，兼容版本号/平台后缀变化导致的残留）
  rm -rf "$incr_dir" dist/hterm[-.]*incr*.zip && mkdir -p "$incr_dir"
  CheckOption "创建增量目录失败"

  while IFS= read -r file; do
    [ -z "$file" ] && continue
    Info "处理文件: $file"
    local rel_path=${file#./$dist_dir/}
    local rel_dir
    rel_dir=$(dirname "$rel_path")
    mkdir -p "$incr_dir/$rel_dir"
    CheckOption "创建增量目录失败"
    cp "$file" "$incr_dir/$rel_path"
    CheckOption "复制文件失败"
  done <<< "$diff_files"

  if [ -n "$deleted_rel" ]; then
    # 增量 zip 无法表达删除操作，写入清单供更新端清理旧文件
    printf '%s' "$deleted_rel" > "$incr_dir/hterm-deleted-files.txt"
    CheckOption "写入删除清单失败"
  fi

  if [ -z "$diff_files" ] && [ -z "$deleted_rel" ]; then
    Info "没有可打包的变更"
    _elapsed $t_start
    return 0
  fi

  Info "压缩增量文件到 $incr_zip"
  "$ZA" a -tzip -bso0 -bsp0 "$incr_zip" "$incr_dir"/* >/dev/null
  CheckOption "压缩 $incr_zip"
  Info "增量包已生成：$incr_zip"
  _elapsed $t_start
}

function cmd_clean() {
  local t_start=$(date +%s)
  local dist="$S_DIR/dist"
  rm -rf "$dist/win-unpacked" "$dist/linux-arm64-unpacked" "$dist/incr" "$dist/hterm-win32-x64-"* "$dist/hterm-linux-arm64-"* "$dist/hterm"[-.]*incr*.zip "$dist/.icon-ico" 2>/dev/null || true
  Info "已清理 dist 下的构建目录与压缩包"
  _elapsed $t_start
}

function cmd_test() {
  local t_start=$(date +%s)
  require_modules
  cd "$S_DIR" && npm test
  local rc=$?
  _elapsed $t_start
  return $rc
}

function cmd_push() {
  local t_start=$(date +%s)

  local branch
  branch=$(git rev-parse --abbrev-ref HEAD)
  CheckOption "获取当前分支失败"
  if [ "$branch" = "HEAD" ]; then
    Error "当前处于 detached HEAD 状态，请先切换到分支后再推送"
    exit 1
  fi
  Info "当前分支: $branch"

  git fetch origin "$branch"
  CheckOption "git fetch 失败"

  local ahead
  if ! ahead=$(git rev-list --count '@{u}..HEAD' 2>/dev/null); then
    Error "没有上游分支，请先设置 upstream"
    exit 1
  fi

  if [ "$ahead" -eq 0 ]; then
    Info "没有需要推送的提交"
    _elapsed $t_start
    return
  fi

  if [ "$ahead" -eq 1 ]; then
    Info "仅 1 个提交，直接推送..."
    git push origin "$branch"
    CheckOption "git push 失败"
    Info "推送成功"
    _elapsed $t_start
    return
  fi

  local messages
  messages=$(git log --reverse --format="- %s" '@{u}..HEAD' | awk '!seen[$0]++')

  echo ""
  echo "以下 $ahead 个提交将被 squash 为 1 个提交："
  echo "$messages"
  echo ""
  read -p "是否继续? (y/N): " confirm
  if [ "$confirm" != "y" ] && [ "$confirm" != "Y" ]; then
    Info "已取消"
    _elapsed $t_start
    return
  fi

  Info "本地领先远程 ${ahead} 个提交，开始 squash..."

  git reset --soft "HEAD~$ahead"
  CheckOption "git reset 失败"

  local msg
  msg=$(echo "$messages"; echo "")
  git commit -e -m "$msg"
  CheckOption "git commit 失败"

  Info "Squash 完成，开始推送..."
  git push --force-with-lease origin "$branch"
  CheckOption "git push 失败"

  Info "推送成功"
  _elapsed $t_start
}

function cmd_release() {
  local t_start=$(date +%s)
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
  _elapsed $t_start
}

function cmd_icon() {
  local t_start=$(date +%s)
  require_modules
  cd "$S_DIR" && npm run icon
  local rc=$?
  _elapsed $t_start
  return $rc
}

function show_help() {
  cat <<'EOF'
Usage: ./dev.sh <command>

Commands:
  run         启动 Electron 开发模式（npm start）
  build       按当前平台构建目录版：Windows x64 或 Linux ARM64
  pack        构建并打包：dist/hterm-win32-x64-<版本>.zip 或 hterm-linux-arm64-<版本>.zip（按 200m 分片）
  incr        生成增量更新包（基于 dist.files.md5 对比）；Linux 执行 pack 时自动生成
  incr label  仅生成 dist.files.md5 标签文件
  test        运行自动化测试（node --test）
  icon        从 res/icon.svg 重新生成 PNG/ICO 图标
  new         末位版本号 +1，并在 change_log.txt 追加记录
  new major   中间位版本号 +1、末位归零
  push        将本地多个 commit squash 后推送到远程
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
  incr) shift; cmd_incr "${1:-}" ;;
  test) cmd_test ;;
  icon) cmd_icon ;;
  new) shift; cmd_new "${1:-}" ;;
  push) cmd_push ;;
  release) cmd_release ;;
  clean) cmd_clean ;;
  help|-h|--help) show_help ;;
  *) Error "未知命令: $1"; show_help; exit 1 ;;
esac
