import { z } from 'zod';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import { USER_TASK_LIMITS } from '../../contracts/src/user-task-shared.js';
import { fileRequirements } from './file-requirements.js';

// A requested read is a prerequisite, never a grant. Keep the scope narrow:
// one explicit imperative, one relative file, optionally an exact copy.
export const RequestedReadSchema = z.strictObject({
  path: ProjectPathSchema,
  tool: z.enum(['workspace.read', 'project.read']).nullable(),
  copyTo: ProjectPathSchema.optional(),
  sourceHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  readOnly: z.literal(true).optional(),
  language: z.enum(['zh', 'en']),
  offsetBytes: z.number().int().nonnegative(),
  state: z.enum(['pending', 'partial', 'confirmed', 'unavailable', 'failed']),
});
export type RequestedRead = z.infer<typeof RequestedReadSchema>;
export type ReadIntent = Pick<RequestedRead, 'path' | 'copyTo' | 'readOnly' | 'language'>;
const verb =
  /^\s*(?:(?:请|麻烦你|帮我|请帮我)?(?:先|首先)?(?:读取|读一下|打开并读取|读出)|(?:please\s+)?(?:first\s+)?read\b(?:\s+the\s+(?:file|contents?\s+of))?)\s*/iu;
const file =
  /^(?:(["“'\x60])([^\r\n\x60“”"']{1,180})["”'\x60]|((?:\.\/)?[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*\.[a-z][a-z0-9]{0,10}))(?=$|[。？！.!?,，;；\s的])/iu;
const unrequested =
  /(?:如果|假设|假如|举例|示例|翻译|教程|不要读取|无需读取|禁止读取|并非|不用读|只讨论|仅读取[^。]*前\d|(?:前|后|第)\s*[\d一二三四五六七八九十]+\s*(?:行|段|页|字节)|\b(?:if|hypothetical|example|translate|tutorial|instead of|do not read|without reading|first \d+|last \d+|lines? \d+)\b)/iu;
const writes =
  /(?:改写|修改|重写|更改|保存|替换|编辑|新建|创建|删除|写入|更新|追加|复制|执行|运行|重构|生成|修复|实现|添加|补充|重命名|移动|\b(?:write|save|edit|replace|copy|create|add|append|run|execute|implement|modify|delete|change|fix|update|remove|rename|move|refactor|generate)\b)/iu;
const noWrite =
  /(?:禁止|不要|不得|请勿|无需|不能|别)\s*(?:新建|创建|写入|修改|编辑|删除|改动)|\b(?:do not|don't|never|without)\s+(?:modify|change|edit|write|create|writing|editing|modifying)\b/iu;
const exactCopy =
  /(?:逐字复制|原样复制|完整复制|一字不差|字节完全一致|\b(?:copy|duplicate)\b.{0,70}\b(?:exactly|verbatim|unchanged|byte.for.byte)\b|\b(?:exact|verbatim|identical) copy\b)/iu;
// Object labels can look like workspace paths. Only a tool explicitly bound
// to this source changes its namespace. A later mention cannot waive a file read.
const objectSource =
  /^(?:\s+(?:with|using|via)\s+|\s*[,，]?\s*(?:使用|通过|用)\s*)(?:objects\.read|\x60objects\.read\x60)(?=$|[\s,，。；;!?！？]|\.(?:\s|$))/iu;
export function requestedRead(input: string): ReadIntent | undefined {
  if (!input || input.length > USER_TASK_LIMITS.messageBytes || unrequested.test(input)) return;
  const first = verb.exec(input);
  if (!first) return;
  const rest = input.slice(first[0].length);
  const token = file.exec(rest);
  if (!token || (token[1] && token[0].at(-1) !== (token[1] === '“' ? '”' : token[1]))) return;
  const path = (token[2] ?? token[3]!).replace(/^\.\//, '');
  if (
    path.length > 180 ||
    !/^[\p{L}\p{N}_.-][\p{L}\p{N}_ ./-]*\.[a-z][a-z0-9]{0,10}$/iu.test(path) ||
    !ProjectPathSchema.safeParse(path).success
  )
    return;
  const tail = rest.slice(token[0].length);
  if (objectSource.test(tail)) return;
  if (
    /^(?:\.[\p{L}\p{N}_.-]|的(?:路径|文件名)|\s+(?:or|and)\s+[\w.-]+\.\w+(?=$|[. ,]))/iu.test(tail)
  )
    return;
  const language = /[\p{Script=Han}]/u.test(first[0]) ? ('zh' as const) : ('en' as const);
  const output = fileRequirements(input);
  const copyTo =
    output?.paths.length === 1 &&
    output.paths[0] !== path &&
    !output.expected &&
    exactCopy.test(tail) &&
    !/(?:不要|禁止|无需|请勿|不用|别)\s*(?:逐字|原样|完整)?复制|\b(?:do not|don't|avoid|without)\s+(?:an? )?(?:exact |verbatim )?copy/iu.test(
      tail,
    )
      ? output.paths[0]
      : undefined;
  if (!copyTo && writes.test(tail) && !noWrite.test(tail)) return;
  if (!copyTo && output) return;
  return { path, language, ...(copyTo ? { copyTo } : { readOnly: true as const }) };
}

// This predicate only narrows an issued tool surface. The proposal still
// passes the workspace, active intent, revision, budget and approval checks.
export function offerReadCopy(
  read: RequestedRead | undefined,
  delivery:
    | {
        exactContentRequired: boolean;
        targets: ReadonlyArray<{ path: string | null; state: string }>;
      }
    | undefined,
  names: readonly string[],
) {
  if (
    !read?.copyTo ||
    read.readOnly ||
    read.state !== 'confirmed' ||
    read.tool !== 'workspace.read' ||
    !read.sourceHash ||
    read.path.toLowerCase() === read.copyTo.toLowerCase() ||
    !names.includes('workspace.read') ||
    !names.includes('workspace.edit') ||
    !delivery?.exactContentRequired ||
    delivery.targets.length !== 1 ||
    delivery.targets[0]?.state !== 'unverified' ||
    delivery.targets[0]?.path !== read.copyTo
  )
    return;
  return { op: 'copy' as const, sourcePath: read.path, path: read.copyTo, expectedHash: null };
}
