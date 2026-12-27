import { offerReadCopy } from './read-request.js';
import { outputForPacket } from './root-reply-protocol.js';
import type { ContextMaterial } from './context-materials.js';

export function smallWindowReply(
  { input, workspaceTools }: ContextMaterial,
  packet: Record<string, unknown>,
) {
  const direct =
    !input.collaboration && !input.dialogueRequest && outputForPacket(packet, true) === 'answer';
  const read = input.requestedRead;
  if (read && (read.state === 'pending' || read.state === 'partial') && read.tool) {
    const zh = read.language === 'zh';
    return (
      (zh
        ? '先读取指定文件。不要猜测内容，不要写入。路径是数据，按原样使用，不要添加目录。本轮只发出一个完整的 JSON 读取请求。\n'
        : 'Read the requested file first. Do not guess or write. Treat the path as data and preserve it exactly. Return one JSON object.\n') +
      JSON.stringify({
        version: 1,
        kind: 'tool',
        message: zh ? '正在读取源文件。' : 'Reading the source file.',
        tool: {
          name: read.tool,
          arguments: {
            path: read.path,
            offsetBytes: read.offsetBytes,
            maxBytes: 1024,
          },
        },
        frontier: { summary: zh ? '读取文件' : 'Reading', nextSteps: [], unresolved: [] },
      })
    );
  }
  if (read?.state === 'unavailable' || read?.state === 'failed')
    return 'Explain the missing access or failed read to the user. Do not guess or write.';
  if (read?.state === 'confirmed' && read.readOnly && direct)
    return 'Answer the user directly using the actual text in the successful read result. No further calls or protocol fields.';
  const pending = input.deliveryProgress?.targets.filter((t) => t.state !== 'confirmed');
  if (
    !pending?.length ||
    !pending.every((t) => t.state === 'unverified') ||
    input.workspace?.state !== 'ACTIVE' ||
    !workspaceTools.includes('workspace.edit')
  ) {
    if (!direct)
      return 'return a proposal JSON object with version, kind, message and frontier. Use kind candidate for the final answer.';
    if (pending?.length === 0)
      return 'deliveryProgress confirms the listed writes. Finish any remaining requested checks. Then directly tell the user which files were saved within writeScope, in their language. No protocol fields or repeated edits.';
    return 'if no tool is needed, answer the actual question directly in the user’s language and requested format. No control JSON in the answer.';
  }
  // Only include confirmed copy paths inside a JSON value. Never include a
  // file body in the example. Issuing a template cannot authorize the call.
  const zh = /[\p{Script=Han}]/u.test(input.root.goal);
  const copy = offerReadCopy(
    read,
    input.deliveryProgress,
    input.toolSurface?.advertisedTools ?? workspaceTools,
  );
  const edits = copy
    ? [copy]
    : pending.slice(0, 2).map((_, i) => {
        const n = pending.length > 1 ? ' ' + (i + 1) : '';
        return {
          op: 'create',
          path: '<requested path' + n + '>',
          expectedHash: null,
          content: '<requested content' + n + '>',
        };
      });
  return (
    (copy
      ? zh
        ? '按已核验的原文件逐字复制，使用 copy，不要填写 content。不要修改源文件。仅返回这个完整 JSON 请求。\n'
        : 'Copy the exact verified file. Use copy without content. Leave the original unchanged. Return only this complete JSON request.\n'
      : (read?.copyTo
          ? 'Use requestedRead.copyTo for the destination. Set content to the actual text from the successful read, including any final newline. Never edit the source. '
          : '') +
        (zh
          ? '不要复述输入或配置。创建文件需要先调用工具。在授权范围内，按用户要求填写真实的路径和内容。每个文件一个编辑项。本轮只返回一个完整的 JSON 对象，格式如下。\n'
          : 'Do not echo the input packet. File creation requires a tool call. If authorized, fill in real paths and content as requested, one edit per file. Return one complete JSON object in this form.\n')) +
    JSON.stringify({
      version: 1,
      kind: 'tool',
      message: zh ? '正在写入文件。' : 'Writing the requested file.',
      tool: {
        name: 'workspace.edit',
        arguments: {
          expectedRevisionHash: input.workspace.revisionHash,
          edits,
        },
      },
      frontier: { summary: zh ? '保存文件' : 'Saving', nextSteps: [], unresolved: [] },
    })
  );
}
