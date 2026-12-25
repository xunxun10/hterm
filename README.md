<div align="center">

<img src="res/img/hterm.png" alt="HTerm" width="120" />

<h1>HTerm</h1>

<p><strong>基于 Electron 的 SSH 终端、文件传输与远程桌面工具</strong></p>
<p>集成多标签终端、远端 SFTP、VNC、远程桌面与加密凭据保险库，面向 Windows x64 与 Linux ARM64（UOS ARM）。</p>

<p>
  <a href="https://github.com/xunxun10/hterm/releases"><img alt="Version" src="https://img.shields.io/badge/version-0.1.0-blue.svg" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green.svg" /></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20(UOS%2Fdeepin%20ARM)-lightgrey.svg" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-22-47848F?logo=electron&logoColor=white" />
  <a href="https://github.com/xunxun10/hterm/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/xunxun10/hterm?style=social" /></a>
</p>

<p>
  <a href="#-特性">特性</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-使用指南">使用指南</a> ·
  <a href="#-安全与保险库">安全与保险库</a> ·
  <a href="#-编译">编译</a> ·
  <a href="#-已知限制">已知限制</a> ·
  <a href="#-第三方组件与许可证">许可证</a>
</p>

</div>

***

## ✨ 特性

| 能力 | 说明 |
| :--- | :--- |
| 🖥 **多标签终端** | 基于 xterm.js，支持 256 色、复制粘贴、自适应窗口、断线重连与本地语法高亮 |
| 📁 **内嵌 SFTP** | 在终端下方展开并复用当前 SSH 连接，同步当前目录，支持多选、拖放、递归传输与传输队列 |
| 🔗 **嵌套 SSH 跟随** | 在终端内手动 `ssh` 到下一台主机后，触发文件传输时自动识别并跟随，支持 A → B → C 链路 |
| 🖼 **VNC** | 独立窗口，内置 noVNC，支持保存密码、剪贴板粘贴、重连与全屏 |
| 🖥 **远程桌面 (RDP)** | Windows 调用系统 `mstsc.exe`；Linux 内置 IronRDP（WASM），支持证书指纹确认、全屏与重连 |
| 🎨 **主题皮肤** | 内置深色 / 淡色两套皮肤，即时切换并持久化 |
| 🌐 **`ssh://` 唤起** | 手动注册为浏览器协议处理程序后，链接仅预填新建连接或确认打开已保存连接，不会自动连接 |
| 🔒 **加密保险库** | 连接配置与凭据使用 AES-256-GCM 加密保存，支持主密码、系统安全存储与设备绑定自动解锁 |
| ⚖️ **跨平台** | Windows x64 与 Linux ARM64（UOS / deepin ARM），纯 JavaScript 依赖，无需编译原生模块 |

## 🚀 快速开始

1. 前往 [Releases](https://github.com/xunxun10/hterm/releases) 下载对应平台的发布包（Windows `.zip` / Linux ARM64 `.tar.gz`）。
2. 解压后直接运行：
   - Windows：运行 `hterm.exe`；
   - Linux：进入解压目录执行 `./hterm`。
3. 首次启动会创建本地加密保险库，点击“新建连接”即可开始使用。

源码运行：

```bash
npm install --omit=optional
npm start
```

> [!NOTE]
> Linux 版本内置 noVNC 与 IronRDP 客户端资源，无需安装 VNC Viewer 或 `xfreerdp` 等额外软件。

## 📖 使用指南

### 连接管理

- 支持 **SSH / VNC / RDP** 三种连接类型，新建/编辑连接时顶部选择类型，默认端口为 22 / 5900 / 3389。
- 支持密码、私钥（含口令）与 `ssh-agent` 认证；SSH 认证方式还可选择“使用其他主机密码”，复用其他已保存密码的 SSH 连接（支持链式共用，仅限同类型连接）。
- 主机地址支持 IPv4 范围写法，例如 `192.168.1.1-30`，保存时自动展开创建多个连接（仅 SSH，一次最多 1024 个）。
- 左侧连接列表支持分组、右键菜单、多选批量删除；“批量”按钮可按文本格式（`|` 或 Tab 分隔）新增、更新或删除连接，导出内容不包含明文密码。
- 标签栏右侧的搜索框支持按名称、主机、用户名、分组、端口等实时搜索；纯数字关键词会优先匹配主机地址末段。
- 首次连接会校验 `~/.ssh/known_hosts` 并显示 SHA-256 指纹，密钥变化时默认拒绝，需手动确认后才替换。
- SSH 连接可通过右键菜单用系统终端打开，外部终端不会接收保险库中的密码。

### 终端

- 每个标签独立连接，标签显示主机地址末尾便于区分；标签栏右侧 ⇅ 图标可在终端下方展开并同步远端 SFTP 面板。
- 终端当前目录优先使用 shell 的 OSC 7 上报，未上报时识别 `cd` / `pushd` 命令。
- 嵌套 SSH 识别仅在触发文件传输时通过远程进程状态（`/proc` 或 `ps`）探测，不读取键盘输入、不后台轮询，也不干扰终端会话。
- 支持选中自动复制、右键复制/粘贴，快捷键 `Ctrl+Shift+C` / `Ctrl+Shift+V` 或 `Ctrl+Insert` / `Shift+Insert`。
- 顶部右侧按钮可切换极简模式，只保留标签栏及以下区域，状态自动保存。

### SFTP 文件传输

- 只显示远端目录，路径栏为可点击面包屑；单击目录进入，双击文件下载。
- 支持勾选/全选多选，右键上传/下载；上传在本地选择器中可同时选择多个文件与文件夹，下载通过系统保存对话框选择位置。
- 传输队列显示在底部单行状态栏，点击查看全部任务、取消、重试与清除已完成。
- 冲突处理固定为逐个询问，可勾选“对后续冲突使用相同处理方式”；递归传输跳过符号链接；写入采用临时文件加最终重命名。
- 远端文件操作仅支持上传、下载与重命名，不提供新建文件夹和远程删除功能。

### VNC 与远程桌面

- **VNC**：打开独立窗口，内置 noVNC，支持密码保存/提示输入/失败后重新输入、剪贴板、Ctrl+Alt+Del、重连、关闭与全屏（`F11`）。
- **Windows RDP**：调用系统 `mstsc.exe` 打开独立窗口，生成临时 UTF-16LE `.rdp` 文件并自动删除，登录密码由系统远程桌面提示输入。
- **Linux RDP**：内置 IronRDP（WASM），通过本机 RDCleanPath WebSocket 代理连接，仅接受 TLS/NLA 服务器，拒绝旧版 Standard RDP Security。
- **Linux RDP 证书信任**：首次连接显示服务器 TLS 证书 SHA-256 指纹并记录到数据目录的 `rdp_known_hosts.json`，证书变化会再次提醒，实际建立会话时再次核对指纹。
- 窗口关闭、锁定保险库或应用退出时，会同步关闭转发代理与连接并清理临时文件。

### 外观与 `ssh://` 唤起

- “设置 → 通用 → 外观”提供深色 / 淡色两套皮肤，切换立即生效并保存到数据目录的 `ui-state.json`。
- 在“设置 → 通用 → 浏览器唤起”手动点击“注册为 ssh:// 处理程序”后，`ssh://[user@]host[:port]` 链接会唤起 HTerm 预填新建连接对话框（匹配已保存连接时先确认），路径、查询参数、命令与链接中的密码会被拒绝或忽略；启动和安装时不会自动注册。

## 🔒 安全与保险库

- 保险库文件位于数据目录的 `hterm.local/vault.json`，可通过环境变量 `HTERM_DATA_DIR` 覆盖数据目录。
- 连接配置与凭据使用随机 32 字节 DEK 以 **AES-256-GCM** 加密，DEK 通过系统安全存储（Windows DPAPI / Linux libsecret / KWallet）、设备绑定或主密码包装。
- 设置主密码后自动解锁包装会被移除，每次启动必须输入主密码；安全级别显示为 **“安全模式”**。
- 未设置主密码的自动解锁模式统一显示为 **“需加固”** 并带警示样式：自动解锁仅用于避免凭据明文落盘，不能防御已控制当前用户会话的本机恶意程序。
- 解锁后的明文与 DEK 仅存在于主进程内存，渲染进程只能获取脱敏后的连接列表；锁定会断开所有会话、取消传输并清除内存状态。
- 保存采用临时文件 + `fsync` + 原子重命名，保留上一版 `vault.json.bak`，Linux 下权限为 `0600`。
- 不提供重置保险库操作；忘记主密码或自动解锁失效时，请退出应用后手动备份/删除 `vault.json` 重新开始。
- 日志中的敏感字段会被替换为 `***`，终端输出不写入日志。

## 🛠 编译

| 平台 | 命令 | 产物 |
| :--- | :--- | :--- |
| Windows x64 | `./dev.sh build` | `dist/win-unpacked/` |
| Windows x64 | `./dev.sh pack` | `dist/hterm-win32-x64-<版本>.zip` |
| Linux ARM64 | `./dev.sh pack`（ARM 机器上） | `dist/hterm-linux-arm64-<版本>.tar.gz` |

```bash
npm install --omit=optional
npm start          # 开发模式启动
npm test           # 运行自动化测试
npm run dist       # Windows 目录版
npm run dist-full  # Windows NSIS 安装包
npm run arm        # Linux ARM64 目录版
```

Linux ARM64 压缩包需在 ARM 机器（或 GitHub Actions 的 `ubuntu-24.04-arm`）上构建以保留可执行权限。若 UOS 启动时提示 SUID sandbox 错误，可修复 `chrome-sandbox` 权限后运行：

```bash
sudo chown root:root chrome-sandbox
sudo chmod 4755 chrome-sandbox
./hterm
```

## ⚠️ 已知限制

- 不支持在连接配置里设置跳板机 / ProxyJump、端口转发、X11 转发和本地 Shell；嵌套 SSH 跟随仅跟踪前台交互式 `ssh` / `dbclient` 进程，`tmux` / `screen` 内部启动的 ssh 暂不跟踪。
- 多跳链路统一经第一级 SSH 会话转发，不保证与交互终端实际经过的网络路径一致；远程主机需支持 POSIX `sh` 并能读取 `/proc` 或 `ps`。
- 传输暂不支持断点续传，取消/失败后重试会从头开始；递归传输会跳过符号链接。
- 交互式双因素认证不会自动完成，复杂多因子场景建议使用密钥 + agent 或外部终端。
- VNC 经典密码认证较弱，建议仅在可信网络或配合 SSH/隧道/VPN 使用。
- Linux 内置远程桌面不支持旧版 Standard RDP Security，也不提供音频、磁盘映射、多显示器与 RemoteApp 等高级重定向。
- VNC / 远程桌面均为独立窗口，不占用主窗口标签页。

## 📄 第三方组件与许可证

- 本项目基于 [MIT License](LICENSE) 开源。
- [xterm.js](https://xtermjs.org/)：终端渲染（MIT）。
- [ssh2](https://github.com/mscdex/ssh2)：SSH / SFTP 协议实现（MIT）。
- [ws](https://github.com/websockets/ws)：本机 VNC WebSocket 桥与 RDCleanPath 代理（MIT）。
- [noVNC](https://github.com/novnc/noVNC) 1.7.0：随包分发的 VNC 客户端（MPL-2.0，见 `lib/novnc/LICENSE.txt`）。
- [IronRDP](https://github.com/Devolutions/IronRDP)：`@devolutions/iron-remote-desktop` 0.12.1 与 `@devolutions/iron-remote-desktop-rdp` 0.9.0（MIT OR Apache-2.0，见 `lib/ironrdp/`）。

***

<div align="center">

**如果这个项目对你有帮助，欢迎点一个 ⭐ Star！**

</div>
