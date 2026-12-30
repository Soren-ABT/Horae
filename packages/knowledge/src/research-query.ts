// A question may contain English technical terms, a Chinese description, or both.
// Avoid changing short, literal lookups. Every scored term must occur in the source.
const filler = new Set(
  (
    'a an the to be on for or and of in by as at up from if than that with this into was is ' +
    'are my do does did has have how when where why what which can should i we it its ' +
    'could would will there their who me these those you our your them they may one ' +
    '如何 什么 怎么 能不 不能 能否 可以 是否 有没有 有没 没有 哪篇 研究 论文 相关 ' +
    '哪些 哪种 有什 时候 这种 这个 以上 还有 以及 想要 想找 方法 其中 进行 采用'
  ).split(' '),
);

/** Preserve literal lookups and single characters. Generic question words have
 * little retrieval value only when the question already has a lexical anchor. */
export function fieldTerms(terms: string[]) {
  if (terms.length < 2) return terms;
  const content = terms.filter((term) => !filler.has(term));
  return content.length ? content : terms;
}

// Bidirectional, low-weight vocabulary for common research concepts. These are
// secondary matches, never replacements for literal names or identifiers.
const concepts: readonly [string, string][] = [
  ['模型', 'model'],
  ['语言', 'language'],
  ['训练', 'training'],
  ['推理', 'reasoning'],
  ['参数', 'parameters'],
  ['数据', 'data'],
  ['样本', 'samples'],
  ['分类', 'classification'],
  ['信号', 'signal'],
  ['噪声', 'noise'],
  ['图像', 'image'],
  ['视觉', 'visual'],
  ['任务', 'task'],
  ['学习', 'learning'],
  ['网络', 'network'],
  ['架构', 'architecture'],
  ['性能', 'performance'],
  ['评估', 'evaluation'],
  ['实验', 'experiments'],
  ['基线', 'baseline'],
  ['对比', 'comparison'],
  ['准确', 'accuracy'],
  ['观察', 'observation'],
  ['误差', 'error'],
  ['计算', 'compute'],
  ['效率', 'efficiency'],
  ['成本', 'cost'],
  ['预算', 'budget'],
  ['工具', 'tools'],
  ['调用', 'calls'],
  ['代码', 'code'],
  ['执行', 'execution'],
  ['搜索', 'search'],
  ['检索', 'retrieval'],
  ['记忆', 'memory'],
  ['历史', 'history'],
  ['上下文', 'context'],
  ['文档', 'document'],
  ['压缩', 'compression'],
  ['摘要', 'summary'],
  ['提示', 'prompt'],
  ['窗口', 'window'],
  ['并行', 'parallel'],
  ['协作', 'collaboration'],
  ['代理', 'agent'],
  ['环境', 'environment'],
  ['能力', 'capability'],
  ['规划', 'planning'],
];

export function researchQuestion(query: string, original: string[]) {
  if (original.length < 4) return;
  const literal = original.filter((term) => !filler.has(term) && !/^\p{Script=Han}$/u.test(term));
  if (literal.length < 2) return;
  const weights = new Map(literal.map((term) => [term, 1]));
  // An acronym or symbol in a longer question is usually a constraint.
  for (const match of query.matchAll(/[A-Za-z][A-Za-z0-9_]+/g)) {
    const term = match[0].toLowerCase();
    if (weights.has(term) && /[A-Z0-9]/.test(match[0].slice(1))) weights.set(term, 1.6);
  }
  function expand(term: string) {
    if (weights.size < 64 && !weights.has(term)) weights.set(term, 0.6);
  }
  for (const [zh, en] of concepts) {
    if (query.includes(zh)) expand(en);
    if (literal.includes(en) && zh.length === 2) expand(zh);
  }
  const terms = Array.from(weights.keys());
  const factors = Array.from(weights.values());
  const pairs =
    query.toLowerCase().match(/[\p{Script=Han}]{3,}|[a-z0-9_]+(?: [a-z0-9_]+)+/gu) ?? [];
  const phrases = new Set<string>();
  for (const pair of pairs) {
    if (pair.includes(' ')) {
      const parts = pair.split(' ');
      for (let i = 1; i < parts.length; i++)
        if (weights.has(parts[i - 1]!) && weights.has(parts[i]!))
          phrases.add(parts[i - 1] + ' ' + parts[i]);
    } else {
      for (let i = 0; i + 3 <= pair.length; i++) {
        const part = pair.slice(i, i + 3);
        if (weights.has(part.slice(0, 2)) && weights.has(part.slice(1))) phrases.add(part);
      }
    }
  }
  return { terms, factors, phrases, literalCount: literal.length };
}

// Prefer the opening lines of an article to incidental mentions in a bibliography.
export function questionScore(
  question: NonNullable<ReturnType<typeof researchQuestion>>,
  tf: number[],
  lower: string,
  first: boolean,
) {
  const heading = first ? lower.slice(0, 180) : '';
  let head = 0,
    matched = 0;
  for (let i = 0; i < tf.length; i++) {
    if (!tf[i]) continue;
    if (i < question.literalCount) matched++;
    if (heading && heading.includes(question.terms[i]!)) head += question.factors[i]!;
  }
  let phrases = 0;
  for (const phrase of question.phrases) if (lower.includes(phrase)) phrases++;
  return (1 + Math.min(0.9, head * 0.24) + Math.min(0.8, phrases * 0.24)) * (matched ? 1 : 0.5);
}

/** Choose the highest-coverage excerpt. An early occurrence of a common term may be unrelated. */
export function questionExcerpt(
  lower: string,
  terms: string[],
  frequencies: number[],
  weights: number[],
) {
  let best = -1;
  let start = 0;
  for (let offset = 0; offset < lower.length; offset += 256) {
    const window = lower.slice(offset, offset + 512);
    let score = 0;
    for (let i = 0; i < terms.length; i++)
      if (frequencies[i] && window.includes(terms[i]!)) score += weights[i]!;
    if (score > best) {
      best = score;
      start = offset;
    }
    if (offset + 512 >= lower.length) break;
  }
  return start;
}
