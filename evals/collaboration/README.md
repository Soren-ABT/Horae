# 在相同调用额度下比较单执行者和 Ultra

这套小型试验先回答两个问题。Ultra 在同一题上是否提高了最终交付的正确率？为此实际多用了多少次调用、多少时间？它复用 Horae 的 `prepareTaskSuite`、`runTaskSuite`、SDK、内核和工作包调度器。每次运行新建独立的临时数据库，结束后清理，不读取桌面模型配置、项目文件或用户记忆。

## 离线运行

在仓库根目录执行以下命令。运行期间请避免重建 `dist`，评测器会检查执行代码的哈希。

```powershell
pnpm build
node scripts/bench-collaboration.mjs --out collaboration-offline.json
pnpm exec vitest run tests/collaboration-benchmark.test.ts
```

省略 `--out` 时只向标准输出写入 JSON。已有同名文件会被拒绝覆盖。可参考 [离线样例](./offline-example.json)。

默认运行用脚本替代网络响应。单执行者通过工具读取题目数据后计算答案。Ultra 指挥者读取数据、派发一个工作包，从自己的收件箱读取工作包实际返回的答案，合并后交付。两个角色使用独立的模拟模型 ID，脚本从模型可见的工具结果计算答案，不读取评分标准。模拟的 token 用量只用于通过 SDK 协议，报告中记为 `null`。

## 对照设计

- [4 道公开题](./cards.json)覆盖独立汇总、顺序依赖、版本去重和关系连接。最终交付的 JSON 需要与预先写好的答案完全一致。没有模型裁判。
- 每题在同一个策略下各运行一次 SINGLE 与 ULTRA，两种架构轮换先后顺序。主对照使用 `CURRENT`。现有评测器还会运行 `CONDITIONAL_RULES`，这是一组单独的策略对照，不能当成新增的独立样本。
- 总计 16 次试验，每次默认允许 12 次模型调用与验证调用，120 秒，每次模型请求最多输出 2048 token。Ultra 的指挥和工作包共用该题的额度。可调整 `--calls-per-task`（10 至 100）和 `--elapsed-ms`（10000 至 600000）。相同上限不保证实际调用次数、输入 token 或费用相同。
- 两组使用同一主模型。关掉额外上下文模型和深入推理，使用文本工具协议。真实模式下 Ultra 自己决定是否分工。看 `delegated` 判断实际派发了几道题，再看每行的 `models` 判断是否真的使用了不同模型。

## 可选的真实模型试验

只有同时提供 `--live`、`--model`、`--max-total-calls` 和专用环境变量 `HORAE_COLLABORATION_BENCH_KEY` 才会调用 OpenAI Responses API。该步骤会发出外部请求并可能产生费用。普通 `OPENAI_API_KEY`、桌面保存的凭据和离线命令不会开启真实模式。请通过本机安全方式注入专用变量，避免将密钥写入命令、文件或报告。

下例中的模型名称需要替换成实际可用的模型 ID。调用上限必须等于 16 乘以每题额度，默认一次完整试验最多 192 次请求。第二行是另一次独立运行，会再消耗一份额度。

```powershell
node scripts/bench-collaboration.mjs --live --model YOUR_MODEL --max-total-calls 192 --out single-model-pilot.json
node scripts/bench-collaboration.mjs --live --model YOUR_MODEL --worker-model YOUR_SECOND_MODEL --max-total-calls 192 --out mixed-model-pilot.json
```

第一行比较同一模型在两种架构中的表现。第二行额外向 Ultra 提供一个可选的小执行者，允许它按任务选择。请分开解释两组结果，第二组同时改变了模型组合和协作方式。

## 怎样读报告

先看 `evidence` 和 `protocolVerified`。离线结果标记为 `SCRIPTED_OFFLINE_ONLY`，真实模式标记为 `LIVE_PILOT`。协议通过只表明预检及冻结构建符合评测要求。

在 `comparisons.CURRENT` 中，`ultraWins`、`ultraLosses`、`ties` 按题配对计数，`ultraMinusSingle` 为通过率之差，乘 100 即百分点。`passRate` 的分母包含所有计划试验。遇到中断、未结算、未执行或框架错误时，报告保留这些行，配对差记为 `null`，命令以非零状态退出。逐题检查 `rows` 的模型、工作包调用数、工具次数、耗时、终止原因和真实 token 统计。用量缺失时保留 `null`。不按条目中的调用数估算金额。

这里只验证实验链路，并提供小样本的描述性比较。全部题目和答案都公开，`CONFIRMATION` 只是现有评测框架的第二阶段名称。每题只运行一次，不能据此推断实际科研、编程和长任务上的总体收益。临时数据库会在结束后删除，报告中的哈希用于标识本次运行，无法单靠哈希还原完整轨迹。
