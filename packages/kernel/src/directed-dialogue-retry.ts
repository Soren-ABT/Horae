import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import {
  DirectedDialogueVersion,
  type BilateralDialogueState,
  type BilateralDialogueMarker,
} from '../../contracts/src/reasoning-dialogue.js';

function correction(error: unknown) {
  if (error instanceof HoraeError && error.code.startsWith('REASONING_'))
    return error.message.slice(0, 256);
  if (error instanceof z.ZodError) {
    const fields = error.issues.map((issue) => {
      const path =
        issue.path
          .slice(0, 6)
          .filter(
            (key) =>
              typeof key === 'number' ||
              (typeof key === 'string' && /^[a-zA-Z][a-zA-Z0-9]*$/.test(key)),
          )
          .join('.') || '最外层';
      if (
        issue.code === 'invalid_type' &&
        issue.expected === 'array' &&
        /^points\.\d+\.conditions$/.test(path)
      )
        return '每条 points 都须填写 conditions 数组。route 在其中列出适用条件，no_gain 在其中列出核查范围，其他观点没有附加条件时填 []';
      if (
        /^points\.\d+\.challenge(?:\.(?:requirement|method|probe|observed|consequence))?$/.test(
          path,
        ) &&
        ['invalid_type', 'invalid_value', 'unrecognized_keys'].includes(issue.code)
      )
        return '反例的 points[].challenge 填一个对象，含 requirement、method、probe、observed、consequence；method 选 BOUNDARY、DERIVATION、SOURCE 或 SCENARIO';
      if (issue.code === 'invalid_type') {
        if (path === 'followUps' && issue.expected === 'array')
          return '保留顶层 followUps 数组，没有后续核查时填 []';
        return path + ' 需要 ' + issue.expected;
      }
      if (issue.code === 'custom' && /^stage\.items\.\d+$/.test(path))
        return (
          path +
          ' 的 ANSWERED 项需要已发布的观点 refs。若此项缺少依据，填 status:"DEFERRED"、refs:[] 和具体 reason'
        );
      if (issue.code === 'unrecognized_keys') {
        if (path === 'proposal' && issue.keys.includes('stage'))
          return 'stage 应放在最外层，与 proposal 并列';
        if (/^points\.\d+$/.test(path) && issue.keys.includes('checkedRequirements'))
          return (
            path +
            ' 省略 checkedRequirements，此字段由系统根据已记录的核查生成。用 addresses 标明自己的观点覆盖哪些要求，核查对方观点时将 requirement 放到对应的 replies[].checks[] 中'
          );
        if (/^replies\.\d+$/.test(path) && issue.keys.includes('sources'))
          return path + ' 的 sources 应放在对应的 checks 条目内';
        if (/^points\.\d+$/.test(path))
          return (
            path +
            ' 有未声明的字段。用 text 写观点，适用条件或 no_gain 的核查范围列入 conditions 数组'
          );
        return path + ' 有未声明的字段';
      }
      if (issue.code === 'invalid_value') return path + ' 的取值超出本轮选项';
      return path + ' 的格式需要更正';
    });
    if (fields.length)
      return (
        '上次提交需要更正：' +
        [...new Set(fields)].slice(0, 5).join('；') +
        '。按本轮示例重新提交完整对象。'
      ).slice(0, 256);
  }
  return '核对本席上一次提交的结构、材料与引用，按本轮的交付要求重新提交。';
}

export function recordDialogueRetry(
  state: BilateralDialogueState,
  marker: BilateralDialogueMarker,
  code: string,
  error: unknown,
) {
  const directed = state.directed;
  if (state.version !== DirectedDialogueVersion || !directed) return;
  const seat = marker.routing ? 'MAIN' : marker.seat;
  const entry = directed.retry?.[seat];
  const prior =
    entry?.generation === marker.generation && entry.topicVersion === directed.topicVersion
      ? entry
      : undefined;
  const hint = correction(error);
  const retry = {
    topicVersion: directed.topicVersion,
    generation: marker.generation,
    attempts: prior ? (prior.attempts ?? 1) + 1 : 1,
    sameCorrectionAttempts:
      prior?.code === code && prior.hint === hint ? (prior.sameCorrectionAttempts ?? 1) + 1 : 1,
    code,
    hint,
  };
  (directed.retry ??= {})[seat] = retry;
  return retry;
}

export function seatCorrection(state: BilateralDialogueState, marker: BilateralDialogueMarker) {
  const directed = state.directed;
  const entry = directed?.retry?.[marker.routing ? 'MAIN' : marker.seat];
  return entry &&
    entry.topicVersion === directed!.topicVersion &&
    entry.generation === marker.generation
    ? { lastAttempt: entry.code, correction: entry.hint }
    : {};
}
