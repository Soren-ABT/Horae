import { createHash } from 'node:crypto';
import { ProjectPathSchema } from '../../contracts/src/project.js';
import { USER_TASK_LIMITS } from '../../contracts/src/user-task-shared.js';
import type { Task } from '../../contracts/src/index.js';
import type {
  UserMessageRecord,
  UserQuestionView,
  UserTurnRecord,
} from '../../contracts/src/user-task.js';
import type { ArtifactStore, Store } from '../../storage/src/index.js';

export interface FileRequirements {
  locale: 'zh' | 'en';
  paths: string[];
  expected?: string;
  /** Ephemeral comparison bytes. Never include in prompts, logs or persistence. */
  exactText?: string;
  /** Explicitly new destinations. Local use only. */
  createPaths?: string[];
  exclusivePaths?: true;
  /** A request for an independent output needs a newly created file. */
  standalone?: true;
}

// Reduce the instruction to actions and their direct objects. Quoted spans are
// opaque except when occupying an output path or an exact-content argument.
// No file request, including an exclusive one, can confer write permissions.
const exclusions =
  /(?:不要|不得|禁止|请勿|别|不能|不允许)\s*(?:修改|改动|触碰|变更|写入|创建|新建|编辑|碰)\s*(?:任何)?(?:其它|其他|别的)文件|\b(?:do not|don't|never|without)\s+(?:touch|change|modify|edit|write|create|changing|modifying|editing|touching|creating|writing)\s+(?:any\s+)?other\s+files?\b/giu;
const barrier =
  /(?:不要|不必|无需|禁止|请勿|别|如何|怎么|示例|仅说明|只需回答|假设|如果|先别|暂不|不用|取消|只读)[^。；！？，,;!?\n]{0,30}(?:新建|写入|创建|保存|生成|写文件|改动|修改|操作|执行)|\b(?:how (?:do|to|would|can)|hypothetical|example|explain|if|read.only|dry.run)\b|\b(?:do not|don['’]t|never|without|avoid)\b[^,.;!?\n]{0,36}\b(?:create|save|write|generate|creating|writing|saving|edit|modify|change|touch|editing|modifying|changing|touching)\b/iu;
const action =
  /(?:新建|创建|写入|保存(?:到|至|为)?|另存为|生成)\s*|\b(?:create|save|write|generate)\s+/giu;
// "新" and "文件" may be part of a Chinese filename. Strip only a
// complete descriptor, e.g. 新的文件：, not the start of 新报告.tex.
const chineseDestination =
  /^(?:(?:一个|一份|该)\s*)?(?:(?:新的|单独的|独立的)\s*|(?:新|单独|独立)(?=文件|文档))?(?:(?:文件|文档)(?=\s|[：:]|名为|叫|为|到|至|\uE000)\s*)?(?:(?:名为|叫做?|为|到|至|[：:])\s*)?/u;
const englishDestination =
  /^(?:(?:(?:this|it|the result|(?:a |the )?(?:report|summary|review|output|(?:file )?contents?))\s+)?(?:as|to|into)\s+)?(?:(?:a|the)\s+)?(?:(?:separate|new)\s+)?(?:file\s+)?(?:(?:named|called)\s+)?/iu;
const genericFile =
  /^(?:(?:一个|一份)?\s*(?:独立的?|新的?|单独的?)?\s*(?:LaTeX\s*)?(?:文件|文档)(?=$|[。；，、！,\s]|并|用于)|(?:a |the )?(?:new |separate )?(?:file|document)(?=$|[.!;,](?:$|\s)|\s+(?:for|and|with)\b))/iu;
const metaRequest =
  /(?:只读|只审查|只审阅|什么是|为什么|请翻译(?:以下|下面|这|[：:\s])|翻译(?:下列|以下|下面|这段)|解读(?:这|以下|下面))|\b(?:why did|tell me what|(?:was|were) asked to|(?:just|only) (?:want |need )?(?:feedback|advice|analysis|comments)|review (?:this|the) (?:plan|instruction|command)|translate (?:this|the following)(?: sentence| text| instruction| command)?)\b/iu;

// Share the boundary with optional tool guidance. Text can withhold a hint,
// but it never authorizes a tool or creates a request.
export function discussesFileInstructions(text: string) {
  return metaRequest.test(maskQuotes(text, []));
}
const pathToken =
  /^(?:\uE000(\d+)\uE001|((?:\.\/)?[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*\.[a-z][a-z0-9]{0,10}))(?=$|[\s）)、，,。;；!！]|和|与|及|并|的|文件|\.(?:\s|$))/iu;
const separator = /^\s*(?:[,，、]\s*(?:and\s+)?|和|与|以及|及|and\s+)\s*/iu;

function maskQuotes(input: string, quoted: string[]) {
  return input
    .replace(/(?:\x60\x60\x60|~~~)[\s\S]*?(?:\x60\x60\x60|~~~|$)/g, ' ')
    .replace(/^[ \t]*>.*$/gm, '')
    .replace(
      /"([^"]*)"|“([^”]*)”|‘([^’]*)’|\x60([^\x60]*)\x60|(?<![\p{L}\p{N}])'([^'\n]*)'(?![\p{L}\p{N}])/gu,
      (s: string) => '\uE000' + (quoted.push(s.slice(1, -1)) - 1) + '\uE001',
    );
}

export function fileRequirements(input: string): FileRequirements | undefined {
  // A goal may contain 32,768 Unicode code units and a follow-up up to
  // messageBytes bytes. Check the entire instruction, never a prefix.
  if (!input || input.length > USER_TASK_LIMITS.messageBytes || /[\uE000\uE001]/u.test(input))
    return;
  const quoted: string[] = [];
  const q = maskQuotes(input, quoted);
  const cleaned = q
    .replace(
      /(?:不要|不得|禁止|请勿|别|不能|不允许)\s*(?:添加|增加|附加)(?:任何)?(?:其它|其他|多余)(?:文字|内容|说明|文本)\s*(?:或是?|和|以及|、)\s*(?=(?:修改|改动|触碰|变更|写入|创建|新建|编辑|碰)\s*(?:任何)?(?:其它|其他|别的)文件)/gu,
      '不要',
    )
    .replace(exclusions, ' ');
  const instruction = cleaned.split(
    /(?:内容(?:必须)?(?:精确|严格|完全)?(?:为|是|如下)|\b(?:with (?:the )?|exact )contents?\b)/iu,
  )[0]!;
  if (
    barrier.test(cleaned) ||
    metaRequest.test(cleaned) ||
    /(?:\?|？|写个示例|帮我解释|假如|比如|譬如|示范|请教|教程|仅讨论|只做分析|条件是|可能需要|不要实际|只要代码|只输出|仅输出|不需要|能否说明|假定|先别动|只给我|暂不执行|只读模式|without writing|only show|just show|instead of|for example|suppose|tutorial|pseudocode)/iu.test(
      cleaned,
    ) ||
    /(?<!不要只)解释/u.test(cleaned)
  )
    return;
  const paths = new Set<string>();
  const createPaths = new Set<string>();
  const overwrite =
    /(?:^|[.。!！,，;；\n])\s*(?:(?:允许|可以|可直接|请直接|直接)覆盖(?:同名文件|原文件|它)|(?:you may |you can |please |feel free to )?overwrite (?:it|the existing file))\s*(?:$|[.。!！,，;；\n])/iu.test(
      instruction,
    ) &&
    !/(?:不|别|禁止|不要|请勿)[^。；！？，,;!?\n]{0,12}覆盖|\b(?:don['’]t|do not|never|without)\b[^,.;!?\n]{0,18}\boverwrite/iu.test(
      instruction,
    );
  let generic = false;
  let standalone = false;
  for (const match of instruction.matchAll(action)) {
    const tail = instruction.slice(match.index + match[0].length);
    const creating =
      /^(?:创建|新建|create\b)/iu.test(match[0]) ||
      /^(?:(?:一个|一份)?(?:独立|单独|新)的?(?:文件|文档)|(?:a |the )?(?:separate|new) file\b)/iu.test(
        tail,
      );
    const descriptor = /[a-z]/iu.test(match[0]) ? englishDestination : chineseDestination;
    let rest = tail.replace(descriptor, '');
    const first = pathToken.exec(rest);
    if (!first && genericFile.test(tail) && !/^(?:[.\/\\]|[A-Za-z]:|\uE000)/u.test(rest)) {
      generic = true;
      standalone ||=
        /^(?:创建|新建|create\b)/iu.test(match[0]) ||
        /^(?:(?:一个|一份)?(?:独立|单独|新)|(?:a |the )?(?:separate|new) )/iu.test(tail);
    }
    for (let token = first; token; token = pathToken.exec(rest)) {
      const raw = token[1] !== undefined ? quoted[Number(token[1])]! : token[2]!;
      const path = raw.replace(/^\.\//, '');
      if (
        path.length > 180 ||
        !/^[\p{L}\p{N}_.-][\p{L}\p{N}_. /-]*\.[a-z][a-z0-9]{0,10}$/iu.test(path) ||
        !ProjectPathSchema.safeParse(path).success
      )
        return;
      paths.add(path);
      if (creating) createPaths.add(path);
      if (paths.size > 12) return;
      rest = rest.slice(token[0].length);
      const join = separator.exec(rest);
      if (!join) break;
      rest = rest.slice(join[0].length);
    }
  }
  if ((!paths.size && !generic) || [...paths].join('').length > 600) return;
  const argument =
    /(?:内容(?:必须)?(?:精确|严格|完全)(?:为|是)|\bcontents? (?:must be |is )?exactly)\s*\uE000(\d+)\uE001/iu.exec(
      q,
    );
  const literal = argument && quoted[Number(argument[1])];
  const exact =
    paths.size <= 1 &&
    typeof literal === 'string' &&
    (!literal.includes('\\') ||
      (/\\n\s*(?:表示换行|means newline)/iu.test(q) &&
        !literal.replaceAll('\\n', '').includes('\\')));
  return {
    paths: [...paths],
    ...(createPaths.size &&
      !(overwrite && paths.size === 1 && !generic) && { createPaths: [...createPaths] }),
    ...(!paths.size && standalone && { standalone: true as const }),
    ...(((paths.size || standalone) && cleaned !== q) || (!paths.size && standalone && exact)
      ? { exclusivePaths: true as const }
      : {}),
    locale: /[\p{Script=Han}]/u.test(q) ? 'zh' : 'en',
    ...(exact && {
      expected: createHash('sha256').update(literal!.replaceAll('\\n', '\n')).digest('hex'),
      exactText: literal!.replaceAll('\\n', '\n'),
    }),
  };
}

type ActiveRequirements = FileRequirements & {
  continuation?: { fromVersion: number; notice: UserMessageRecord };
};

export function isPendingDelivery(message: UserMessageRecord, task: Task, version: number) {
  const recorded = message.fileDelivery;
  return (
    message.taskId === task.id &&
    message.role === 'assistant' &&
    message.kind === 'invalid' &&
    !!message.operationId &&
    !!message.turnId &&
    !message.internal &&
    !message.reasoningWorkUnitId &&
    message.inputVersion === version &&
    message.contractVersion === task.contractVersion &&
    recorded?.phase === 'UNVERIFIED' &&
    !recorded.explanation &&
    recorded.resumeAtAuthorization === task.authorizationVersion &&
    !!recorded.targets?.length
  );
}

// Binding the source and enabling a working copy advance the input version
// without appending a user message. Recover the instruction only across
// this setup, never an old write, permission, or result.
function afterAccessRequest(
  store: Pick<Store, 'getRecord'>,
  task: Task,
  messages: UserMessageRecord[],
  user: UserMessageRecord,
  version: number,
) {
  const gap = version - user.inputVersion;
  if (
    (gap !== 1 && gap !== 2) ||
    user.workspaceCheckpoint ||
    user.attachments?.length ||
    user.attachmentAssociationId
  )
    return false;
  let ask: UserMessageRecord | undefined;
  for (const m of messages) {
    if (m.inputVersion < version && (!ask || m.sequence > ask.sequence)) ask = m;
  }
  if (
    !ask ||
    ask.role !== 'assistant' ||
    ask.kind !== 'needs_input' ||
    ask.internal ||
    ask.reasoningWorkUnitId ||
    ask.taskId !== task.id ||
    ask.inputVersion !== user.inputVersion ||
    ask.contractVersion !== task.contractVersion ||
    !ask.operationId ||
    !ask.turnId ||
    ask.sequence <= user.sequence
  )
    return false;
  const pending = store.getRecord<UserQuestionView>('user-question', task.id);
  if (
    pending?.taskId !== task.id ||
    pending.questionId !== ask.turnId ||
    !pending.question.options.some((option) => option.id === 'workspace_access')
  )
    return false;
  const turn = store.getRecord<UserTurnRecord>('user-turn', ask.turnId);
  return (
    turn?.status === 'SETTLED' &&
    turn.id === ask.turnId &&
    turn.taskId === task.id &&
    turn.operationId === ask.operationId &&
    turn.inputVersion === user.inputVersion &&
    turn.contractVersion === task.contractVersion &&
    !turn.reasoning &&
    !turn.reasoningAdvisory &&
    !turn.duringDialogue &&
    !turn.collaboration
  );
}

// Only an unqualified request immediately following a trusted stop can
// continue the previous checklist. No text can grant access or replay a call.
const resumeRequest =
  /^(?:请?继续(?:任务|上次的?任务|刚才的?任务)?|接着做|(?:please\s+)?continue(?:\s+the\s+task)?)[.。!！]?$/iu;

export function currentFileRequirements(
  store: Pick<Store, 'getRecord'>,
  task: Task,
  messages: UserMessageRecord[],
  artifacts: Pick<ArtifactStore, 'read'>,
  goal?: string,
  workspaceId?: string,
): ActiveRequirements | undefined {
  const users = messages
    .filter((m) => m.role === 'user' && !m.internal && !m.reasoningWorkUnitId)
    .sort((a, b) => a.sequence - b.sequence);
  let version = task.inputVersion;
  let notice: UserMessageRecord | undefined;
  let bySequence: Map<number, UserMessageRecord> | undefined;
  for (;;) {
    const user = users.pop();
    if (
      user &&
      (user.taskId !== task.id ||
        user.contractVersion !== task.contractVersion ||
        (user.inputVersion !== version &&
          (!workspaceId || !afterAccessRequest(store, task, messages, user, version))))
    )
      return;
    const text = user ? artifacts.read(user.artifactHash).toString('utf8') : (goal ?? '');
    if (!user || !resumeRequest.test(text.trim())) {
      const requirements = fileRequirements(text);
      if (!requirements || !notice) return requirements;
      const targets = notice.fileDelivery!.targets!;
      const bound = targets[0];
      // A single unnamed output gets its name from the receipt, never the
      // follow-up. Rebuild the evidence and check its current head below.
      if (
        requirements.standalone &&
        requirements.expected &&
        targets.length === 1 &&
        bound?.path &&
        bound.state === 'content_mismatch' &&
        bound.appendOnly
      )
        return {
          ...requirements,
          paths: [bound.path],
          createPaths: [bound.path],
          continuation: { fromVersion: version, notice },
        };
      const names = requirements.paths.length
        ? requirements.paths
        : requirements.standalone
          ? [null]
          : [];
      if (names.length !== targets.length || names.some((path, i) => path !== targets[i]?.path))
        return;
      return { ...requirements, continuation: { fromVersion: version, notice } };
    }
    if (
      !workspaceId ||
      user.workspaceCheckpoint?.workspaceId !== workspaceId ||
      user.kind !== 'supplement' ||
      user.operationId ||
      user.turnId ||
      user.attachments?.length ||
      user.attachmentAssociationId
    )
      return;
    bySequence ??= new Map(messages.map((m) => [m.sequence, m]));
    const previous = bySequence.get(user.sequence - 1);
    if (!previous || !isPendingDelivery(previous, task, version - 1)) return;
    notice ??= previous;
    version--;
  }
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
