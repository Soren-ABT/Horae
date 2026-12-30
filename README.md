# Horae

[English](README.en.md) · [使用指南](#使用指南) · [参与开发](CONTRIBUTING.md) · [安全反馈](SECURITY.md) · [Apache-2.0](LICENSE)

Horae 是一个在本机运行的 AI 工作台。你可以在同一段对话里查资料、读论文、改代码、写 LaTeX，随时检查模型实际读了什么、改了哪些文件、还有哪些操作需要授权。桌面端、命令行和 TypeScript SDK 共用任务运行时。

**[下载 v0.1.0-preview.1 · Windows x64](https://github.com/Soren-ABT/Horae/releases/tag/v0.1.0-preview.1)**　这是未签名的开发预览版。安装前可运行 `Get-FileHash -Algorithm SHA256 .\Horae-Setup-0.1.0-preview.1-x64.exe`，与发布页的 `SHA256SUMS.txt` 核对。升级前请备份已有数据。

![Horae 编程模式在保留原稿的同时创建独立的 LaTeX 文件，并展示变更回执](docs/images/file-recovery.png)

_来自[桌面回归测试](tests/e2e/native-write-recovery.spec.ts)的真实界面。左上角的 Hephaestus 是编程模式。测试使用本地模拟服务，在工具调用中断后核对新文件内容和原稿。_

## 先搜一份自己的资料

1. 在「资料空间」导入 Markdown、UTF-8 纯文本或带文字层的 PDF。将搜索框右侧的选项从名称搜索切到「正文」。
2. 输入原文里的型号、版本号或一句话。点击结果查看命中的文本位置或 PDF 物理页。扫描页可能没有可检索的文字。
3. 在任务里绑定需要的知识库，再请模型查找并引用原文。任务保留绑定时的资料版本。已有资料可先[预览索引升级](docs/knowledge-reindex.zh-CN.md)。

**只配置聊天 API 就能用。** 全文索引和正文搜索都在本机运行，不消耗模型 token。交给云端聊天模型的片段仍会发送给该服务，并按服务商规则计费。

需要按语义检索时，可在「设置 → API 与模型 → 模型角色池 → 语义检索」指定向量模型。云端向量服务会接收待编码的文本。也可以用已有的本机兼容服务，或[单独安装 ONNX 工具](tools/knowledge-onnx/README.md)加载自备的 BGE 或 Qwen3 权重。安装包不含权重，无需 Ollama。详见[检索方式、数据去向与故障恢复](docs/knowledge-index.zh-CN.md)。

## 从源码运行演示

在 Windows x64 上准备 Git、Node.js 24.22.2、pnpm 11.25.0 和 Rust 1.96.0（MSVC 工具链）。在 PowerShell 中运行以下命令。

```powershell
git clone https://github.com/Soren-ABT/Horae.git
cd Horae
pnpm install --frozen-lockfile
pnpm native:build
pnpm native:documents
pnpm demo
```

`pnpm demo` 使用固定数据，依次运行编程、科研、推理和通用任务。检查每项的 `status` 和 `evidence`，预期分别为 `ACCEPTED` 和 `PASS`。这个演示无需模型密钥。首次安装需要联网。

### 在桌面上做第一个任务

安装后启动 Horae。使用源码时，运行 `pnpm desktop`。首次构建会下载校验过的 Tectonic 引擎，首次启动还可能需要下载 Electron。遇到下载或本机工具链问题，可查阅[构建说明](docs/building.md)。

1. 在「设置 → API 与模型」添加自己的连接，选择支持工具调用的模型。先用临时项目试用，保留逐次审批。
2. 新建会话，选择这个项目，试试下面的请求。

   > 在项目里新建一份 notes.md，写下三个待办事项。保留原有文件，写完后重新读取并核对内容。

3. 核对审批中的目录和变更范围。完成后点击文件回执查看差异，再到目标目录确认内容。若任务绑定的是内部工作副本，请先确认文件交付的位置。

模型请求可能把输入、附件摘录和工具结果发送给你配置的服务。请先确认服务和授权范围，尤其是在使用私人文档、终端、浏览器或远程工具时。详见[数据与权限](SECURITY.md)。

## 使用指南

| 想做的事                                         | 从这里开始                                             |
| ------------------------------------------------ | ------------------------------------------------------ |
| 看流式回复、展开模型提供的公开摘要、查看工具活动 | [对话与工作区](docs/流式对话与工作区.md)               |
| 设置上下文窗口、管理记忆、切换模型及协作方式     | [模型与上下文](docs/model-collaboration-and-memory.md) |
| 查找文献、预览文档、编辑和编译 LaTeX             | [科研模式与资料库](docs/latex-and-library.md)          |
| 搜正文、定位 PDF、启用可选的语义检索             | [知识库索引与检索](docs/knowledge-index.zh-CN.md)      |
| 设定个人偏好和项目指令                           | [AgentMD](docs/agentmd.md)                             |
| 从终端运行任务、连接 SDK、MCP 或编辑器           | [命令行与集成](docs/cli.md)                            |
| 排查没有回复、工具没有执行、文件没有出现         | [故障排查](docs/流式对话故障排查.md)                   |

## 怎么验证一次工作

长任务同时受调用额度、授权和模型能力约束。遇到截断的写入请求，运行时可以在预算内请求模型重新生成。遇到执行结果不明的操作，请先核对已有文件和回执。盲目重发写入可能导致重复修改。

```powershell
pnpm check:public
pnpm desktop:build
pnpm desktop:test:public
pnpm demo:recovery
```

- `check:public` 检查类型、模块依赖、编译资源、独立 ONNX 工具和[公开回归集](scripts/check-public.mjs)。
- `pnpm test` 运行随源码提供的扩展测试。具备原始历史快照时，可用 `pnpm test:all` 追加旧版对照。
- `desktop:test:public` 在独立的 Electron 用户目录里测试资料导入、正文与 PDF 定位、模型连接、文件写入、工具协议、审批、上下文与持续目标。模型调用使用本地模拟服务。
- `demo:recovery` 在两个不同阶段终止演示后台，再验证恢复后的执行回执与费用记录。

这些检查只覆盖指定场景。真实模型的长任务成功率、跨供应商表现、其他平台的完整体验仍需独立验证。历史版本对照和内部评估所需快照不随源码分发，完整测试范围见[贡献指南](CONTRIBUTING.md)。

## 参与和许可

欢迎提交带最小复现的 [Issue](https://github.com/Soren-ABT/Horae/issues) 或 [Pull Request](CONTRIBUTING.md)。报告安全问题前，请先阅读[安全反馈说明](SECURITY.md)。

Horae 自有代码采用 [Apache License 2.0](LICENSE)。[NOTICE](NOTICE) 与[第三方声明](THIRD_PARTY_NOTICES.md)列出字体、图标、动效、写作技能和执行策略等材料的来源与许可。
