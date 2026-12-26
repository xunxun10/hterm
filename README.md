<div align="center">

<img src="res/img/hterm.png" alt="HTerm" width="120" />

<h1>HTerm</h1>

<p><strong>基于 Electron 的 SSH 终端、文件传输与远程桌面工具</strong></p>
<p>集成 SSH / SFTP、VNC、远程桌面与加密保险箱，支持 Windows 与 Linux ARM64。</p>

<p>
  <a href="https://github.com/xunxun10/hterm/releases"><img alt="Version" src="https://img.shields.io/badge/version-0.1.2-blue.svg" /></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-green.svg" /></a>
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20(UOS%2Fdeepin%20ARM)-lightgrey.svg" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-22-47848F?logo=electron&logoColor=white" />
  <a href="https://github.com/xunxun10/hterm/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/xunxun10/hterm?style=social" /></a>
</p>

<p>
  <a href="#-特性">特性</a> ·
  <a href="#-快速开始">快速开始</a> ·
  <a href="#-使用指南">使用指南</a> ·
  <a href="#-安全与保险箱">安全与保险箱</a> ·
  <a href="#-编译">编译</a> ·
  <a href="#-已知限制">已知限制</a> ·
  <a href="#-许可证">许可证</a>
</p>

</div>

***

## ✨ 特性

| 能力 | 说明 |
| :--- | :--- |
| 🖥 **多标签终端** | 多标签 SSH，支持 256 色、复制粘贴、自适应窗口与断线重连 |
| 📁 **内嵌 SFTP** | 跟随当前 SSH 目录，支持多选、拖放、递归传输与队列 |
| 🔗 **嵌套 SSH** | 在终端内继续 `ssh` 后仍可使用文件传输 |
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
> VNC 与远程桌面客户端已内置，无需额外安装。

## 📖 使用指南

### 连接管理

- 支持 **SSH / VNC / RDP**，可使用密码、私钥或 `ssh-agent` 认证。
- 可选择“放入保险箱”，打开时按需输入主密码解密。
- 支持分组（双击分组名可重命名）、右键菜单、多选删除与批量文本编辑。
- 搜索框支持按名称、主机、用户名、分组等实时过滤连接。
- 支持 `ssh://` 链接唤起，新建或打开连接前会先确认。

### 终端与 SFTP

- 每个标签独立连接，顶部按钮可切换极简模式。
- 终端下方可展开 SFTP 面板并同步当前目录，支持传输队列与冲突询问。
- 支持选中自动复制、右键复制粘贴与常用快捷键。

### VNC 与远程桌面

- **VNC** 与**远程桌面**均在独立窗口打开，支持全屏与重连。
- Windows 远程桌面调用系统 `mstsc.exe`，Linux 使用内置远程桌面。
- Linux 远程桌面首次连接会校验证书指纹，仅支持 TLS / NLA。

## 🔒 安全与保险箱

- 连接信息与凭据加密保存在本地，锁定后清除内存中的凭据。
- 普通连接自动解锁；放入保险箱的连接仅在打开时要求输入主密码。
- 解锁保险箱 12 小时后自动锁定，普通连接不受影响。
- 顶部状态只显示“保险箱已解锁 / 保险箱已锁定”；安全级别“安全模式 / 需加固”仅在安全设置中显示。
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

- 不支持跳板机配置、端口转发、X11 转发与本地 Shell；嵌套 SSH 仅跟随终端中手动发起的 `ssh`。
- SFTP 不支持断点续传、新建文件夹与远程删除。
- Linux 远程桌面不支持旧版 Standard RDP Security，也不支持音频、磁盘映射等高级功能。

## 📄 许可证

本项目基于 [MIT License](LICENSE) 开源。

- [Electron](https://www.electronjs.org/)
- [xterm.js](https://xtermjs.org/)
- [ssh2](https://github.com/mscdex/ssh2)
- [ws](https://github.com/websockets/ws)
- [noVNC](https://github.com/novnc/noVNC)
- [IronRDP](https://github.com/Devolutions/IronRDP)

其他第三方组件与许可证见 `lib` 目录及 `package.json`。

***

<div align="center">

**如果这个项目对你有帮助，欢迎点一个 ⭐ Star！**

</div>
