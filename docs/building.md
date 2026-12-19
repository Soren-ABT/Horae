# 从源码构建 Horae

[返回首页](../README.md) · [贡献指南](../CONTRIBUTING.md)

## 本机启动

Windows x64 环境需要 pnpm 11.25.0 和 Rust 1.96.0 的 MSVC 工具链。下列脚本将 Node 24.22.2 下载至当前项目的 .tools 目录。如果已经安装了该版本的 Node，可以直接从依赖安装开始。

```powershell
# 首次准备：只下载到项目 .tools，不改全局 Node。
.\scripts\setup-node.ps1
$env:Path = "$PWD\.tools\node-v24.22.2-win-x64;" + $env:Path
pnpm install --frozen-lockfile
pnpm native:build
pnpm native:documents
pnpm check:public
pnpm demo
pnpm demo:recovery
pnpm desktop
```

Electron 安装脚本下载失败时，关闭本项目的 Electron 后运行 `.\scripts\setup-electron.ps1`：它只下载锁定版本的官方 Windows x64 压缩包，按已安装 npm 包附带的 SHA-256 校验，然后准备项目内二进制。不会修改全局安装。依赖策略在 `pnpm-workspace.yaml`；pnpm 11 不再从 `.npmrc` 读取这些非认证配置。

`native:documents` 为 PDF 原件捕获与解析进程守护编译独立的 `documents-v1` helper，不替换现有后台可能占用的默认 helper。PDF 阅读依赖锁定的 PDF.js 与本平台 Canvas 附加模块；当前仅验证 Windows x64，不会自动安装 OCR、WSL 或 Docker。

桌面默认使用 Electron 用户数据目录下的 `runtime`，可用 `HORAE_DATA_DIR` 指定；`.horae/desktop` 仅是直接使用控制器库时的默认目录。CLI 默认使用 `.horae/default`。原生 helper 可用时，关闭桌面窗口只断开界面，后台继续；重新打开会认证并重连同一后台。“停止后台并退出”先停止新执行、取消未完成任务并对账，只有确认收束后才退出。未决操作无法确认时报告错误，保留后台供查询。没有 helper 或 DPAPI 不可用时降为明确标识的 stdio 预览，关闭界面也关闭其子进程，禁用凭证保存。

`pnpm desktop:test` 需要先执行 `pnpm desktop:build`；测试使用隐藏 Electron 窗口和独立临时数据目录。原生 DPAPI 测试必须处于实际 Windows 用户会话，受限沙箱 token 可能返回 OS 错误 2；这不意味着产品需要管理员权限。测试不会用明文替代 DPAPI。

`demo` 跑四领域固定任务。`demo:recovery` 会在准入落盘后、效果完成但确认前分别强制结束它自己启动的后台进程，再恢复并验证操作身份和费用没有重复。它不终止其他程序。

better-sqlite3 13.0.3 已附带 N-API 预编译文件；项目关闭该包安装期 node-gyp 构建，并对实际加载的 SQLite 做运行检查。其他平台/架构尚未验证，不保证无需原生构建工具。

## Windows x64 安装包

打包脚本默认使用本项目 .tools 目录中的 node.exe。可以先运行 `.\scripts\setup-node.ps1`，也可以用 HORAE_PACKAGE_NODE 指定相同版本的 node.exe 绝对路径。完成两个原生辅助程序的构建后，运行 `pnpm desktop:package:windows`。安装程序输出到 `.cache/windows-release`，首次构建会准备 NSIS 工具。`pnpm desktop:package:windows --unpacked` 生成同目录下的 `win-unpacked/Horae.exe`，可用来验证打包版启动和随包发布的运行时。安装应用默认使用当前 Windows 用户的 Electron 数据目录。

从同一渠道安装新版本前，在旧版选择「停止后台并退出」。常规卸载保留用户数据。需要一并移除默认数据目录时，先备份，再以 `--delete-app-data` 启动安装目录中的卸载程序。

## 签名发行与更新

`pnpm desktop:package` 在对应架构的原生主机上生成 Windows x64 NSIS、Linux x64 AppImage 或 macOS arm64 DMG／ZIP。使用项目锁定的 Node、pnpm、Electron 和已安装依赖。Linux 的 `node-pty` 构建需要 Python 3、C++ 工具链和 make。签名构建用 `--release --version <版本> --channel stable|preview`。稳定版使用 `x.y.z`，预览版使用 `x.y.z-preview.n`。输出在 `.cache/desktop-release/<系统>-<架构>/<版本>`。

- `HORAE_RELEASE_FEED_FILE` 指向本机 JSON 文件。字段包括 `format`（固定为 `1`）、`origin`（HTTPS 发布根路径）、`publicKey`（Ed25519 SPKI DER 的 Base64）、`channel`。Windows 还需要 `windowsPublisher`，填写 Authenticode 证书的发布者名称。
- Windows 构建启用 Authenticode，需要构建主机可访问签名身份。macOS 需要 Developer ID Application 以及 Apple 公证身份。Linux 的发布身份由签名清单绑定软件包原字节。构建命令输出本地文件供签署和分发。[Electron Builder 签名](https://www.electron.build/docs/features/code-signing/) · [Apple 公证](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- `HORAE_RELEASE_SIGNING_KEY_FILE` 指向发行私钥 PEM。用 `pnpm desktop:sign-release --asset <安装文件> --out <通道目录> --platform win32-x64|linux-x64|darwin-arm64 --version <版本> --channel stable|preview` 签名。macOS 的更新文件是 ZIP。将同一个通道的安装文件和 `<系统>-<架构>.json` 清单放在 HTTPS 发布根下的 `stable/` 或 `preview/`。

首次启用更新需安装预先配置签名源的构建。此后可在「关于」页检查更新、切换通道、下载或取消下载。点「备份并重启安装」后，主控收尾并确认停止，数据库和制品备份写入桌面用户数据目录的 `updates/<attempt.id>`。`updates/update.json` 记录目标版本和中断状态。目标版本成功打开运行库及桌面页面后确认升级。Linux AppImage 在原目录原子替换，并保留此前可执行文件。

需要回退升级数据时，关闭应用和同一 profile 的后台，再运行 `pnpm horae recover-upgrade <upgrade-backup> --data-dir <stopped-profile>`。该命令核对备份所属目录、数据库和制品哈希，恢复同一路径中的数据库与原件。原来的数据库另存，系统凭据仍位于同一 vault。
