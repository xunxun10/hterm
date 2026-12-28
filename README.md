<div align="center">

<img src="res/img/hterm.png" alt="HTerm" width="120" />

<h1>HTerm</h1>

<p><strong>基于 Electron 的 SSH 终端、文件传输与远程桌面工具</strong></p>
<p>集成 SSH / SFTP、VNC、远程桌面与加密保险箱；面向 UOS / deepin ARM64 与 Windows。</p>

<p>
  <a href="https://github.com/xunxun10/hterm/releases"><img alt="Version" src="https://img.shields.io/badge/version-0.1.4-blue.svg" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green.svg" /></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20(UOS%2Fdeepin%20ARM)-lightgrey.svg" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-22-47848F?logo=electron&logoColor=white" />
  <a href="https://github.com/xunxun10/hterm/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/xunxun10/hterm?style=social" /></a>
</p>

<p>
  <a href="#-特性">特性</a> ·
  <a href="#-界面预览">界面预览</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-使用指南">使用指南</a> ·
  <a href="#-安全与保险箱">安全与保险箱</a> ·
  <a href="#-编译">编译</a> ·
  <a href="#-已知限制">已知限制</a> ·
  <a href="#-许可证">许可证</a>
</p>

</div>

***

## 🎯 为什么选 HTerm

- **适合谁**：UOS / deepin / 麒麟等信创 ARM64 桌面用户，以及需要 SSH / SFTP / VNC / RDP 的 Windows 用户。
- **补什么缺口**：UOS / deepin 系统默认未内置图形化 SFTP、多级跳板机、SSH X11 转发和远程桌面客户端；HTerm 把这些集成进一个应用，无需再额外安装 SFTP 客户端、VNC Viewer 或 xfreerdp。
- **立即下载**：前往 [Releases](https://github.com/xunxun10/hterm/releases) 下载 `hterm-linux-arm64-*.zip` 或 `hterm-win32-x64-*.zip`，解压后直接运行。

## 🖼️ 界面预览

<p align="center">
  <img src="res/img/help/demo.gif" alt="HTerm 演示：连接 SSH、执行命令并展开内嵌 SFTP" width="900" />
</p>

## ✨ 特性

| 能力 | 说明 |
| :--- | :--- |
| 🖥 **多标签终端** | 多标签 SSH，支持 256 色、复制粘贴、自适应窗口与断线重连 |
| 📁 **内嵌 SFTP** | 跟随当前 SSH 目录，支持多选、拖放、递归传输与队列 |
| 🔗 **嵌套 SSH** | 在终端内继续 `ssh` 后仍可使用文件传输 |
| 🧭 **跳板机** | 选择已保存 SSH 连接作为跳板，支持多级链式跳板与 SFTP 跟随 |
| 🖥 **X11 转发** | 传统 SSH X11 中继；Windows 内置隔离 X 服务器，Linux 复用桌面自带 X 服务（通常无需额外安装） |
| 🖼 **VNC** | 独立窗口，支持剪贴板、重连与全屏 |
| 🖥 **远程桌面** | 独立窗口；Windows 使用系统远程桌面，Linux 内置客户端 |
| 🎨 **主题皮肤** | 深色 / 淡色两套皮肤 |
| 🌐 **`ssh://` 唤起** | 可注册为浏览器链接处理程序 |
| 🔒 **加密保险箱** | 普通连接自动解锁，保险箱连接按需输入主密码 |
| ⚖️ **跨平台** | Windows x64 与 Linux ARM64（UOS / deepin ARM） |

## 🚀 快速开始

1. 前往 [Releases](https://github.com/xunxun10/hterm/releases) 下载对应平台压缩包。
2. 解压后运行 `hterm`（Windows 运行 `hterm.exe`）。
3. 首次启动会创建本地保险箱，点击“新建连接”即可开始使用。

源码运行：

```bash
npm install --omit=optional
npm start
```

> [!NOTE]
> VNC、远程桌面客户端与 Windows 隔离 X 服务器已内置，无需额外安装。

## 📖 使用指南

### 连接管理

- 支持 **SSH / VNC / RDP**，可使用密码、私钥或 `ssh-agent` 认证。
- 可选择“放入保险箱”，打开时按需输入主密码解密。
- 支持分组（单击折叠、双击重命名，记住折叠状态）、右键菜单、多选删除与批量文本编辑。
- 搜索框支持按名称、主机、用户名、分组等实时过滤连接。
- 支持 `ssh://` 链接唤起，新建或打开连接前会先确认。

### 终端与 SFTP

- 每个标签独立连接，顶部按钮可切换极简模式。
- 终端下方可展开 SFTP 面板并同步当前目录，支持传输队列与冲突询问。
- 支持选中自动复制、右键复制粘贴与常用快捷键。

### 跳板机与 X11 转发

- **跳板机**：SSH 连接可在“跳板机”中选择另一个已保存的 SSH 连接；跳板机自身也可继续选择下一跳，形成多级链式跳板。首次连接会逐跳确认主机密钥，需要密码时逐跳提示；终端、SFTP 与传输任务共用同一条链路，关闭全部目标会话后自动回收跳板机会话。
- **X11 转发**：SSH 连接可勾选“启用 X11 转发”。Windows 版“本地 X 显示”留空时，HTerm 为每个 SSH 会话按需启动独立隔离的 X 服务器（内置 VcXsrv）：生成随机 `MIT-MAGIC-COOKIE-1` cookie，禁用剪贴板共享，会话结束自动关闭并清理。Linux 留空使用本机已有 X 服务器（读取 `DISPLAY`，未设置默认 `:0`）：常见 Linux 桌面（X11 会话，或带 Xwayland 的 Wayland 会话）通常已自带，无需额外安装，无图形界面的服务器或未启用 Xwayland 的环境需自行准备；填写 `:0` 等地址同样改用本机已有 X 服务器（Windows 需自行准备，隔离较弱）。
- X11 转发仅对可信服务器启用；X11 协议隔离较弱，请勿对不信任的服务器打开。

### VNC 与远程桌面

- **VNC** 与**远程桌面**均在独立窗口打开，支持全屏与重连。
- Windows 远程桌面调用系统 `mstsc.exe`，Linux 使用内置远程桌面。
- Linux 远程桌面首次连接会校验证书指纹，仅支持 TLS / NLA。

## 🔒 安全与保险箱

- 连接信息与凭据加密保存在本地，锁定后清除内存中的凭据。
- 普通连接自动解锁；放入保险箱的连接仅在打开时要求输入主密码。
- 解锁保险箱 12 小时后自动锁定，普通连接不受影响。
- 顶部状态只显示“保险箱已解锁 / 保险箱已锁定”；安全级别“安全模式 / 需加固”仅在安全设置中显示。
- 跳板机若位于保险箱区，打开依赖它的连接同样需要先解锁保险箱。
- X11 转发默认关闭，仅按连接启用；Windows 使用每会话隔离实例、随机认证 cookie 并默认禁用剪贴板，远端图形程序仍可访问该隔离显示中的窗口与输入。请保持系统防火墙开启，不要为内置 X 服务器放行外部入站连接。
- 不提供重置保险箱功能，忘记主密码需手动处理数据目录中的保险箱文件。

## 🛠 编译

```bash
npm install --omit=optional
./dev.sh run        # 开发模式启动
./dev.sh build      # 构建当前平台产物
./dev.sh pack       # 打包发布压缩包
./dev.sh incr       # 生成增量包
```

也可以使用 npm 脚本：

```bash
npm start
npm test
npm run dist        # Windows x64 目录版
npm run dist-full   # Windows 安装包
npm run arm         # Linux ARM64 目录版
```

Linux ARM64 产物需在 ARM 环境构建，完整命令可执行 `./dev.sh` 查看。

## ⚠️ 已知限制

- Linux 版 X11 转发复用本机已有 X 服务器，不内置 X 服务器：常见 Linux 桌面（X11 会话，或带 Xwayland 的 Wayland 会话）通常已自带，无需额外安装；无图形界面的服务器或未启用 Xwayland 的纯 Wayland 环境需自行准备。Windows 版内置 VcXsrv 仅用于隔离 X 转发，仍会监听 TCP，因此依赖高强度随机 cookie 与本机防火墙，勿放行外部入站。
- SFTP 不支持断点续传。
- Linux 远程桌面不支持旧版 Standard RDP Security（不安全），也不支持音频、磁盘映射等高级功能。

## 📄 许可证

本项目基于 [MIT License](LICENSE) 开源。

- [Electron](https://www.electronjs.org/)
- [xterm.js](https://xtermjs.org/)
- [ssh2](https://github.com/mscdex/ssh2)
- [ws](https://github.com/websockets/ws)
- [noVNC](https://github.com/novnc/noVNC)
- [IronRDP](https://github.com/Devolutions/IronRDP)
- [VcXsrv](https://github.com/marchaesen/vcxsrv)（Windows 内置 X 服务器，GPLv3，许可与源码获取说明见 `resources/xserver/VcXsrv-NOTICE.txt`）

其他第三方组件与许可证见 `lib` 目录及 `package.json`。

***

<div align="center">

**如果这个项目对你有帮助，欢迎点一个 ⭐ Star！**

</div>
