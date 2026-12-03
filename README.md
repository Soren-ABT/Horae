# Horae

Horae 是一个本地运行的 AI 任务工作台。可以从 Electron 桌面或命令行创建会话，连接模型，让它在授权范围内读取资料、操作工作副本和交付结果。桌面端提供内置浏览器、PDF 阅读、任务审批，以及可由用户介入的双席讨论。TypeScript SDK 和本地后台复用同一套会话接口。

## 本机启动

已验证开发平台：Windows x64，Node 24.22.2，pnpm 11.25.0，Rust 1.96.0，Electron 45.1.0。以下命令要求 PATH 中已有 pnpm 11.25.0；`setup-node.ps1` 只准备 Node。项目 `.node-version` 固定 Node 基线；`engines` 允许同一 LTS 的较早开发运行时，但验收使用固定版本。原生 helper 需要已有的 Rust Windows x64 工具链，不需要安装第三方 Rust 包或全局 MSVC/SDK。

```powershell
# 首次准备：只下载到项目 .tools，不改全局 Node。
.\scripts\setup-node.ps1
$env:Path = "$PWD\.tools\node-v24.22.2-win-x64;" + $env:Path
pnpm install --frozen-lockfile
pnpm native:build
pnpm native:documents
pnpm typecheck
pnpm demo
pnpm demo:recovery
pnpm desktop
```

Electron 安装脚本下载失败时，关闭本项目的 Electron 后运行 `.\scripts\setup-electron.ps1`：它只下载锁定版本的官方 Windows x64 压缩包，按已安装 npm 包附带的 SHA-256 校验，然后准备项目内二进制。不会修改全局安装。依赖策略在 `pnpm-workspace.yaml`；pnpm 11 不再从 `.npmrc` 读取这些非认证配置。

`native:documents` 为 PDF 原件捕获与解析进程守护编译独立的 `documents-v1` helper，不替换现有后台可能占用的默认 helper。PDF 阅读依赖锁定的 PDF.js 与本平台 Canvas 附加模块；当前仅验证 Windows x64，不会自动安装 OCR、WSL 或 Docker。

桌面默认使用 Electron 用户数据目录下的 `runtime`，可用 `HORAE_DATA_DIR` 指定；`.horae/desktop` 仅是直接使用控制器库时的默认目录。CLI 默认使用 `.horae/default`。原生 helper 可用时，关闭桌面窗口只断开界面，后台继续；重新打开会认证并重连同一后台。“停止后台并退出”先停止新执行、取消未完成任务并对账，只有确认收束后才退出。未决操作无法确认时报告错误，保留后台供查询。没有 helper 或 DPAPI 不可用时降为明确标识的 stdio 预览，关闭界面也关闭其子进程，禁用凭证保存。

`pnpm desktop:test` 需要先执行 `pnpm desktop:build`；测试使用隐藏 Electron 窗口和独立临时数据目录。原生 DPAPI 测试必须处于实际 Windows 用户会话，受限沙箱 token 可能返回 OS 错误 2；这不意味着产品需要管理员权限。测试不会用明文替代 DPAPI。

`demo` 跑四领域固定任务。`demo:recovery` 会在准入落盘后、效果完成但确认前分别强制结束它自己启动的后台进程，再恢复并验证操作身份和费用没有重复。它不终止其他程序。

better-sqlite3 13.0.3 已附带 N-API 预编译文件；项目关闭该包安装期 node-gyp 构建，并对实际加载的 SQLite 做运行检查。本机验收 SQLite 为 3.53.4。其他平台/架构尚未验证，不保证无需原生构建工具。

## 验证源码

安装依赖后运行以下命令，可以构建核心模块、检查类型和模块边界，并运行使用公开夹具的回归用例。

```powershell
pnpm build
pnpm typecheck
pnpm architecture
pnpm boundaries
pnpm exec vitest run tests/verification.test.ts tests/browser-contracts.test.ts tests/browser-workspace.test.ts tests/reasoning-directed-dialogue.test.ts --maxWorkers=1
```

2026-12-03 的源码在严格导入检查中有一处已知违规。`features/chat/composer-controls.tsx` 直接引用了设置模块的 `registry.ts`。

完整的 `pnpm check` 还会执行历史版本对照、迁移和内部评估，其中部分用例需要另行准备的 `research/` 快照。四领域验证器使用的公开夹具见 [G0 任务包](evals/g0/README.md)。

### Windows x64 安装包

完成上面的依赖与两个原生 helper 构建后，运行 `pnpm desktop:package:windows`。安装程序输出到 `.cache/windows-release`，首次构建会准备 NSIS 工具。`pnpm desktop:package:windows --unpacked` 生成同目录下的 `win-unpacked/Horae.exe`，可用来验证打包版启动和随包发布的运行时。安装应用默认使用当前 Windows 用户的 Electron 数据目录。

从同一渠道安装新版本前，在旧版选择「停止后台并退出」。常规卸载保留用户数据。需要一并移除默认数据目录时，先备份，再以 `--delete-app-data` 启动安装目录中的卸载程序。

### 签名发行与更新

`pnpm desktop:package` 在对应架构的原生主机上生成 Windows x64 NSIS、Linux x64 AppImage 或 macOS arm64 DMG／ZIP。使用项目锁定的 Node、pnpm、Electron 和已安装依赖。Linux 的 `node-pty` 构建需要 Python 3、C++ 工具链和 make。签名构建用 `--release --version <版本> --channel stable|preview`。稳定版使用 `x.y.z`，预览版使用 `x.y.z-preview.n`。输出在 `.cache/desktop-release/<系统>-<架构>/<版本>`。

- `HORAE_RELEASE_FEED_FILE` 指向本机 JSON 文件。字段包括 `format`（固定为 `1`）、`origin`（HTTPS 发布根路径）、`publicKey`（Ed25519 SPKI DER 的 Base64）、`channel`。Windows 还需要 `windowsPublisher`，填写 Authenticode 证书的发布者名称。
- Windows 构建启用 Authenticode，需要构建主机可访问签名身份。macOS 需要 Developer ID Application 以及 Apple 公证身份。Linux 的发布身份由签名清单绑定软件包原字节。构建命令输出本地文件供签署和分发。[Electron Builder 签名](https://www.electron.build/docs/features/code-signing/) · [Apple 公证](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
- `HORAE_RELEASE_SIGNING_KEY_FILE` 指向发行私钥 PEM。用 `pnpm desktop:sign-release --asset <安装文件> --out <通道目录> --platform win32-x64|linux-x64|darwin-arm64 --version <版本> --channel stable|preview` 签名。macOS 的更新文件是 ZIP。将同一个通道的安装文件和 `<系统>-<架构>.json` 清单放在 HTTPS 发布根下的 `stable/` 或 `preview/`。

首次启用更新需安装预先配置签名源的构建。此后可在「关于」页检查更新、切换通道、下载或取消下载。点「备份并重启安装」后，主控收尾并确认停止，数据库和制品备份写入桌面用户数据目录的 `updates/<attempt.id>`。`updates/update.json` 记录目标版本和中断状态。目标版本成功打开运行库及桌面页面后确认升级。Linux AppImage 在原目录原子替换，并保留此前可执行文件。

需要回退升级数据时，关闭应用和同一 profile 的后台，再运行 `pnpm horae recover-upgrade <upgrade-backup> --data-dir <stopped-profile>`。该命令核对备份所属目录、数据库和制品哈希，恢复同一路径中的数据库与原件。原来的数据库另存，系统凭据仍位于同一 vault。

## CLI

```powershell
pnpm build
pnpm horae info
pnpm horae create --mode coding --budget 20
pnpm horae run <task-id>
pnpm horae show <task-id>
pnpm horae events <task-id>
pnpm horae revise <task-id>
pnpm horae run <task-id>
pnpm horae cancel <task-id>
pnpm horae backup .horae/backup-001
```

每个命令接受 `--data-dir <目录>`，默认 `.horae/default`。`revise` 是显式用户输入变更，提升契约/输入版本，旧检查历史保留但不再支持当前验收。`submit <command.json>` 为受信开发者提供版本化命令入口；不是开放给模型的管理工具。预算是 fixture 整数计量单位，不是美元或真实供应商账单。

daemon 支持受信父进程的 `--stdio` 和桌面使用的认证 `--pipe` 通道。上面的内核命令直接连接自己的 state worker，需要当前数据目录的写租约。正常退出释放租约。异常退出后默认等待最多 10 秒恢复租约。

### 无界面会话与 TypeScript SDK

`serve` 连接选定数据目录的认证后台，监听 `127.0.0.1`。从不同进程使用同一个 `HORAE_SERVER_TOKEN`。桌面现有模型配置可通过 `serve --data-dir <桌面运行目录>` 复用。创建独立 profile 时，可在设置好单次调用使用的 `HORAE_MODEL_API_KEY` 后从 CLI 建立模型连接。

```powershell
pnpm horae profile create coding
pnpm horae profile model coding --provider openai --model <model-id>
$env:HORAE_SERVER_TOKEN = node -p "require('node:crypto').randomBytes(32).toString('base64url')"
pnpm horae serve --profile coding
```

在使用同一令牌的终端中运行任务。JSONL 中的 `stream.ready` 提供会话和运行 ID。重连时可传入已读到的最后一个事件序号或 `stream.cursor`。关闭监听客户端保留运行，`session stop` 可明确中断运行。

```powershell
pnpm horae exec --request-id check-001 --json "Explain the current task"
pnpm horae exec --session check-001 --after <cursor> --json
pnpm horae session status check-001
pnpm horae session stop check-001
```

`pnpm horae -p "检查测试结果" --output-format json` 输出一个包含 `sessionId`、`runId`、`run` 和 `lastMessage` 的结果对象。用 `--resume <sessionId>` 加新提示可在同一会话继续，省略提示可重新读取已有运行。`--output-format stream-json` 和 `exec --json` 按行输出事件。`-p` 和 `--print` 也支持管道输入，续接会话时可用 `-` 显式读取标准输入。 `horae -c -p "继续检查"` 续接当前目录最近一次通过 `--print` 打开的会话。会话按服务地址和凭据分别记录，`HORAE_CLI_STATE_DIR` 可指定本地记录目录，记录文件只保存会话 ID。

流式输出默认包含进行中的公开回答预览。可用 `horae -p --output-format stream-json --include-partial-messages "解释测试结果"` 显式启用，或用 `--no-partial-messages` 只接收已记录的事件、运行状态和流控制帧。SDK 可传入 `client.events(ref, { includePreview: false })`。HTTP 事件接口支持 `includePreview=0` 和 `includePreview=1`。关闭预览后，服务端跳过预览读取，事件序号仍可用于重连。文本和最终 JSON 输出自动使用这一模式。

用 `--input-format stream-json` 可以在同一进程内逐行发送多条消息。每行是一个 UTF-8 JSON 对象，`message.content` 接受字符串或文本块数组。输入管道保持打开时，第一条消息即可开始执行；运行过程中发来的下一条消息进入当前会话的收件箱。可用下面的 PowerShell 命令查看服务完成登记后发出的确认，以及各轮的结果。

```powershell
@(
  '{"type":"user","uuid":"check-1","message":{"role":"user","content":"列出失败的测试"}}'
  '{"type":"user","uuid":"check-2","message":{"role":"user","content":"逐项解释失败原因"}}'
) | pnpm horae -p --input-format stream-json --output-format stream-json --replay-user-messages
```

`type: "user"` 且 `isReplay: true` 表示消息已登记。用 `result.requestId` 对应输入的 `uuid`，用 `result.run.outcome` 判断这一轮是否交付。使用相同的消息 ID 和内容重试会复用原回执。每条输入单独受 `--max-turns` 限制。文本输出按轮打印，`--output-format json` 在输入结束后打印最后一轮的结果。

SDK 可用 `await client.waitForSubmission(sessionId, requestId, signal)` 等待排队消息。返回 `APPLIED` 时用回执的 `runId` 读取该轮结果。仍在排队的回执通过 `waitingFor` 标明需要审批（`APPROVAL`）、恢复（`RESUME`）或核对未结算的操作（`RECONCILIATION`）。中止 `signal` 会结束本地等待，服务端保留已登记的消息。

用 `pnpm horae session list --query "修复导入" --limit 20` 按标题查找会话。`--project <ID>` 筛选项目，`--archived only` 查看归档。返回的 `nextCursor` 可传给同一查询的 `--cursor`。目录发生变化后，重新读取第一页。SDK 的对应方法是 `client.listSessions(options)`。

用 `pnpm horae session rename <会话ID> "修复导入后的复核"` 修改已有会话标题。SDK 的 `client.renameSession(id, { requestId, title, expectedRevision })` 接受可选的并发检查版本，取自 `client.session(id)` 返回的 `organizationRevision`。复用相同的请求 ID 和参数可以取回第一次修改的回执，即使标题后来又被其他客户端更新。

用 `pnpm horae session messages <会话ID> --limit 20` 读取公开对话。序号 0 是初始目标，`--after 0` 从其后的消息开始。SDK 可调用 `client.getSessionMessages(id, { cursor })` 读取下一页，直到 `nextCursor` 为 `null`。较长的原文按 UTF-8 字节分段，同一消息的各段共用 ID 和序号，`byteOffset` 给出本段起点，`byteLength` 给出原文总字节数。按返回顺序拼接 `text` 即可还原完整原文。

`horae -p "返回失败用例数" --max-turns 3 --json-schema '{"type":"integer","minimum":0}' --output-format json` 会在结果的 `structured_output` 字段返回经过校验的 JSON 值。也可用 `--output-schema <文件>` 读取模式。`--max-turns` 和 `--max-steps` 使用同一运行步数上限，取值为 1 到 200。

`horae -p --resume <会话ID> --fork-session "独立核对这个结论"` 将截至创建时的公开对话复制到新会话，在新会话运行提示。分支继承只读资料和原会话的预算上限，单独记账。`--continue` 也可以选择来源。省略提示时仅创建分支并输出新会话 ID，使用 `--output-format json` 可同时取得来源会话 ID。自动化调用可传入固定的 `--request-id`，重试会复用已创建的分支和已提交的同一提示。

脚本可以用 `--session-id <UUID>` 指定新会话的 ID。配合 `--resume` 或 `--continue` 和 `--fork-session` 使用时，UUID 指定子会话。一个脚本可分别用会话 ID 定位对话、用请求 ID 重试某次创建或提交。

`horae -p --name "接口复核" "检查接口兼容性"` 会用指定标题创建会话。随后可用 `horae -p --resume "接口复核" "检查上一版客户端"` 继续。标题按当前服务配置中的完整文本匹配，桌面端改名后使用新标题。同名会话可用 ID 区分。创建分支时传入 `--name` 会给子会话命名。SDK 可通过 `sessionByName(title)` 查询同一标题。

使用 `--output-schema <文件>` 可在发布最终结果前校验 draft-07 或 2020-12 JSON Schema，使用 `--output-last-message <文件>` 可原子写入完整结果。模型交付不符合 schema 时，命令返回错误。等待审批时可用 `session approvals <会话 ID>` 查询，并按公开的策略版本提交审批决定。

用 `pnpm --filter @horae/sdk build` 构建 `@horae/sdk`，或在项目中安装其打包产物。SDK 的 `events()` 允许用 `after` 续读同一个运行，`result()` 返回完整终态与最后一条消息。

```typescript
import { HoraeClient } from '@horae/sdk';

const client = new HoraeClient({
  server: 'http://127.0.0.1:8765',
  token: process.env.HORAE_SERVER_TOKEN!,
});
const run = await client.start({ requestId: 'check-002', prompt: 'Summarize this task' });
for await (const event of client.events(run)) console.log(event);
console.log(await client.result(run));
```

重接正在输出的运行时，`events(run, { after })` 从持久事件游标续读。持有预览前缀的客户端可一并传入 `preview: { operationId, nextSequence }` 续收同一次输出。`result(run).timing` 提供接纳、运行授权、轮次准入、Provider 开始与首事件、首个有效输出、首正文的主机时间。`events` 的 `onReceive` 记录客户端解码收到事件的时间。`pnpm bench:harness` 用固定离线模型输出测量冷／热请求及十万增量重连。

用 `profile list` 列举本地 profile，用 `profile backup <名称> <目录>` 备份运行数据与原件，用 `profile restore <新名称> <备份目录>` 恢复后重新配置模型凭据。Linux 凭据使用 Secret Service 的 `secret-tool`。在没有桌面密钥服务的 Linux 上，启动主控前可指定 `HORAE_VAULT_UNLOCK_FILE`，指向当前用户所有的私有解锁文件。macOS 凭据接入系统 Keychain。

`session export <会话 ID> <archive.json>` 导出带校验和的纯文本历史。需要迁移附件原件、原始导入记录、运行来源和已收集的执行制品时，可以导出完整会话包。

```powershell
pnpm horae session export <会话ID> session.horae --portable
pnpm horae session import session.horae --request-id restored-session
pnpm horae session bundle-manifest restored-session
pnpm horae session bundle-artifact restored-session <SHA-256> --output original.bin
```

导入自动识别 JSON 和完整会话包，验证清单及每个原件的 SHA-256，校验通过后才创建会话。附件与执行原件保留为可按哈希读取的历史资料。续聊从新的用户输入开始，使用目标 profile 的模型与权限。SDK 提供 `exportBundle()`、`importBundle()`、`bundleManifest()` 和 `bundleArtifact()`。

导出按原会话顺序保留最多 2,000 条公开消息。超过容量会返回错误。导入后，新会话从 1 连续编号，附件随对应消息迁移。完整会话包的 `executionSources` 保留来源会话的消息编号，可用于核对有间隔的旧记录。

`pnpm horae session watch-workspace <会话ID> --path src` 可订阅已授权工作区的相对路径变化。省略 `--path` 时订阅整个工作区。关联目录的工作副本按文件状态采样，虚拟工作副本按已提交的修订比较。SDK 可用 `watchWorkspace()` 读取同一 NDJSON 事件流。连接和重连时的 `workspace.ready` 建立新基线，`workspace.reset` 提示重新读取工作区状态，授权撤销后订阅结束。

HTTP 客户端可请求 `GET /v1/sessions/{id}/workspace-changes?path=src`。完整会话包通过 `GET /v1/sessions/{id}/bundle` 下载，用 `POST /v1/sessions/import-bundle?requestId={id}` 上传。内容类型为 `application/vnd.horae.session-bundle`。文件由 `HORAE-SESSION-BUNDLE/1\n`、四字节大端清单长度、32 字节清单 SHA-256、UTF-8 JSON 清单和按清单顺序排列的原件字节组成。

### 模型、MCP 和插件

```powershell
pnpm horae models list
pnpm horae mcp setup
pnpm horae mcp reconnect <服务 ID>
pnpm horae mcp grant <会话 ID> <服务 ID> <工具名>
pnpm horae mcp app <会话 ID> <已完成的工具请求 ID>
pnpm horae plugins list
pnpm horae skills catalog <会话 ID>
pnpm horae review list
```

`models` 支持 Bedrock、Vertex、Copilot 和 Ollama 的独立配置。Bedrock 支持 AWS profile 和 API 密钥，Vertex 支持 ADC 和访问令牌，Copilot 使用已登录的 CLI 或 GitHub 令牌并作为文本模型接入，Ollama 支持本机模型目录和 Responses 兼容接口。

`mcp setup` 支持 stdio 及 Streamable HTTP。HTTP 可配置 Bearer 或浏览器 OAuth。`grant` 按当前版本和工具目录给一个会话授权，凭据和目录保持在该 profile。`mcp app` 返回本机浏览器地址，从已完成的工具调用打开应用，应用发起的工具调用需要用户确认。

`plugins install <package.json>` 安装带摘要的插件，启用时可授予关联权限。代码在原生沙箱中执行。`skills activate <会话 ID> <名称>` 显式激活可见技能，`skills propose` 可提交本机技能候选，`review show|source|approve|reject skill|experience <候选 ID>` 提供来源、差异及审阅操作。TypeScript SDK 提供对应的版本化接口。

### 视频提示

```powershell
pnpm horae video prompt clip.mp4 --prompt '说明演示中的三个步骤' --strategy auto
```

视频原件上限为 8 MiB。支持直接接收视频的模型使用原件，其他支持图像的模型可接收有时间戳的抽帧。可在主控启动前用 `HORAE_FFMPEG_PATH` 和 `HORAE_FFPROBE_PATH` 指定提取帧使用的本机程序，路径须可供原生沙箱启动。

### 目标、团队和工作流

```powershell
pnpm horae goal set check-001 '完成两轮校验并汇总证据' --token-budget 120000
pnpm horae goal get check-001
pnpm horae idle request check-001 --prompt '资源空闲后继续校验'
pnpm horae team get check-001
pnpm horae board list check-001
pnpm horae workflow define workflow.json
pnpm horae workflow start input.json --background
pnpm horae workflow wait <运行 ID>
```

持久目标在会话空闲时启动下一次有限步运行。每次模型请求先预留额度，终态结算后使用提供方的可用计数。模型可在正式交付中关联目标完成证据，用户也可暂停、恢复、阻塞或完成目标。闲时票据可自动消费，`--manual` 保留人工消费入口。主控的 `HORAE_IDLE_CAPACITY` 默认值为 1。

团队成员操作绑定当前计划和成员世代。`team inbox <会话 ID> <计划 ID> <成员 ID>` 可分页读取成员消息。`team apply` 和 `board apply` 接收相应命令 JSON。看板工单可分配给会话或团队成员，领取后续租，提交和复核绑定交付原件。复核通过后依赖该工单的后续工作可被领取。

工作流定义包含具名参数、脚本或代理节点、依赖和最终输出节点。脚本是使用 `export default` 的 JavaScript 模块，接收 `{ params, steps }` 并返回 JSON，实际执行在原生沙箱。代理节点可在提示里使用 `{{params.name}}` 和 `{{steps.node}}`。输入文件包含 `runId`、`definitionId`、`expectedRevision` 和参数对象。省略 `--background` 时 CLI 等待结果。可用 `workflow apply` 传入 `schedule` 命令安排定时工作流。

### 历史导入和跨设备接管

```powershell
pnpm horae history import rollout.jsonl.zst --format codex --request-id codex-rollout-01
pnpm horae history import conversation.jsonl.gz --format claude-code
pnpm horae history report <会话ID>
pnpm horae history asset <会话ID> <附件ID> --output image.png
```

历史导入接受 JSONL、Gzip 和 Zstandard。导入报告记录源摘要、导入条数、被省略的记录及原始附件。Codex 导入使用最新压缩上下文，Claude Code 导入按消息父链选择分支。可用 `horae exec --session <会话ID>` 继续对话，外部历史中的工具记录只作归档。

```powershell
pnpm horae serve --profile coding --companion-port 8443 --companion-host 192.168.1.10 `
  --companion-origin https://horae.example.net:8443 --companion-cert server.crt --companion-key server.key
pnpm horae companion pair <会话ID> --access control --origin https://horae.example.net:8443
pnpm horae companion list <会话ID>
pnpm horae companion take-local <会话ID>
pnpm horae companion revoke <会话ID> <设备ID>
```

跨设备监听器由 `--companion-port` 启用。绑定回环以外的地址需要 HTTPS 和设备能够访问的 origin。配对链接使用一次性代码，默认权限为 `observe`，指定 `control` 后可接管、补充任务、暂停、中断和恢复。关闭浏览器后，从同一设备重新打开 `/attach` 可继续观察同一会话。

### Webhook 和消息投递

`gateway apply <命令JSON>` 配置路由，`gateway receipts <路由ID>` 查询事件和投递回执。入站 URL 为上述监听器的 `/hooks/<路由ID>`。`configure` 命令包含 `config`、`expectedRevision` 和 `credentials`。路由 `source` 指定平台、允许的用户和会话范围，`trigger` 选择 `session` 或已固定版本的 `workflow`，`reply` 启用平台回复。凭据从私有配置文件读取，配置响应返回路由版本。

| 平台         | 入站认证与映射                                                                                                                                                                            | 回复                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Telegram     | Bot API Webhook secret、`update_id`、聊天和用户 ID                                                                                                                                        | 聊天或主题中的 `sendMessage`                            |
| Slack        | 请求签名、时间戳、事件 ID、工作区、频道和用户                                                                                                                                             | 同消息线程的 `chat.postMessage`                         |
| Discord      | Ed25519 签名、应用、服务器、频道和用户                                                                                                                                                    | `/horae` 的 `prompt` 字符串参数、延迟交互及原始回复更新 |
| 通用 Webhook | `X-Horae-Timestamp`、`X-Horae-Delivery` 和 `X-Horae-Signature`。对 `v1:<Unix秒>:<投递ID>:` 后接原始请求体计算 HMAC-SHA256，头值格式为 `v1=<hex>`。请求体包含 `source`、`userId` 和 `text` | 用回执读取任务结果                                      |

定时结果可在同一路由的 `schedules` 中绑定 `scheduleId` 和 `{ platform, conversationId }` 目的地。纯脚本作业完成后，结果进入独立投递队列。限流会按重试间隔再送，连接中断后标为 `UNKNOWN` 的回执可由操作员核对平台状态后用 `retry` 重新投递。`retry` 需要回执版本，结果未知时还需要 `acknowledgeUnknown`。

[Telegram Bot API](https://core.telegram.org/bots/api) · [Slack 请求签名](https://docs.slack.dev/authentication/verifying-requests-from-slack/) · [Discord 交互协议](https://discord.com/developers/docs/interactions/receiving-and-responding)

### 具名执行位置和远端工作区

```json
{
  "action": "configure",
  "expectedRevision": null,
  "config": {
    "id": "linux-work",
    "label": "Linux work",
    "backend": {
      "kind": "wsl",
      "distribution": "Ubuntu",
      "user": "developer",
      "root": "/home/developer/project",
      "spool": "/home/developer/horae-runtime"
    }
  }
}
```

```powershell
pnpm horae location apply linux.json
pnpm horae location probe linux-work --revision 1
pnpm horae location snapshot linux-work --revision 1
pnpm horae location files linux-work --revision 1
pnpm horae location pull linux-work src/main.py main.py --revision 1
pnpm horae location push linux-work src/main.py main.py --revision 1 --expected-hash <原文件SHA256>
pnpm horae location attach linux-work <会话ID> --revision 1
pnpm horae location jobs <会话ID>
```

`snapshot` 返回项目 ID、项目版本和远端文件树摘要。使用该项目启动会话并启用工作副本后，`attach` 将 `workspace.run` 绑定到探测过的位置版本。模型继续使用既有工作区、审批、执行和日志工具。远端执行读取固定快照，可导出经哈希校验的制品。写回远端使用 `push` 的原件摘要，`--expected-hash new` 用于新文件。单文件直接传输上限为 256 KiB。

SSH 配置使用 `kind: "ssh"`、`host`、`port`、`user`、`root`、`spool`、`identityFile` 和 `knownHostsFile`。SSH 和 WSL 需要目标端的非 root 用户、Python 3 及可用的 bubblewrap，工作区与程序目录须为独立路径。Modal 使用 App 和固定镜像摘要，Daytona 使用 Snapshot，Vercel Sandbox 使用项目和团队 ID。云凭据分别通过 `credential` 的 `tokenId` 与 `tokenSecret`、`apiKey` 或 `token` 字段设置。云作业使用独立沙箱并禁用工作负载出网。

[Modal JavaScript SDK](https://modal.com/docs/sdk/js/latest) · [Daytona TypeScript SDK](https://www.daytona.io/docs/en/typescript-sdk/) · [Vercel Sandbox SDK](https://vercel.com/docs/vercel-sandbox/sdk-reference)

### Git worktree 与差异审查

```powershell
pnpm horae worktree add . ../horae-feature --profile coding --ref HEAD
pnpm horae worktree list . --profile coding
pnpm horae worktree bind . ../horae-feature --profile coding --session check-001 --edit
pnpm horae review ../horae-feature --uncommitted
pnpm horae review . --base main
pnpm horae review . --commit HEAD
```

`worktree bind` 捕获已选工作目录的项目快照。`--edit` 通过既有授权为会话开启工作副本。`worktree remove` 会检查该 profile 的归属，以及已跟踪的改动、未跟踪文件和被忽略文件。差异审查返回优先级、路径及左右侧行号，所报位置须落在对应的改动里。

较大的差异按 hunk 分批审查。单个 hunk 过大时按完整行分页，保留 Git 原始行号。超过单批上限的单行会返回明确错误。

### 按用户轮次回退

`session checkpoints` 列出目标序号和已记录的工作副本修订。序号 0 对应初始目标，其他序号对应用户消息。`--before` 选择该条消息进入前的状态。

```powershell
pnpm horae session checkpoints check-001
pnpm horae session rewind check-001 --before 3 --scope files
pnpm horae session rewind check-001 --before 3 --scope conversation
pnpm horae session rewind check-001 --before 3 --scope both
```

`files` 为原会话的工作副本提交一份恢复修订。同一文件有外部修改时，系统会报告冲突并中止。`conversation` 返回可继续的新会话 ID，带上选中消息之前的公开消息和仍授权的附件。`both` 在同一事务内恢复文件并创建续聊会话。续聊会话默认获得只读项目快照，可按需重新绑定工作副本。实际文件恢复依赖已记录的工作副本检查点，旧会话仍可按公开消息回退对话。

### 独立审批审查

```powershell
pnpm horae session approvals check-001
pnpm horae session review-approval check-001 <审批 ID> --model <模型条目 ID> --policy-revision 1
pnpm horae session approval-review check-001 <审批 ID>
pnpm horae session configure-approval-reviewer check-001 --model <模型条目 ID> --max-reviews 5
```

独立审查使用所选模型的一次调用，绑定具体审批请求和授权版本。模型接收动作范围、文件操作和规则命中等元数据。启动自动审查后，每版配置最多使用指定次数，连续三次未得到低风险判断会停止自动审查。结论可以通过 CLI 或 SDK 查询。

自动放行需要使用 `--auto-approve-create` 逐个指定新文件的项目相对路径。仅根作用域的创建动作符合条件，审查结果须为低风险，并再次核对当前权限和工具规则。其余动作由用户决定。模型无法给出有效结论时，仍可在原审批上选择批准或拒绝。用 `--disable-reviewer` 停止后续自动审查。

### 工作区语言服务

```powershell
pnpm horae session language check-001 src/main.ts
pnpm horae session language check-001 src/main.ts --operation definition --line 12 --character 8
pnpm horae session language check-001 src/main.py --operation references --line 9 --character 6
pnpm horae session language check-001 main.go --operation hover --line 7 --character 14
```

语言服务基于会话授权的工作副本或项目快照。结果带修订和文件哈希，位置使用从零开始的 UTF-16 行列。通过 `--revision-hash` 可指定期望修订。分析期间来源变更会返回冲突。TypeScript 和 Pyright 随 Horae 提供。Go 使用本机安装的 `go` 和 `gopls`，可以在主控启动前通过 `HORAE_GO_EXECUTABLE` 和 `HORAE_GOPLS_EXECUTABLE` 指定路径。Go 分析的依赖范围为标准库和快照中的包，包括已捕获的 vendor 内容。

### 原生沙箱试运行

```powershell
pnpm horae sandbox run check-001 --argv '["node","--preserve-symlinks","--preserve-symlinks-main","--test","--test-isolation=none"]'
pnpm horae sandbox run check-001 --argv '["node","--preserve-symlinks","--preserve-symlinks-main","scripts/report.mjs"]' --write --export report.json
```

该入口在会话授权快照的临时目录运行用户指定的命令。默认只读，`--write` 允许修改临时工作区，`--export` 返回所列文件的内容和 SHA-256。Windows 使用 AppContainer 和 Job Object。Linux 后端需要支持用户命名空间的 `/usr/bin/bwrap`。macOS 后端需要 `/usr/bin/sandbox-exec`，策略禁止派生子进程。系统约束无法建立时，接口返回启动失败。CLI 和 SDK 共用这条执行路径。

Windows 下按示例保留 Node 的符号链接解析参数，避免模块解析器查询盘符根目录。`--test-isolation=none` 让测试文件在当前受限进程中运行。

### 按路径和参数配置工具规则

在桌面的工具规则中，可在设备、项目或任务范围逐行配置。路径使用项目相对路径，`/**` 包含下级路径。`argv` 匹配完整参数数组，`argv-prefix` 匹配数组开头，字面参数用 JSON 表示。

```text
deny project.search path credentials/**
ask workspace.edit path deploy/**
allow workspace.edit path deploy/README.md
observe workspace.run argv-prefix ["node","--test"]
```

`deny` 优先。`ask` 可为工作副本编辑、执行和对象变换增加审批。同一范围内，后写的 `allow` 可为整次匹配的调用解除规则附加的审批。工具仍须满足执行环境和现有授权。

`workspace.run` 的 `argv` 规则也检查 Bash 内联脚本中的管道、子命令和嵌套 Shell。`path` 可匹配工作副本内的文件重定向和显式导出路径。解析受时间、文本和节点数限制。若动态展开使路径或命令无法确定，可能命中 `deny` 的调用会被拒绝，可能命中 `ask` 的调用会等待审批。工具活动会记录解析状态及识别到的命令、重定向数量。

### 可重连终端

在本机为已有会话明确授权一个执行目录。`open` 返回终端 ID，随后可从连接同一个 `serve` 的客户端接入。

```powershell
pnpm horae terminal grant check-001 ../horae-feature --profile coding
pnpm horae terminal open check-001 --request-id term-001
pnpm horae terminal attach check-001 <terminal-id>
pnpm horae terminal read check-001 <terminal-id> --after <byte-offset>
pnpm horae terminal revoke check-001 --profile coding
```

按 `Ctrl+]` 脱离，按 `Ctrl+C` 向当前进程发送中断。重新接入会接管输入，也可用 `--read-only` 仅查看。运行中的主控保留最近 256 KiB 的输出，按字节偏移续读。`close` 结束该终端，`revoke` 撤销该会话的目录执行授权并结束相关终端。此授权用于本机用户操作，终端命令以当前用户权限运行。Windows ConPTY 已实测。

### IDE 接入（ACP v1）

在支持 ACP 的本地编辑器中，将 Agent executable 指向 Node，传入 Horae 的 CLI 路径和 `acp`。Windows 安装版可使用下面的 Zed 自定义 Agent 配置，把 `C:/Apps/Horae` 改为实际安装目录。 [Zed 自定义 Agent](https://zed.dev/docs/ai/external-agents#custom-agents)

```json
{
  "agent_servers": {
    "horae": {
      "type": "custom",
      "command": "C:/Apps/Horae/resources/node/node.exe",
      "args": ["C:/Apps/Horae/resources/dist/apps/cli/src/main.js", "acp"]
    }
  }
}
```

ACP 默认使用当前用户的 `%APPDATA%/Horae/runtime`，可传 `--data-dir` 指向已有 Horae 数据目录。先在 Horae 中配置要使用的模型。需要已授权的项目快照或工作副本时，在参数末尾加入 `--project <项目 ID>` 并从该项目主根目录下打开会话。`mcpServers` 可引用当前 profile 中已刷新的同名、同配置 stdio 或 HTTP 服务。客户端宣告文件及终端能力后，可在该会话目录内读取 IDE 文本、申请写入或申请创建终端。写入及创建终端经过客户端审批。

ACP 支持内嵌资源文本。客户端可根据 `_meta["horae.video"]` 发送一个内嵌视频资源。协商 `_meta["horae.assistantPreview"] = true` 后，客户端可订阅 `_horae/assistant_preview` 并按 `reset` 清理临时片段。标准 `session/update` 写入已结算的公开消息。 [ACP v1 会话协议](https://agentclientprotocol.com/protocol/v1/session-setup)

### 手动调用本地 MCP

使用单独的 JSON 配置选择受信的本机 stdio 服务和工具名单。在 `command` 和 `cwd` 中使用绝对路径，`args` 逐项传入。需要指定协议时设置 `protocolVersion`。

```json
{
  "version": 1,
  "id": "local-tools",
  "transport": "stdio",
  "command": "C:/Tools/Node/node.exe",
  "args": ["C:/Tools/Mcp/server.mjs"],
  "cwd": "C:/Tools/Mcp",
  "permittedTools": ["lookup"],
  "timeoutMs": 15000
}
```

```powershell
node dist/apps/cli/src/main.js mcp discover .\mcp.json
node dist/apps/cli/src/main.js mcp call .\mcp.json <catalog-hash> lookup .\arguments.json
```

调用前复核本机启动配置、服务身份和工具定义的清单哈希，结果包含截断状态和 `NOT_PROVEN`。这个入口用于用户显式执行。模型的授权检索仍使用固定知识 MCP 服务。

## 已实现的边界

- 任务契约、输入、授权、任务 owner 和进程 owner 分别版本化；旧 owner 与旧 revision 拒绝提交。
- 同 command ID 同 payload 幂等返回；不同 payload 冲突。准入、预留、outbox 和事件在同一 SQLite 事务提交。
- 派发前重验授权；注册 `fixture.produce` 与受限 `model.generate`，后者额外绑定冻结请求、连接和调用配置。没有任意宿主 shell，也不把进程分离称为沙箱。
- 已结费用、预留、未知账单分开；效果结论独立保存。费用或 token 声明上限违约仍记录计算值，并由内核阻止后续派发、检查批准和验收。
- `PASS / FAIL / INCONCLUSIVE / HARNESS_ERROR` 与 `ACCEPTED` 分开。模型没有直接写 PASS 的命令。最终裁决检查当前版本、最新回执、完整产物和未决操作。
- 产物按 SHA-256 固化，检查和验收时复核完整性。checkpoint 保存前沿；历史事件和原始产物保留。
- 取消先停止新派发；已经释放的操作保留 UNKNOWN 和费用预留，直到按原身份对账。
- SQLite 一致性备份带产物 manifest；只把存在完成 manifest 的备份视为完成。备份不是回滚外部效果。
- Windows 命名管道在监听前设置 DACL，拒绝远端并检查会话；双向 HMAC 挑战绑定实例、数据目录、协议版本与 owner epoch。发现记录只保存 DPAPI 密文。
- 模型密钥经 DPAPI CurrentUser 加密后落盘，没有 UI 读回密钥接口。保存连接只代表配置存在，不表示 API 可用或已经验证。
- 业务修改与稳定请求身份的回执原子提交；同身份同输入可跨重启查回结果。首次发送和消息投递支持持久身份核对与恢复，不因 ACK 丢失新建任务或重发模型操作。
- OpenAI Responses、Anthropic Messages、Google GenAI 适配保留原生事件与工具/推理状态，区分截断、取消、拒绝、终止信号缺失与用量未知。禁止 SDK 自动重试、自动工具调用和隐式续接；当前验证使用注入 HTTP 响应。

四领域任务包的独立检查规则和局限见 [evals/g0](evals/g0/README.md)。编程任务目前验证有限行为表，科研验证冻结数据，推理验证有限证明证书，普通模式验证清单快照；这不代表已经能自主完成真实大型项目。

桌面“API 与模型”保存 API 凭据及其下的模型条目，“模型角色池”将已有模型分配给七个角色。单个 API 可复用到多个模型，每个模型保留自己的采样、思考和输出参数；不填写费率或金额。运行按调用次数约束，测试连接仅在主动点击后发起短请求。密钥保存在系统凭证保护中，已有任务不会静默采用新连接版本。

每次模型请求先准入/预留，再获得一次释放资格。原生流封存后，由内核重新核对终态、模型身份与候选。新配置不依赖服务商的计费档位或价格字段，确认终结的模型操作计一次。有限证明仍经独立 checker 和根任务验收；开放用户任务使用单独的人工审阅回执，不伪装自动正确性证明。断流、模型身份不符等未决状态保留 UNKNOWN 和原操作身份；重开界面或再次推进不自动重发。历史金额记录只保留原任务兼容，不与新调用次数混算。

用户任务的模型交接使用冻结角色池及静止边界。同会话架构切换先阻断本任务新动作、结算在途调用和工具，再提交 generation 及控制器；保留任务、契约、有效候选、审阅状态和剩余授权。模型更换按原交接规则重新核对适用性，不能借换模或切换补回已用预算。刚完成的工具观察仅在输入、授权及来源仍有效时延续。自动角色建议只采用已确认的条件画像，不能覆盖显式锁定或超出冻结池；学习式路由尚未作为默认策略。

首页可以建立任意用户目标及硬约束，并冻结模型、参数和本次推进授权。运行中的补充在安全边界应用；消息可明确选择只保存、提交并推进或中断修改。每轮保留根目标、必要约束和用户更正，按当前义务与上下文策略选择材料，历史原件可分页召回；必需内容超限时停止并报告，不静默丢失约束。上下文管理与推理调用均计入任务实际开销。

模型产生阶段输出、需补充信息、待审阅候选、历史召回或已获授权的工具提议。运行额度、预算与停止资格由内核持久维护；暂停阻止后续派发，重启须显式恢复原授权。候选完整打开后可人工批准；有工作副本修改时，还需独立批准对应 revision。驳回候选会留下反馈并提升输入版本。消息每页 20 条、完整内容按产物查看。

项目通过原生目录选择器导入为不可变 UTF-8 文本快照，再显式绑定任务。模型可按当前授权列文件、按字节分页读取及单行字面搜索；每次调用保存来源、参数、结果与额度回执。默认排除凭证/依赖/构建目录、链接和不支持的内容，最多 5,000 文件、每文件 1 MiB、总 32 MiB；部分导入会明确显示。捕获逐文件进行，不保证全仓同一时点；源目录变化不会自动同步。授权模型推进后，获准内容会发送至选择的模型 API，选择/导入自身不发请求。

重新绑定或撤销会提升版本并停止旧 run，已释放的迟到读取只归档。最后模型步骤留下的本地读取可以单独完成或恢复，不需要再次发模型请求；已发送内容不能撤回。项目文件及 `AGENTS.md` 是来源材料，不能自行提升权限。当前不写源文件，不提供宿主 Shell 或网络检索。资料读取只接入随产品发布的固定本地 MCP 服务，不接受任意启动命令或第三方 MCP 服务器。

任务中“启用工作副本”明确授予副本编辑。`workspace.list/read/search/edit` 读取或修改内容寻址副本；edit 支持创建、整文件写入、唯一文本替换和删除，必须带当前 revision 与文件 hash。批次原子提交，过期或冲突结果不覆盖当前内容。工具与任务有独立写入额度，撤销、重新启用或更换项目不会清空已用额度。

修改抽屉显示基线与当前文件，两侧按 16 KiB 分段读取，完成全部变更审阅后可批准该 revision 或退回改进。批准只针对工作副本，不写回原目录，也不表示测试通过；后续修改或用户新要求使旧批准失效。修改批准与最终任务批准都会重新验证当前交付文件完整性。

长任务历史按页召回：提示词只携带有限的旧消息和工具索引，完整来源保存在权威记录。模型可请求历史页后召回指定原件；当前未消费结果仍必须完整注入。1,000 条消息与工具历史的结构测试已通过，未披露的旧权限结果不会因召回重新暴露。

工作副本可单独授权 `workspace.run`，必须先通过固定本机 Docker 环境探针。命令绑定不可变 revision，并由持久 job 分别释放准备、启动、观察、停止、输出收集和清理。撤权后旧 job 仍可收束，重启不重复启动。退出码、日志与独立验证分开；日志有界且完整性标为 `NOT_PROVEN`。2026-11-03 已接入 Node/Python 新产物 profile：保留原执行 ID、在临时文件系统销毁前导出原件并复验，旧日志 profile 继续兼容。环境准备与运行配置见 [执行环境说明](packages/execution/README.md)。

## 模块

| 位置                           | 责任                                              |
| ------------------------------ | ------------------------------------------------- |
| `apps/cli`、`apps/daemon`      | 命令行、认证后台和 stdio 生命周期                 |
| `apps/desktop`                 | Electron main/preload 与 React 控制面             |
| `packages/contracts`           | 严格协议、状态与身份序列化                        |
| `packages/kernel`              | 事务内准入、结算、验证裁决、state worker          |
| `packages/storage`             | SQLite、租约、事件、产物和备份                    |
| `packages/verification`        | 冻结检查器、四域任务包与 mock 提议                |
| `packages/control`             | 桌面业务 API、后台连接、认证与凭证引用            |
| `packages/host`、`native/host` | DPAPI 和 Windows 命名管道的有限 OS 适配           |
| `packages/providers`           | 三个官方 SDK 的独立流式适配                       |
| `packages/projects`            | 显式项目导入、不可变 manifest 与只读工具          |
| `packages/workspaces`          | 不可变工作副本、原子文本修改、差异与原件分页      |
| `packages/execution`           | 固定本机 Docker profile、输入归档、状态观察与输出 |
| `tests`                        | 真实数据库、错误产物、权限/预算、进程故障测试     |

## 当前限制与下一阶段

可信边界是本地运行的自有代码、受信 CLI 和认证桌面控制面。它不能抵御同一 Windows 用户恶意修改数据库、检查器或 fixture 服务文件；DPAPI 也不隔离同用户恶意进程。原生命名管道不是代码执行沙箱。fixture 查询服务仅用于可复现进程崩溃，不对任意远端工具宣称 exactly-once，也未证明断电期间文件系统持久性。

数据库备份不包含模拟外部服务的 `fixture-effects` 账本。恢复未决操作时必须仍能访问原服务身份；缺失或换了服务会保持阻塞，不能把空目录解释为“旧操作未执行”。备份恢复不能单独恢复或撤销外部世界。

状态以 SQLite 中的版本化聚合记录保存；原子提交已经实现，消息和用户任务投影已分页/有界。历史 200 轮单任务样本的事件响应约 307 KiB；大规模任务列表、事件分页和查询索引仍需扩展。管道超大响应会返回签名错误而不会杀后台；大原件通过有界读取与分页打开。长任务真实质量仍需独立测量。

科研证据原件、附件授权、PDF 物理页与文本分页阅读、安全 Markdown/数学排版、工作副本前后比较和受控 Ultra 协议已经接入。扫描 PDF 使用系统已安装的 Windows OCR 识别语言，保存物理页、文字区域和识别来源。
