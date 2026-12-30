# 升级已登记的本地知识库索引

`knowledge reindex` 为指定的旧版公共知识库生成新一代分段倒排索引。旧代保留，已有任务和附件继续引用原来的代。操作只读本机已登记的原文快照，不扫描源目录，不下载模型，不调用嵌入接口。

## 预览和升级

使用仓库要求的 Node.js 24 和 pnpm，在仓库根目录先执行 `pnpm build`。关闭使用目标配置的 Horae 桌面端和本地服务。把下例中的 `$horaeData` 改成已有配置目录，其中应包含 `horae.db` 和 `artifacts`。不要把文档目录填在这里。

```powershell
$horaeData = 'D:\HoraeData\example'
node dist/apps/cli/src/main.js knowledge list --data-dir $horaeData --limit 50
```

列表只含公共登记记录的 ID、版本、时间、数量和覆盖摘要。若 `nextOffset` 是数字，使用 `--offset <该数字>` 查看下一页。每页最多 100 条。相同集合可能有多代。选择希望升级的那一行，复制它的 `collectionId` 和完整的 `generationHash`。

```powershell
$collectionId = '<从列表复制集合 ID>'
$generationHash = '<从同一行复制 64 位小写十六进制哈希>'
node dist/apps/cli/src/main.js knowledge reindex $collectionId $generationHash --data-dir $horaeData --dry-run
```

默认执行预览。预览会核验登记、来源和内容哈希，并用与正式发布相同的编码器试算索引。数据库以只读模式打开，不写知识库记录和工件。没有在客户端指定服务器地址或密钥的参数。无需设置模型密钥或 `HORAE_SERVER_TOKEN`。

确认预览对应的代和覆盖范围后，将末尾换成 `--apply`。

```powershell
node dist/apps/cli/src/main.js knowledge reindex $collectionId $generationHash --data-dir $horaeData --apply
```

| 输出状态            | 含义                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `WOULD_REINDEX`     | 已完成试算。新代的创建时间在发布时确定，因此预览的 `targetGenerationHash` 为空。             |
| `REINDEXED`         | 新代已通过本机内置知识服务的目录探测和登记校验。使用返回的 `targetGenerationHash` 选择新代。 |
| `ALREADY_REINDEXED` | 相同来源、切分版本和索引格式已成功发布。重试会核实登记和回执并返回同一目标。                 |
| `CURRENT`           | 指定代已有当前格式。即使段目录为空，也不会继续生成后继代。                                   |

`source.indexedFormat` 表明该代是否有 `sparseIndex` 目录。旧代也可能标记为 `unicode-block-bm25-v3`，单看 `indexVersion` 无法判断是否完成本次升级。旧代升级后仍然保留原来的目录状态。再次预览原来的 ID 和哈希即可确认是否已有后继代。

`index.distinctSources` 按内容哈希去重，因此可能小于文档数。`indexedSources` 统计倒排索引覆盖的来源数，`scanSources` 统计仍需读取原文扫描的来源数。段总预算按解码后的大小计算，上限为 128 MiB，超过单段限制或总体预算时保留扫描路径。`postingBytes` 是有效索引段实际存储的总字节数，包含已压缩和未压缩的段。磁盘新增占用还受内容去重和新代清单大小影响。`source.partial` 和 `excludedCount` 记录原始导入覆盖情况，升级不会补出缺失原文或未提取的 PDF 页面。

## 版本、授权和失败恢复

- 新代沿用原集合 ID、原文、路径、来源清单、文档 ID 和 PDF 提取证据。其 `previousGenerationHash` 指向显式选定的旧代。PDF 不重新识别，物理页码和字节引用沿用原证据。
- 只有 `knowledge-collection` 公共登记有效。私有附件、孤立工件、跨集合哈希和不存在的代均不可作为来源。命令不更改任务授权、冻结的模型或知识绑定，也不会把新代自动绑定到任务。要使用新索引，请在新任务中明确选择新代。
- `OWNER_BUSY` 表示目标配置仍有活动写入者。正常关闭该配置后重试。`MAINTENANCE_REQUIRES_CURRENT_SCHEMA` 表示配置自身的数据库版本还需通过 Horae 的正常升级流程更新。
- `KNOWLEDGE_NOT_REGISTERED` 时重新核对集合 ID 和完整哈希是否来自同一公共登记。`ARTIFACT_CORRUPT` 或缺失文件时应先检查本机快照和备份。命令不会从任意文件路径替换证据。
- 新代登记和幂等回执在同一事务提交。若中途退出，用相同的来源 ID 和哈希再次执行。未完成的尝试可能留下未登记的内容寻址工件，不会改变旧代或授权。不要手工删除共享工件。
- 该命令只升级稀疏索引。启用向量召回、改变嵌入模型或重建任务向量属于各自的配置和生命周期。

编译后可执行 `pnpm exec vitest run tests/knowledge-reindex-cli.test.ts --maxWorkers=1`。测试使用临时配置和合成文档，覆盖只读试算、真实本地 CLI 与内置 MCP 服务、授权边界、旧代保留、PDF 页证据、异常与幂等重试。
