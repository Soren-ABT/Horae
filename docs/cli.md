# 命令行、SDK 与集成

[返回首页](../README.md) · [构建与打包](building.md)

在仓库根目录运行示例。先构建项目，替换命令中的占位符，并在临时项目验证效果。涉及云端模型、远程执行、Webhook 和消息发送的命令会联系外部服务，请仅使用有权限的测试账号和目标。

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

## 知识库索引

关闭使用同一配置的桌面端和后台服务。将 `$horaeData` 指向含 `horae.db` 和 `artifacts` 的配置目录。先列出登记过的知识库，再用同一行的集合 ID 和代哈希试算。

```powershell
$horaeData = 'D:\HoraeData\example'
node dist/apps/cli/src/main.js knowledge list --data-dir $horaeData --limit 50
$collectionId = '<collectionId>'
$generationHash = '<generationHash>'
node dist/apps/cli/src/main.js knowledge reindex $collectionId $generationHash --data-dir $horaeData --dry-run
```

试算以只读方式核对已有资料，不调用模型。确认覆盖范围和备份后，可按[旧库升级说明](knowledge-reindex.zh-CN.md)执行 `--apply`。旧任务保留原先绑定的版本。向量模型选择和资料的发送范围见[知识库索引与检索](knowledge-index.zh-CN.md)。

## 无界面会话与 TypeScript SDK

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

## 模型、MCP 和插件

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

## 视频提示

```powershell
pnpm horae video prompt clip.mp4 --prompt '说明演示中的三个步骤' --strategy auto
```

视频原件上限为 8 MiB。支持直接接收视频的模型使用原件，其他支持图像的模型可接收有时间戳的抽帧。可在主控启动前用 `HORAE_FFMPEG_PATH` 和 `HORAE_FFPROBE_PATH` 指定提取帧使用的本机程序，路径须可供原生沙箱启动。

## 目标、团队和工作流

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

## 历史导入和跨设备接管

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

## Webhook 和消息投递

`gateway apply <命令JSON>` 配置路由，`gateway receipts <路由ID>` 查询事件和投递回执。入站 URL 为上述监听器的 `/hooks/<路由ID>`。`configure` 命令包含 `config`、`expectedRevision` 和 `credentials`。路由 `source` 指定平台、允许的用户和会话范围，`trigger` 选择 `session` 或已固定版本的 `workflow`，`reply` 启用平台回复。凭据从私有配置文件读取，配置响应返回路由版本。

| 平台         | 入站认证与映射                                                                                                                                                                            | 回复                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Telegram     | Bot API Webhook secret、`update_id`、聊天和用户 ID                                                                                                                                        | 聊天或主题中的 `sendMessage`                            |
| Slack        | 请求签名、时间戳、事件 ID、工作区、频道和用户                                                                                                                                             | 同消息线程的 `chat.postMessage`                         |
| Discord      | Ed25519 签名、应用、服务器、频道和用户                                                                                                                                                    | `/horae` 的 `prompt` 字符串参数、延迟交互及原始回复更新 |
| 通用 Webhook | `X-Horae-Timestamp`、`X-Horae-Delivery` 和 `X-Horae-Signature`。对 `v1:<Unix秒>:<投递ID>:` 后接原始请求体计算 HMAC-SHA256，头值格式为 `v1=<hex>`。请求体包含 `source`、`userId` 和 `text` | 用回执读取任务结果                                      |

定时结果可在同一路由的 `schedules` 中绑定 `scheduleId` 和 `{ platform, conversationId }` 目的地。纯脚本作业完成后，结果进入独立投递队列。限流会按重试间隔再送，连接中断后标为 `UNKNOWN` 的回执可由操作员核对平台状态后用 `retry` 重新投递。`retry` 需要回执版本，结果未知时还需要 `acknowledgeUnknown`。

[Telegram Bot API](https://core.telegram.org/bots/api) · [Slack 请求签名](https://docs.slack.dev/authentication/verifying-requests-from-slack/) · [Discord 交互协议](https://discord.com/developers/docs/interactions/receiving-and-responding)

## 具名执行位置和远端工作区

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

## Git worktree 与差异审查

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

## 按用户轮次回退

`session checkpoints` 列出目标序号和已记录的工作副本修订。序号 0 对应初始目标，其他序号对应用户消息。`--before` 选择该条消息进入前的状态。

```powershell
pnpm horae session checkpoints check-001
pnpm horae session rewind check-001 --before 3 --scope files
pnpm horae session rewind check-001 --before 3 --scope conversation
pnpm horae session rewind check-001 --before 3 --scope both
```

`files` 为原会话的工作副本提交一份恢复修订。同一文件有外部修改时，系统会报告冲突并中止。`conversation` 返回可继续的新会话 ID，带上选中消息之前的公开消息和仍授权的附件。`both` 在同一事务内恢复文件并创建续聊会话。续聊会话默认获得只读项目快照，可按需重新绑定工作副本。实际文件恢复依赖已记录的工作副本检查点，旧会话仍可按公开消息回退对话。

## 独立审批审查

```powershell
pnpm horae session approvals check-001
pnpm horae session review-approval check-001 <审批 ID> --model <模型条目 ID> --policy-revision 1
pnpm horae session approval-review check-001 <审批 ID>
pnpm horae session configure-approval-reviewer check-001 --model <模型条目 ID> --max-reviews 5
```

独立审查使用所选模型的一次调用，绑定具体审批请求和授权版本。模型接收动作范围、文件操作和规则命中等元数据。启动自动审查后，每版配置最多使用指定次数，连续三次未得到低风险判断会停止自动审查。结论可以通过 CLI 或 SDK 查询。

自动放行需要使用 `--auto-approve-create` 逐个指定新文件的项目相对路径。仅根作用域的创建动作符合条件，审查结果须为低风险，并再次核对当前权限和工具规则。其余动作由用户决定。模型无法给出有效结论时，仍可在原审批上选择批准或拒绝。用 `--disable-reviewer` 停止后续自动审查。

## 工作区语言服务

```powershell
pnpm horae session language check-001 src/main.ts
pnpm horae session language check-001 src/main.ts --operation definition --line 12 --character 8
pnpm horae session language check-001 src/main.py --operation references --line 9 --character 6
pnpm horae session language check-001 main.go --operation hover --line 7 --character 14
```

语言服务基于会话授权的工作副本或项目快照。结果带修订和文件哈希，位置使用从零开始的 UTF-16 行列。通过 `--revision-hash` 可指定期望修订。分析期间来源变更会返回冲突。TypeScript 和 Pyright 随 Horae 提供。Go 使用本机安装的 `go` 和 `gopls`，可以在主控启动前通过 `HORAE_GO_EXECUTABLE` 和 `HORAE_GOPLS_EXECUTABLE` 指定路径。Go 分析的依赖范围为标准库和快照中的包，包括已捕获的 vendor 内容。

## 原生沙箱试运行

```powershell
pnpm horae sandbox run check-001 --argv '["node","--preserve-symlinks","--preserve-symlinks-main","--test","--test-isolation=none"]'
pnpm horae sandbox run check-001 --argv '["node","--preserve-symlinks","--preserve-symlinks-main","scripts/report.mjs"]' --write --export report.json
```

该入口在会话授权快照的临时目录运行用户指定的命令。默认只读，`--write` 允许修改临时工作区，`--export` 返回所列文件的内容和 SHA-256。Windows 使用 AppContainer 和 Job Object。Linux 后端需要支持用户命名空间的 `/usr/bin/bwrap`。macOS 后端需要 `/usr/bin/sandbox-exec`，策略禁止派生子进程。系统约束无法建立时，接口返回启动失败。CLI 和 SDK 共用这条执行路径。

Windows 下按示例保留 Node 的符号链接解析参数，避免模块解析器查询盘符根目录。`--test-isolation=none` 让测试文件在当前受限进程中运行。

## 按路径和参数配置工具规则

在桌面的工具规则中，可在设备、项目或任务范围逐行配置。路径使用项目相对路径，`/**` 包含下级路径。`argv` 匹配完整参数数组，`argv-prefix` 匹配数组开头，字面参数用 JSON 表示。

```text
deny project.search path credentials/**
ask workspace.edit path deploy/**
allow workspace.edit path deploy/README.md
observe workspace.run argv-prefix ["node","--test"]
```

`deny` 优先。`ask` 可为工作副本编辑、执行和对象变换增加审批。同一范围内，后写的 `allow` 可为整次匹配的调用解除规则附加的审批。工具仍须满足执行环境和现有授权。

`workspace.run` 的 `argv` 规则也检查 Bash 内联脚本中的管道、子命令和嵌套 Shell。`path` 可匹配工作副本内的文件重定向和显式导出路径。解析受时间、文本和节点数限制。若动态展开使路径或命令无法确定，可能命中 `deny` 的调用会被拒绝，可能命中 `ask` 的调用会等待审批。工具活动会记录解析状态及识别到的命令、重定向数量。

## 可重连终端

在本机为已有会话明确授权一个执行目录。`open` 返回终端 ID，随后可从连接同一个 `serve` 的客户端接入。

```powershell
pnpm horae terminal grant check-001 ../horae-feature --profile coding
pnpm horae terminal open check-001 --request-id term-001
pnpm horae terminal attach check-001 <terminal-id>
pnpm horae terminal read check-001 <terminal-id> --after <byte-offset>
pnpm horae terminal revoke check-001 --profile coding
```

按 `Ctrl+]` 脱离，按 `Ctrl+C` 向当前进程发送中断。重新接入会接管输入，也可用 `--read-only` 仅查看。运行中的主控保留最近 256 KiB 的输出，按字节偏移续读。`close` 结束该终端，`revoke` 撤销该会话的目录执行授权并结束相关终端。此授权用于本机用户操作，终端命令以当前用户权限运行。Windows ConPTY 已实测。

## IDE 接入（ACP v1）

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

## 手动调用本地 MCP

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
