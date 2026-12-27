import type { AgentMdSignal } from '../../contracts/src/agent-md.js';
import type { Mode } from '../../contracts/src/index.js';
import type { UserResearchView } from '../../contracts/src/research.js';
import { discussesFileInstructions } from './file-requirements.js';

// Keep the target in the same clause as the verb. A request to create an
// example in chat, or to explain a command, need not concern the workspace.
function fileIntent(q: string) {
  const target =
    /(?:创建|新建|生成|写入|写成|另存|保存|导出)[^，。！？；,;!?\n]{0,48}(?:文件(?!列表|清单|夹)|文档|\.[a-z][a-z0-9]{0,9}\b)/iu.exec(
      q,
    ) ??
    /\b(?:creat(?:e|ing)|sav(?:e|ing)|export(?:ing)?|generat(?:e|ing)|mak(?:e|ing))\b[^,;!?\n]{0,64}(?:\b(?:files?|documents?)\b|\.[a-z][a-z0-9]{0,9}\b)/iu.exec(
      q,
    );
  if (!target) return;
  const prefix = q.slice(0, target.index).trimEnd();
  return /(?:请勿|不要|不用|无需|别|暂不|不必|禁止|不得|如何|怎么)(?:实际|直接|再|动手|去)?$|\b(?:do not|don['’]t|never|without|how to|how (?:do|can) I)$/iu.test(
    prefix,
  )
    ? 'inspect-only'
    : 'edit-requested';
}

/** Text only selects optional guidance. It never proves an action or gives the model a grant. */
export function requestSignals(text: string, mode: Mode): AgentMdSignal[] {
  if (text.length > 8192) return [];
  const q = text
    .replace(/(\x60\x60\x60|~~~)[\s\S]*?(?:\1|$)/gu, ' ')
    .replace(
      /^[ \t]*>.*$|\x60([^\x60\n]+)\x60/gmu,
      (_, code?: string) => code?.match(/\.[a-z][a-z0-9]{0,9}$/iu)?.[0] ?? ' ',
    );
  const signals: AgentMdSignal[] = [];
  const instruction = q.replace(
    /(?:不要|别|不应|不能)(?:仅|只)|\b(?:don['’]t|do not) (?:just|only)\b/giu,
    ' ',
  );
  const file = fileIntent(instruction);
  const inspect =
    file === 'inspect-only' ||
    (file === 'edit-requested' && discussesFileInstructions(instruction)) ||
    /\b(?:do not|don['’]t|never|without|how to|how (?:do|can) I) writ(?:e|ing)\b/iu.test(
      instruction,
    ) ||
    /(?:仅|只)(?:需|要|帮我|进行|做|先)?(?:解释|分析|润色|翻译|说明|查看|读|审阅)|(?:请勿|不要|不用|无需|别|暂不|不必|禁止)(?:实际|直接|再|做任何|动手|去)?(?:改|写|编辑|修改|动|修复|实现|重构|添加|新增)|\b(?:explain only|read[ -]only|(?:do not|don['’]t|without|no) (?:changes?|edit(?:s|ing)?|modify(?:ing)?|fix(?:ing)?|patch(?:ing)?)|(?:just|only) (?:explain|polish|translate|review))\b/iu.test(
      instruction,
    );
  if (inspect) signals.push('inspect-only');
  if (
    !inspect &&
    (file === 'edit-requested' ||
      /修复|修好|修正|修改|改成|实现|重构|落地|开发|新增|添加|接入|编写|补充测试|\b(?:fix|implement|refactor|patch|edit|modify|build|write)\b/iu.test(
        q,
      ))
  )
    signals.push('edit-requested');
  if (
    mode === 'research' &&
    /核[对实查]|查证|文献|是否支持|对比|比较|复现|引用|反证|查找|调查|实证|实验设计|消融|检索|\b(?:verify|check|citations?|references?|compare|reproduce|literature|evidence)\b/iu.test(
      q,
    ) &&
    (!inspect || /核[对实查]|查证|verify/iu.test(q))
  )
    signals.push('research-compare');
  return signals;
}

export interface GuidanceObservation {
  name: string;
  status: string;
  key?: string | undefined;
  revision?: string | undefined;
  nextRevision?: string | undefined;
  exitCode?: number | null;
}
interface TurnEvidence {
  observations: GuidanceObservation[];
  tools: readonly string[];
  revision?: string | null | undefined;
  resumed?: boolean;
  research?: Pick<UserResearchView, 'freshness' | 'claimReview'> | undefined;
  peerAvailable?: boolean;
}
const failed = (o: GuidanceObservation) =>
  o.status !== 'OK' || (typeof o.exitCode === 'number' && o.exitCode !== 0);

// A later successful run can resolve a failure only for that exact command
// on this revision. Missing command identities cannot establish a retry.
function executionSignal(
  observations: GuidanceObservation[],
  revision: string,
  edited: number,
): AgentMdSignal | undefined {
  const retried = new Set<string>();
  let blocked = false;
  let latest: GuidanceObservation | undefined;
  for (let i = observations.length - 1; i > edited; i--) {
    const run = observations[i]!;
    if (run.name !== 'workspace.run' || run.revision !== revision) continue;
    latest ??= run;
    if (run.key && retried.has(run.key)) continue;
    if (run.status === 'ENVIRONMENT_UNAVAILABLE') blocked = true;
    else if (failed(run)) return 'check-failed';
    else if (run.key && run.exitCode === 0) retried.add(run.key);
  }
  if (blocked) return 'check-blocked';
  if (edited >= 0 && latest?.exitCode === 0) return 'check-scope';
}

/** Consume only already-authorized observations from the current scope and input.
 * A successful process exit never certifies that any requested behavior was tested. */
export function observedSignals(input: TurnEvidence): AgentMdSignal[] {
  const { revision, tools, research, observations } = input;
  const signals: AgentMdSignal[] = [];
  const last = observations.at(-1),
    prior = observations.at(-2);
  if (input.resumed) signals.push('resume');
  if (
    prior?.key &&
    prior.key === last?.key &&
    last.name === prior.name &&
    last.revision === prior.revision &&
    failed(last) &&
    failed(prior)
  )
    signals.push('repeat-failure');
  if (last?.name === 'workspace.edit') signals.push('edit-requested');
  if (revision) {
    const edited = observations.findLastIndex(
      (o) =>
        o.name === 'workspace.edit' &&
        o.status === 'OK' &&
        o.nextRevision === revision &&
        o.revision !== revision,
    );
    const execution = executionSignal(observations, revision, edited);
    if (execution) signals.push(execution);
    else if (edited >= 0)
      signals.push(tools.includes('workspace.run') ? 'verify-change' : 'check-blocked');
  }
  if (research?.freshness === 'STALE' || research?.freshness === 'UNAVAILABLE')
    signals.push('research-stale');
  else if (research?.freshness === 'CURRENT' && research.claimReview) {
    const review = research.claimReview;
    if (review.conflicts) signals.push('research-conflict');
    if (review.unassessed || review.limited) signals.push('research-unsupported');
  }
  if (
    input.peerAvailable &&
    (signals.includes('research-conflict') || signals.includes('repeat-failure'))
  )
    signals.push('peer-check');
  return signals;
}

export function receiptObservation(
  name: string,
  status: string,
  raw: unknown,
  key?: string,
): GuidanceObservation {
  const r = raw as {
    revisionHash?: unknown;
    payload?: { kind?: unknown; nextRevisionHash?: unknown; exitCode?: unknown };
  } | null;
  return {
    name,
    status,
    key,
    ...(typeof r?.revisionHash === 'string' ? { revision: r.revisionHash } : {}),
    ...(name === 'workspace.edit' &&
    r?.payload?.kind === 'edit' &&
    typeof r.payload.nextRevisionHash === 'string'
      ? { nextRevision: r.payload.nextRevisionHash }
      : {}),
    ...(name === 'workspace.run' &&
    r?.payload?.kind === 'execution' &&
    typeof r.payload.exitCode === 'number'
      ? { exitCode: r.payload.exitCode }
      : {}),
  };
}
