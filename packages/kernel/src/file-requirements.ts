import { createHash } from 'node:crypto';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import type { Task } from '../../contracts/src/index.js';
import type { UserMessageRecord } from '../../contracts/src/user-task.js';
import type { ArtifactStore } from '../../storage/src/index.js';

export interface FileRequirements {
  locale: 'zh' | 'en';
  paths: string[];
  expected?: string;
  exclusivePaths?: true;
}

const barrier =
  /(?:不要|不必|无需|禁止|请勿|别|如何|怎么|示例|仅说明|只需回答|假设|如果|先别|暂不|不用|取消|只读)[^。；！？，,;!?\n]{0,22}(?:新建|写入|创建|保存|生成|写文件)|\b(?:how (?:do|to|would|can)|hypothetical|example|explain|if|read.only|dry.run)\b|\b(?:do not|don't|never|without|avoid)\b[^,.;!?\n]{0,36}\b(?:create|save|write|generate|creating|writing|saving)\b/iu;
const action =
  /(?:新建|创建|写入|保存(?:到|为)?|另存为|生成)\s*|\b(?:create|save|write|generate)\s+/giu;
const pathToken =
  /(?:^|[\s\x60"'“‘（(、，,]|为|到|建|件|成|录|与|和|及|并)([\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*\.[a-z][a-z0-9]{0,10})(?=$|[\s\x60"'”’）)、，,。;；!！]|和|与|及|并|\.(?:\s|$))/giu;

// Derive an advisory checklist only from the user's own current instruction.
// Never turn a filename in a tool observation, quoted sample or answer into a grant.
export function fileRequirements(input: string): FileRequirements | undefined {
  if (!input || input.length > 16384) return;
  const q = input
    .replace(/(?:\x60\x60\x60|~~~)[\s\S]*?(?:\x60\x60\x60|~~~|$)/g, ' ')
    .replace(/^[ \t]*>.*$/gm, '');
  if (
    barrier.test(q) ||
    /(?:\?|？|写个示例|帮我解释|假如|比如|譬如|示范|解释|请教|教程|仅讨论|条件是|可能需要|不要实际|只要代码|只输出|仅输出|不需要|能否说明|假定|先别动|只给我|暂不执行|只读模式|without writing|only show|just show|instead of|for example|suppose|tutorial|pseudocode)/iu.test(
      q,
    )
  )
    return;
  const paths = new Set<string>();
  let generic = false;
  const instruction = q.split(
    /(?:内容(?:必须)?(?:精确|严格|完全)?(?:为|是|如下)|\b(?:with (?:the )?|exact )?contents?\b)/iu,
  )[0]!;
  for (const match of instruction.matchAll(action)) {
    const tail = instruction.slice(match.index + match[0].length);
    const clause = tail.split(
      /[。;；!！\n]|[,，]\s*(?:请|不要|然后|注意|但|不要改动|再|并|只|接着|不要|then|using|do not|without)|(?:参考|根据|读取|复制自|\b(?:from|using|based on|with|by reading)\b)/iu,
    )[0]!;
    if (clause.length > 512 || /[:\\]|\.\.\/|(?:^|[\s"'“\x60])\/|https?:/iu.test(clause)) return;
    generic ||= /(?:独立文件|一个文件|新文件|^文件$|\b(?:a|the|new|separate) file\b)/iu.test(
      clause,
    );
    for (const token of clause.matchAll(pathToken)) {
      const path = token[1]!.replace(/^\.\//, '');
      if (path.length > 180 || !ProjectPathSchema.safeParse(path).success) return;
      paths.add(path);
    }
  }
  if ((!paths.size && !generic) || paths.size > 12 || [...paths].join('').length > 600) return;
  const literal =
    /(?:内容(?:必须)?(?:精确|严格|完全)(?:为|是)|(?:content(?:s)? (?:must be |is )?exactly))\s*["“]([^"”\\]*(?:\\.[^"”\\]*)*)["”]/iu.exec(
      input,
    )?.[1];
  const exact =
    paths.size <= 1 &&
    literal !== undefined &&
    (!literal.includes('\\') ||
      (/\\n\s*(?:表示换行|means newline)/iu.test(input) &&
        !literal.replaceAll('\\n', '').includes('\\')));
  return {
    paths: [...paths],
    ...(paths.size > 0 &&
      /(?:不要|不得|禁止|请勿|别|不能|不允许)\s*(?:修改|改动|触碰|变更|写入|创建|编辑|碰)\s*(?:任何)?(?:其它|其他|别的)文件|\b(?:do not|don't|never|without)\s+(?:touch|change|modify|edit|write|create|changing|modifying|editing|touching|creating)\s+(?:any\s+)?other\s+files?\b/iu.test(
        q,
      ) && { exclusivePaths: true as const }),
    locale: /[\p{Script=Han}]/u.test(q) ? 'zh' : 'en',
    ...(exact && {
      expected: createHash('sha256').update(literal!.replaceAll('\\n', '\n')).digest('hex'),
    }),
  };
}

export function currentFileRequirements(
  task: Task,
  messages: UserMessageRecord[],
  artifacts: Pick<ArtifactStore, 'read'>,
  goal?: string,
) {
  let last: UserMessageRecord | undefined;
  for (const m of messages)
    if (
      m.role === 'user' &&
      !m.internal &&
      !m.reasoningWorkUnitId &&
      (!last || m.sequence > last.sequence)
    )
      last = m;
  if (
    last &&
    (last.inputVersion !== task.inputVersion || last.contractVersion !== task.contractVersion)
  )
    return;
  return fileRequirements(last ? artifacts.read(last.artifactHash).toString('utf8') : (goal ?? ''));
}

export function reportsDelivery(answer: string) {
  const a = answer.trim().slice(0, 1200);
  if (
    !a ||
    /未能|无法|失败|无权|请先|尚未|不能|没有|未获|拒绝|请确认|还没|未完成|已存在|未创建|未保存|未写入|并未|[?？]|\b(?:unable|cannot|can't|couldn't|not|failed|permission|denied|already exists|would|if|haven't|didn't|could not)\b/iu.test(
      a,
    )
  )
    return false;
  return (
    /^(?:[＊*#\s✅-]*)(?:(?:好的[，,。!！ ]*)?(?:我(?:会|将|已)|已(?:经)?|将|正在|准备|马上|现在|接下来).{0,70}(?:保存|生成|创建|新建|写入|写好|写到|写成|落盘)|(?:已(?:经)?)?(?:全部)?(?:完成了?|写好了|做好了|搞定)(?:$|[，。！：、\s,.!:])|(?:I(?:['’]ll|['’]ve| will| have)? |(?:successfully )?)(?:now |have |just |successfully )?(?:(?:all )?files? (?:were |was |have been |has been )(?:saved|created|written)|created?|sav(?:e|ed)|writ(?:e|ten)|wrote|generat(?:e|ed)|done|completed|finished)\b)/iu.test(
      a,
    ) ||
    /(?:文件|\.[a-z0-9]{1,10}[\x60*”’"']?)\s*(?:均|都|也)?(?:已(?:经)?(?:成功)?(?:创建|生成|保存|写入|更新|写好|落盘)|(?:(?:has|have) been |was |were )(?:saved|created|written)\b)/iu.test(
      a,
    )
  );
}
