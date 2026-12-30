import type { Question } from '../../contracts/src/user-task.js';

// A claim can trigger a lookup, never certify execution. Work in UTF-16
// offsets throughout. Quoted material and executable examples are opaque.
const mask = (s: string) => '\ufffc'.repeat(s.length);

function maskExamples(line: string) {
  // A code span closes only on the same length of backtick run. Index the
  // next compatible delimiter once so even an unmatched run is inexpensive.
  if (line.includes('\x60')) {
    const runs = [...line.matchAll(/\x60+/gu)];
    const next = new Map<number, number>();
    const end = new Map<number, number>();
    for (const { index, 0: token } of runs.toReversed()) {
      const close = next.get(token.length);
      if (close !== undefined) end.set(index, close);
      next.set(token.length, index + token.length);
    }
    let out = '',
      cursor = 0;
    for (const { index } of runs) {
      const close = end.get(index);
      if (index < cursor || close === undefined) continue;
      const span = line.slice(index, close);
      out += line.slice(cursor, index) + (commandSpan.test(span) ? commandMask(span) : mask(span));
      cursor = close;
    }
    line = out + line.slice(cursor);
  }
  return line
    .replace(/(?:https?:\/\/|www\.)[^\s<>]+|\[[^\[\]\n]*\](?:\([^()\n]*\)|\[[^\[\]\n]*\])/giu, mask)
    .replace(
      /"(?:\\.|[^"\\])*"|(?<![\w])'(?:\\.|[^'\\])*'(?![\w])|“[^“”]*”|‘[^‘’]*’|「[^「」]*」|『[^『』]*』/gu,
      mask,
    );
}

// Only qualify an assertion outside a code example. Preserve the exact
// spelling of a command if its surrounding prose reports an outcome.
const commandPattern =
  /\b(?:(?:npm|pnpm|bun|yarn)(?: run)? (?:tests?|checks?)(?::[\w-]+)?|(?:go|cargo|dotnet|make|gradle|mvn) test|(?:python(?:3)? -m )?pytest|(?:npx )?(?:vitest|jest))\b/iu;
const commandSpan = new RegExp(
  '^\\x60+' + commandPattern.source + '(?:[ \\t]+[^\\x60<>;&|]*)?\\x60+$',
  'iu',
);
const commandMask = (s: string) => mask(s.slice(1)) + '\ufffa';

function normalize(line: string) {
  const masked = maskExamples(line.replace(/\ufffa/gu, '\ufffc'));
  return masked
    .replace(
      /\b(?:(?:npm|pnpm|bun|yarn)(?: run)? (?:tests?|checks?)(?::[\w-]+)?|(?:go|cargo|dotnet|make|gradle|mvn) test)\b/giu,
      commandMask,
    )
    .replace(/\*+|_+/gu, (s, i) =>
      /\w/u.test(masked[i - 1] ?? '') && /\w/u.test(masked[i + s.length] ?? '')
        ? s
        : ' '.repeat(s.length),
    );
}

// Match only the asserted result. Details before/after it, failure counts,
// other table cells, links and filenames must remain available to the user.
const assertions = new RegExp(
  [
    /(?:\b(?:test suites?|test cases?|tests?|checks?|specs?|pytest|vitest|jest)\b|(?<=\ufffa))\s*(?:[:：–—-]\s*)?(?:(?:all|are|is|have|has|were|was|now|already|fully|both|did)\s+){0,3}(?:pass(?:ed|es|ing)?|green|successful|succeeded|ok|(?:ran|completed) successfully)\b/,
    /\bpassed\s+(?:(?:all|the|our|both|public|unit|integration|automated|local|regression|\d+)\s+){0,5}(?:test cases?|tests?|checks?|specs?)\b/,
    /\bran\s+(?:[\w-]+\s+){0,4}(?:tests?|checks?|specs?)\s+(?:successfully|and\s+(?:they\s+)?(?:all\s+)?passed)\b/,
    /\bno\s+(?:tests?|specs?|checks?)\s+failed\b/,
    /\b\d+(?:\s*\/\s*\d+)?\s+passed\b/,
    /(?:测试|单测|用例|检查|(?<=\ufffa))(?:结果)?[：:\s0-9/]*(?:(?:已经?|现已|目前|均|全部|都|全都|完全|悉数|全数|成功|顺利|全)[ \t]*){0,5}(?:通过|成功|全绿|跑通|(?:全部?|都|均)过)了?/,
    /通过了?(?:所有|全部|\d+\s*[项个]?)?(?:公开|单元|集成|回归|自动化|本地)?(?:测试|单测|用例)/,
  ]
    .map((r) => r.source)
    .join('|'),
  'giu',
);

const modifiers =
  /(?:\b(?:the|all|both|each|every|our|full|entire|my|new|public|unit|local|integration|smoke|regression|automated|e2e|functional|focused|existing|one|two|three|four|five|six|seven|eight|nine|ten|out|of|\d+)\s+(?:(?:and|&)\s+)?){1,8}$|(?:(?:当前的?|全套|全部|所有|现有的?|已经?|均已|本地|单元|公开|自动化|集成|回归|测试[和与及]|\d+\s*[项个条])\s*){1,8}$/iu;
const attribution =
  /\b(?:i|we)\s+(?:(?:can|have|also|just)\s+){0,2}(?:confirm(?:ed)?|verif(?:y|ied)|report(?:ed)?)\s+(?:that\s+)?$|我(?:们)?(?:可以|已|已经)?(?:确认|验证了?)$/iu;

function assertionLead(before: string, hit: string) {
  const detail = modifiers.exec(before)?.[0] ?? '';
  const prior = before.slice(0, before.length - detail.length);
  const speaker =
    attribution.exec(prior)?.[0] ??
    (/^(?:passed|ran)\b/iu.test(hit) ? /\b(?:i|we)\s+$/iu.exec(prior)?.[0] : undefined);
  return (speaker ?? '') + detail;
}

const conditional =
  /(?:\b(?:if|unless|when|assuming|suppose|provided)\b|如果|假设|若|只有|假如|要是)[^.!?。！？；;|]*[,，]\s*$/iu;
const question =
  /\b(?:if|unless|whether|assuming|when|should|might|would|could|expect|expecting|hope|need|want|ensure|verify|confirm|check that|make sure|must|require|until|once|provided|suppose)\b|如果|假设|若|只有|等到|待|当(?!前)|希望|需要|必须|确保|保证|请检查|能否|是否|尚待/iu;
const negative =
  /\b(?:not|never|cannot|unable|false|no evidence|no proof|unsure|uncertain|without|[a-z]+n['’]t)\b|未|没|不能|并无|并非|不是|尚无|无法|不(?:会|能|可|要|一定|敢|确定|保证)?/iu;
const example =
  /\b(?:example|sample|literal|hypothetical|log says|log reports|example output)\b|示例|例句|假如|举例|例如|比方|教程|样例/iu;
const zero =
  /\b(?:zero|0)(?:\s*\/\s*\d+)?\s+(?:[\w-]+\s+){0,3}(?:tests?|specs?|checks?|passed)\b|(?<![\d/])(?:0|零)(?:\s*\/\s*\d+)?\s*(?:项|个|条)?\s*(?:测试|单测|用例|检查|通过)/iu;

function caveat(before: string, hit: string, after: string, lead: string) {
  // Keep an earlier quotation or contrast from excusing a later assertion.
  const context = before + hit;
  before = before
    .slice(0, before.length - lead.length)
    .split(/\b(?:but|however|and|yet)\b|\ufffc[ \t]+then\b|然后|但是|不过|然而|且|同时/iu)
    .at(-1)!;
  if (question.test(before) || negative.test(before) || example.test(before) || zero.test(context))
    return true;
  if (/\bno\s+(?:[\w-]+\s+){0,3}$/iu.test(before)) return true;
  // "Pass rate" is a metric, and a successful start is not a test verdict.
  if (/\bpass$/iu.test(hit) && /^\s+rates?\b/iu.test(after)) return true;
  if (/(?:通过|成功)$/u.test(hit) && /^\s*率/u.test(after)) return true;
  if (/成功$/u.test(hit) && /^\s*(?!但|仍|并|且|而|却|后|即|才|也|再|了)\p{L}/u.test(after))
    return true;
  if (
    /通过$/u.test(hit) &&
    /^\s*(?:API\b|网络|调用|代理|参数|接口|命令|脚本|文件|环境变量)/iu.test(after)
  )
    return true;
  if (
    /^[^.!。！]*[?？]$/u.test(after) ||
    /^\s*(?:if\b|unless\b|when\b|provided\b|would\b|could\b|in the sample\b|后|才|才能|时|的话|与否|之前|之前再|再说)/iu.test(
      after,
    )
  )
    return true;
  // "Pass the output to ..." and "通过测试来..." are descriptions of a method.
  if (
    /\bpass(?:es|ed)?$/iu.test(hit) &&
    /^\s+(?:(?:the|an?|its|their|this|that|you|by reference)\b|(?:[\w-]+|\ufffc+)\s+(?:to|into|through)\b)/iu.test(
      after,
    )
  )
    return true;
  if (
    /^通过/u.test(hit) &&
    /^(?:数据|用例|来|发现|可以|能够|验证|判断|确定|证明|检查|定位|覆盖|找出|检测|评估|模拟|复现|去)/u.test(
      after,
    )
  )
    return true;
  if (/^\d/u.test(hit) && !hit.includes('/')) {
    // A stand-alone runner count or a labelled result, never an arbitrary
    // number followed by a verb such as "the year 2020 passed quickly".
    if (
      before.trim() &&
      !/\b(?:tests?|suites?|checks?|specs?|pytest|vitest|jest|results?)\s*[:：-]?\s*$/iu.test(
        before,
      )
    )
      return true;
    if (/^\s+\p{L}/u.test(after) && !/^\s+(?:in|out of|and)\b/iu.test(after)) return true;
  }
  return false;
}

// Never cite the current head as evidence for a different revision.
// Keep the explicit historical qualifier in the surrounding text.
function historicResult(hit: string, before: string, after: string) {
  if (!/\bpassed$/iu.test(hit)) return;
  if (
    /\b(?:on|for|at) (?:(?:the|an?) )?(?:previous|earlier|old|prior) (?:revision|commit|build|version),\s*$/iu.test(
      before,
    )
  )
    return 'earlier';
  const tail =
    /^\s+(?:(yesterday)\s+)?(?:on|for|at) (?:(?:the|an?) )?(?:previous|earlier|old|prior) (?:revision|commit|build|version)\b/iu.exec(
      after,
    );
  if (tail) return tail[1] ? 'yesterday' : 'on';
}
type Notice = (zh: boolean, history?: ReturnType<typeof historicResult>) => string;
type Limit = (span: string, replacement: string, zh: boolean) => string;
function qualifyLine(line: string, notice: Notice, limit: Limit, visibleFrom = 0) {
  const normalized = normalize(line);
  let out = '',
    cursor = visibleFrom;
  for (const clause of normalized.matchAll(/[^!?。！？;；,，|\r\n.]+[.!?。！？]?/gu)) {
    const raw = clause[0];
    for (const match of raw.matchAll(assertions)) {
      const first = match.index,
        last = first + match[0].length;
      const before = raw.slice(Math.max(0, first - 160), first);
      const after = raw.slice(last, last + 128);
      const lead = assertionLead(before, match[0]);
      if (
        caveat(before, match[0], after, lead) ||
        /^\s*[,，]\s*(?:对吗|对吧|是吗|是吧|没错吧|right|correct)\s*[?？]/iu.test(
          normalized.slice(clause.index + last, clause.index + last + 32),
        ) ||
        conditional.test(normalized.slice(Math.max(0, clause.index - 192), clause.index))
      )
        continue;
      let start = clause.index + first - lead.length;
      let end = clause.index + last;
      // A completed assertion in a previous public segment must never
      // cause a lookup or rewrite a later period, space or Markdown suffix.
      if (end <= visibleFrom) continue;
      const zh = /[\u3400-\u9fff]/u.test(match[0]);
      // Retain surrounding Markdown structure, and consume emphasis only
      // when it encloses the claim. Preserve trailing examples after a colon.
      const rawHit = line.slice(start, end);
      const prefix = /(?:\*{1,3}|_{1,3})$/u.exec(line.slice(Math.max(0, start - 3), start))?.[0];
      const suffix = /^([.!。！]?)(\*{1,3}|_{1,3})/u.exec(line.slice(end, end + 4));
      if (prefix && (prefix === suffix?.[2] || rawHit.includes(prefix))) start -= prefix.length;
      if (suffix && (prefix === suffix[2] || rawHit.includes(suffix[2]!))) end += suffix[0].length;
      const check = /(?:✅|✔|✓|☑)\ufe0f?[ \t]*$/u.exec(
        line.slice(Math.max(cursor, start - 16), start),
      )?.[0];
      if (check) start -= check.length;
      const rest = line.slice(end, end + 128);
      end +=
        /^(?:[ \t]+by construction)?(?:[ \t]*(?:[:：][ \t]*\d+\s*\/\s*\d+|[（(]\s*\d+\s*\/\s*\d+\s*[)）]))?(?:[ \t]*(?:✅|✔|✓|☑)\ufe0f?)?(?:[.!。！:：](?!\d)|,(?=\s*\d+\s+total\b))?/iu.exec(
          rest,
        )![0].length;
      start = Math.max(start, visibleFrom);
      const left = line.slice(Math.max(cursor, start - 16), start);
      const join = /(?:\s+(?:and|but|so|yet|while)\s+|[ \t]*(?:并且|且|并|同时)[ \t]*)$/iu.exec(
        left,
      )?.[0];
      if (start < cursor) continue;
      const history = historicResult(
        match[0],
        normalized.slice(Math.max(0, clause.index - 80), clause.index),
        after,
      );
      let replacement = (before.endsWith('\ufffa') ? ' — ' : '') + notice(zh, history);
      if (join) {
        start -= join.length;
        replacement = (zh ? '。' : '. ') + replacement;
      }
      if (
        /^(?:[,;，；]|[ \t]+(?:and|but|while|despite|although)\b|但|而|仍)/iu.test(
          line.slice(end, end + 24),
        )
      )
        replacement = replacement.slice(0, -1);
      out +=
        line.slice(cursor, start).replace(/^(\s*[-*+]\s+)\[[xX]\](\s*)$/u, '$1[ ]$2') +
        limit(line.slice(start, end), replacement, zh);
      cursor = end;
    }
  }
  return out + line.slice(cursor);
}

/** Rewrite narrative spans only. Keep exact line endings and quoted text,
 * including an unclosed fence in a partial reply. Messages are byte limited,
 * whereas the structured checkpoint and goal fields have UTF-16 limits. */
export function qualifyNarrative(
  text: string,
  notice: Notice,
  maximum = Infinity,
  measure: (value: string) => number = Buffer.byteLength,
  previous = '',
) {
  let fence = '';
  // Reserve all surrounding prose before spending any room on
  // notices. A large or very dense response must not lose its other details.
  let room: number | undefined;
  const limit: Limit = (span, replacement, zh) => {
    room ??= Math.max(0, maximum - measure(text));
    room += measure(span);
    if (measure(replacement) > room) replacement = zh ? '待核。' : 'Unknown.';
    if (measure(replacement) > room) replacement = room >= 3 ? '[?]' : '?';
    room -= measure(replacement);
    return replacement;
  };
  // Recover Markdown state from verified public segments. Only the open
  // line can contribute words to a claim, and only new bytes are charged.
  const history = previous.split('\n');
  const tail = history.pop()!;
  const protectedLine = (line: string) => {
    if (fence) {
      if (line.trimStart().startsWith(fence) && /^ {0,3}(?:\x60+|~+)[\s]*$/u.test(line)) fence = '';
      return true;
    }
    const marker = /^ {0,3}(\x60{3,}|~{3,})/u.exec(line)?.[1];
    if (marker) {
      fence = marker;
      return true;
    }
    return /^(?:\s*>| {4}|\t)/u.test(line);
  };
  for (const line of history) protectedLine(line);
  return text
    .split('\n')
    .map((part, i) => {
      const line = i === 0 ? tail + part : part;
      if (protectedLine(line)) return part;
      return qualifyLine(line, notice, limit, i === 0 ? tail.length : 0);
    })
    .join('\n');
}

// These labels can become the user's own reply. Keep them byte-for-byte and
// qualify the card separately, including older persisted questions.
export function unverifiedQuestion(question: Question) {
  const contains = (text: string) => {
    let claim = false;
    qualifyNarrative(text, () => {
      claim = true;
      return '';
    });
    return claim;
  };
  return (
    contains(question.prompt) ||
    question.options.some(
      (option) => contains(option.label) || (!!option.description && contains(option.description)),
    )
  );
}
