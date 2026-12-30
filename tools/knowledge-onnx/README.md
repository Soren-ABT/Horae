# Horae 可选的本地向量服务

已使用官方聊天 API 的用户可以直接使用 Horae 的词法检索。要在本机生成文档向量，可单独启动这里的 CPU 服务。它只提供模型列表和文本嵌入，不提供聊天、重排、文件托管或模型下载。主工程无需安装这些依赖，服务也无需 Ollama。

## 准备文件

使用 Node.js 24，在已下载的可信模型目录中准备以下四个普通文件。可选用 [Xenova 中文 BGE-small v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/main) 或 [Xenova 英文 BGE-small v1.5](https://huggingface.co/Xenova/bge-small-en-v1.5/tree/main)。请取实际权重文件，保留仓库中的子目录，记录下载版本。不要使用 Git LFS 指针、远程 URL 或网络共享路径。

```text
bge-small-zh-v1.5/
  config.json
  tokenizer.json
  tokenizer_config.json
  onnx/
    model_quantized.onnx
```

以下命令从 Horae 根目录运行。安装 npm 包是独立的联网步骤。已在可信目录中安装匹配依赖时，可跳过安装并给后续模型命令加 `--runtime-root <含 node_modules 的项目目录>`。该目录中的本地模块会在当前进程执行。运行时只读取固定文件，不解析远程仓库名，也没有按需下载步骤。

```powershell
npm --prefix tools/knowledge-onnx ci --ignore-scripts --no-audit --no-fund --no-update-notifier
$model = 'D:\models\bge-small-zh-v1.5'
node tools/knowledge-onnx/cli.mjs inspect --model-dir $model
```

目录里的 `package-lock.json` 固定分词器、ONNX Runtime 及其依赖，`npm ci` 会重建本工具的 `node_modules`。安装命令禁用包的安装脚本。如果 npm 缓存已含锁文件对应的全部包，可在命令中追加 `--offline`。没有完整缓存时，先在允许联网的环境准备依赖。模型权重需另外准备。

`inspect` 在 CPU 上执行一次实际编码，输出模型标识 `modelId`、维度 `dimensions`、修订 `revision`、池化 `pooling` 和窗口长度 `maxTokens`。任一文件缺失、输出类型不支持、维度错误或探针产生零向量，都会阻止服务启动。当前支持 BERT、WordPiece、单文件 q8 ONNX、int64 输入、float32 三维 `last_hidden_state`，不接受自定义模型代码、分类器和分片权重。中文样本为 512 维，英文样本为 384 维。

## 启动并连接

在 PowerShell 中生成独立的 32 字节随机令牌。下列命令只将令牌保存在当前进程环境中。把它作为本机连接的 API Key 填入 Horae。若用剪贴板传递，可在启动前运行 `Set-Clipboard -Value $env:HORAE_ONNX_TOKEN`，粘贴后清空剪贴板。请留意操作系统的剪贴板历史或同步设置。

```powershell
$env:HORAE_ONNX_TOKEN = node tools/knowledge-onnx/cli.mjs token
node tools/knowledge-onnx/cli.mjs serve --model-dir $model
```

服务只监听 `http://127.0.0.1:8791/v1`。如果该端口已被使用，可在启动时加 `--port 8792` 并同步更新连接地址。每次启动只打印监听地址和模型信息，服务不打印令牌、输入、向量或用户文件路径。令牌命令仅在显式调用时输出新值。服务只认 `horae-local-` 前缀加 43 个 Base64URL 字符的专用令牌，拒绝普通云端密钥。不要把云端密钥发送给本机服务。

|Horae 设置项|建议填法|
|---|---|
|API 服务|选“本机服务”，保留 OpenAI 兼容协议。|
|API 地址|填启动输出的 `url`，包含 `/v1`，主机必须是 IPv4 字面量 `127.0.0.1`。|
|API Key|使用上述本机令牌。新生成令牌后，同步更新 Horae 里的本机连接。|
|模型|填完整的 `modelId`。启用 Embeddings 能力，加入“语义检索”角色池。|
|向量维度、向量模型版本|分别填 `dimensions`、完整 `revision`。|
|区分文档和查询|可以勾选。设置 `--query-prefix` 后需要勾选，查询前缀才会生效。|

连接完成后，可先用模型测试验证实际维度，再用于混合查询。按 Ctrl+C 停止服务。使用完毕后可用 `Remove-Item Env:HORAE_ONNX_TOKEN` 清除当前 PowerShell 的令牌变量。停止本地向量服务不影响已有原始文档。聊天模型仍可能收到检索出的证据，若希望问答全过程留在本机，也要选用本地聊天模型。

## 可选的 Qwen3 0.6B

默认编码器仍是 BGE 使用的 `bert`。如需中英文跨语言检索，另备 [ONNX Community 的 Qwen3 0.6B](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX/tree/main) 的同名四个文件，权重只接受已核对的 [单文件 q8 图](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX/blob/main/onnx/model_quantized.onnx)。图与 [分词器](https://huggingface.co/onnx-community/Qwen3-Embedding-0.6B-ONNX/blob/main/tokenizer.json) 的 SHA-256 固定在 `qwen3.mjs`。在 Horae 勾选**区分文档和查询**，即 `sendInputType: true`，否则查询也会按文档编码。切换模型后重新建向量索引。

```powershell
$qwen = 'D:\models\Qwen3-Embedding-0.6B-ONNX'
node tools/knowledge-onnx/cli.mjs inspect --encoder qwen3 --model-dir $qwen
node tools/knowledge-onnx/smoke.mjs --qwen3 $qwen
$env:HORAE_ONNX_TOKEN = node tools/knowledge-onnx/cli.mjs token
node tools/knowledge-onnx/cli.mjs serve --encoder qwen3 --model-dir $qwen
```

按 [Qwen 官方用法](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B) 处理查询指令和末词元池化。默认使用官方检索示例的英文指令，与问题拼接后一次分词，文档无指令。分词器自动追加结束词元 151643。每窗单条、无填充、1024 维、L2 归一。单窗上限 512，超长时重叠 32 并按新增正文词元加权合并，属于本工具的长段近似。仅支持 `--batch-size 1`。本机双线程 512 词元单窗约 2.2 秒，进程驻留内存约 1.6 GiB，大批量长文建议先试小样。

独立安装实测双向跨语言合成检索 6/6，长输入共 4 窗。运行 `node tools/knowledge-onnx/verify-horae.mjs --qwen3 $qwen` 复核生产适配器时，默认、文档、查询三次返回的向量和词元数均与直调一致。小样仅验证集成。

## BGE 编码与通用接口约定

* 默认采用 CLS 池化和 L2 归一。这与 [BAAI 中文模型说明](https://huggingface.co/BAAI/bge-small-zh-v1.5) 和 [BAAI 英文模型说明](https://huggingface.co/BAAI/bge-small-en-v1.5) 中的首词元用法一致。`--pooling mean` 使用去除填充后的均值并归一。两种池化的向量应分别建索引。
* 默认前缀为空。可用 `--query-prefix "搜索相关文档："` 为每个查询窗口增加不超过 64 个词元的前缀。前缀与正文分别分词。`input_type` 缺省时按文档处理。旧版只发标准字段的客户端可以使用空前缀。
* 窗口上限取模型、分词器和 512 的最小值。BGE 默认单窗为 510 个正文词元加首尾两个特殊词元。长输入按词元切窗，相邻窗重叠 32 个词元，每窗归一后按首次覆盖的正文词元数加权，最后再归一。全部窗口合成一个向量，局部细节仍可能被稀释。单个超长标识符可能被 WordPiece 映射为未知词，建议和词法检索搭配。每条输入至多 32 窗，超出时返回错误，不静默删尾。
* 默认 `--threads 2 --batch-size 1`。可用 1 至 8 个推理线程，单次推理最多 8 窗。q8 的动态量化可能受同批输入影响，严格复现时保留单窗默认值。修订摘要覆盖四个文件、运行时版本、池化、前缀、窗口、线程和批大小。默认 ID 带修订摘要。若用 `--model` 指定固定 ID，更换任一配置后仍需更新 Horae 的向量模型版本并重建。
* `GET /v1/models` 和 `POST /v1/embeddings` 都要求 `Authorization: Bearer <本机令牌>`。仅接收本机原生客户端，拒绝带浏览器来源和转发标头的请求。HTTP 请求不能指定文件、运行时、模型下载地址或推理参数。
* 嵌入接口仅接受 UTF-8 JSON，请求体不超过 400 KiB。`model` 必须与运行模型完全一致。`input` 为单个非空字符串或 1 至 8 个字符串，每项不超过 8192 UTF-8 字节。`encoding_format` 可省略或为 `float`。`dimensions` 可省略，若传必须等于模型实际宽度。`input_type` 是可选扩展，取 `document` 或 `query`。其余参数均拒绝。
* 返回 OpenAI 风格的 `object: list`、原始模型 ID、有序的 `data` 和 `usage`。每个向量带从零开始的 `index`。`prompt_tokens` 与 `total_tokens` 相同，包含实际编码的重叠、前缀和特殊词元，排除批次填充。这些是本机分词器计数。服务串行执行推理，最多两个请求处于接收、排队或计算中，超额返回 429。取消会在原生推理批次之间生效。

## 在本地试验脚本中直接编码

在项目根的 ES 模块中可以直接调用同一个引擎，无需启动 HTTP 服务。下例从第一个命令行参数读取本地模型目录。源文和查询共享模型修订，查询前缀只应用于明确标记的查询。批量试验建议分批调用并及时释放返回值。

```js
import { createEmbeddingEngine } from './tools/knowledge-onnx/engine.mjs';

const engine = await createEmbeddingEngine({ modelDir: process.argv[2] });
try {
  const docs = await engine.embed(['图书馆上午九点开门。'], { inputType: 'document' });
  const query = await engine.embed(['几点开馆？'], { inputType: 'query' });
  const score = query.vectors[0].reduce((sum, x, i) => sum + x * docs.vectors[0][i], 0);
  console.log({ revision: engine.revision, score });
} finally {
  await engine.dispose();
}
```

## 验证和再现

```powershell
npm --prefix tools/knowledge-onnx test
$zh = 'D:\models\bge-small-zh-v1.5'
$en = 'D:\models\bge-small-en-v1.5'
node tools/knowledge-onnx/smoke.mjs --zh $zh --en $en
```

第一项只需 Node，使用合成引擎检查授权、超限、并发、错误和切窗。第二项使用真实模型、临时回环端口和一次性进程内令牌，检查两种语言的向量宽度、归一化、三个合成检索例、长段尾部、查询前缀、取消、直调与 HTTP 一致性。只有一种语言时可以只传一个目录。脚本结束会关闭服务和模型。

要联测 Horae 已构建的生产适配器，先在 Horae 开发环境完成 `pnpm build`，再运行下面的命令。它通过实际 `createAdapter`、OpenAI SDK、本机服务和 `collectEmbeddingEvidence` 检查三种输入类型，核对模型回执、计数和向量。脚本限定临时回环地址，使用合成输入，不读取已保存的连接或用户知识库。

```powershell
node tools/knowledge-onnx/verify-horae.mjs --zh $zh --en $en
```

### 独立安装和 BGE 验收

2026-12-29 在 Windows x64、Node 24.16.0 上，用全新目录和隔离的 npm 缓存复核。先从 npm 官方源准备归档，`onnxruntime-node` 大包按段下载，合并后共 113,507,888 字节，完整 SHA-512 与锁文件一致。使用原样的锁文件和 `npm ci --offline --ignore-scripts --no-audit --no-fund --no-update-notifier` 安装 18 个包。清空 `NODE_PATH` 后，`@huggingface/tokenizers` 0.2.0、`onnxruntime-node` 与 `onnxruntime-common` 1.30.0 均解析到新目录，测试及 `inspect`、`smoke` 无需指定外部依赖目录。

本次安装得到的 Windows x64 CPU 二进制可以在工具目录下 `node_modules/onnxruntime-node/bin/napi-v6/win32/x64/` 中复核。不同平台、GPU 或其他运行时版本需另测。

|文件|字节数|SHA-256|
|---|---:|---|
|`onnxruntime.dll`|28,754,232|`508c362f5673483dd3a086379c392795b2e42d10d5e6f3f90ebd7ac21c97af67`|
|`onnxruntime_binding.node`|298,848|`ddd428464069b84414d34ec1796c7c2a69c33a976e4b0390692629e394f92fa1`|

两个 BGE 模型各三个合成检索例的首位均正确。中文两条长输入共 5 窗，英文共 4 窗。均值池化下，短句单独编码和与长句一同编码的余弦相似度为中文 0.993308、英文 0.997395。批次填充未计入词元数。生产适配器指向新目录的运行时，向每个模型分别发起默认、文档和查询三个请求，六次的向量及词元数与直接运行引擎一致。此处只验证集成和小样行为，不能据此评估通用召回质量、用户设备吞吐或云服务成本。
