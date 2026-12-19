import type { Mode } from '../../contracts/src/index.js';

// These standalone SKILL.md sources ship with the kernel. Resolve one body per request,
// independently of the IEEE resource bundle and without executing skill-supplied code.
const research = 'research-evidence-check';
const coding = 'software-fault-verification';

export const professionalSkills: ReadonlyMap<string, () => string> = new Map([
  [
    research,
    () => `---
name: research-evidence-check
description: Audit a research claim against original evidence and compare experimental conditions.
---
1. Identify the exact claim, population, comparison and uncertainty. Locate the relevant table, passage or measurements in an authorized source. Mark unavailable material explicitly.
2. Record the baseline and candidate conditions separately. Check dataset, split, metric, aggregation, unit and budget. Distinguish development from held-out results. Leave unknown fields unknown.
3. Try a plausible counterexample. With unequal group sizes, check whether equal-group and pooled accuracy reverse the ranking. Recompute only from available counts and identify which checks actually ran.
4. Narrow the conclusion when conditions differ, support is indirect or conflicting, or uncertainty includes no effect. Distinguish the source's claim, your assessment and machine-checked facts. A citation alone establishes no result.
`,
  ],
  [
    coding,
    () => `---
name: software-fault-verification
description: Reproduce a software failure and verify that a repair addresses the original fault.
---
1. Capture the failing input, expected behavior, observed result and environment. Trace the first divergence across the relevant boundary. State what would disprove the suspected cause.
2. Within the user's scope and current permissions, isolate a minimal reproduction or focused failing test before editing. If execution is unavailable, identify the unverified assumption.
3. For a requested fix, change the responsible code path. Preserve unrelated work. Exercise the same case on the changed revision and check a nearby case that should still succeed.
4. Report the observed before and after results, the checks actually run and any gaps. A successful build alone cannot confirm that a behavioral failure is resolved.
`,
  ],
]);

const exclusions = [
  /(?:不要|不用|请勿|无需|禁止|别).{0,12}(?:技能|skill|核[查对实]|校验|查证|验证|修[改复]|排查|复现)/iu,
  /(?:只|仅)(?:需|要)?(?:解释|介绍|翻译|润色|总结|说明|讲解)|拼写错误/iu,
  /\b(?:do not|don['’]t|never|without|no)\s+(?:(?:use|using|run|running|any|a|the)\s+){0,2}(?:skills?|check\w*|verif\w*|fix\w*|edit\w*|reproduc\w*)\b/iu,
  /\b(?:(?:just|only)\s+(?:explain|translate|summarize|polish)|(?:spelling|grammar|grammatical) errors?)\b/iu,
  /\$[a-z][a-z0-9-]*/iu,
];

/** Conservative, turn-local hints. A match only selects guidance, never an action. */
export function suggestedSkill(mode: Mode, question: string): string | undefined {
  // Skip large pasted material entirely. Truncation could hide an explicit opt-out.
  if (!question || question.length > 4096 || (mode !== 'research' && mode !== 'coding')) return;
  const text = question
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/gu, ' ')
    .replace(/^[ \t]*>.*$|`[^`\n]+`/gmu, ' ');
  if (exclusions.some((pattern) => pattern.test(text))) return;
  if (mode === 'research') {
    const audit =
      /核[对实查验]|查证|验证|复核|复算|对比|比较|是否支持|可比吗|\b(?:audit|verify|check|compare|validate|recalculate|supports?|comparable)\b/iu;
    const evidence =
      /证据|文献|论文|原文|引[文用]|来源|主张|论断|结论|实验|指标|准确率|基线|\b(?:evidence|papers?|citations?|references?|claims?|sources?|results?|experiments?|metrics?|accuracy|baselines?)\b/iu;
    if (audit.test(text) && evidence.test(text)) return research;
  } else {
    const investigate =
      /复现|定位|排查|修[复正好]|解决|调试|验证|\b(?:debug|diagnose|trace|reproduce|fix|patch|investigate|verify)\b/iu;
    const failure =
      /报错|错误|崩溃|闪退|故障|异常|失败|回归|卡死|死锁|泄漏|缺陷|\b(?:bugs?|errors?|crash(?:es)?|fail(?:s|ed|ing|ures?)?|regressions?|deadlocks?|timeouts?|exceptions?|leaks?)\b/iu;
    if (investigate.test(text) && failure.test(text)) return coding;
  }
}
