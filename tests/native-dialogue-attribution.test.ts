import { expect, it } from 'vitest';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';
import { nativeDialogueDeclaration } from '../packages/kernel/src/native-dialogue-control.js';
import { attributionRequest } from '../packages/kernel/src/native-dialogue-attribution.js';
import {
  attributionLinePrefix,
  claimsDialogueParticipation,
  requestsAction,
} from '../packages/kernel/src/native-participation-phrasing.js';

const ask = '麻烦安排两名助手各自复核这两段排程，重点看共享工位。';
const completed = '经过两名助手各自复核，结论相同，两个时段可以错开。';
const start = '我刚启动了双助手讨论。';
const offer = {
  consumer: { scopeId: 'root', epoch: 2, premiseVersion: '7'.repeat(64) },
  policyRevision: 3,
};
function request(question: string, extra: Record<string, unknown> = {}, history: string[] = []) {
  return buildNativeConversation({
    provider: 'anthropic',
    instructions: 'Check the work.',
    maxOutputTokens: 128,
    exchanges: [],
    control: nativeDialogueDeclaration,
    prompt: JSON.stringify({
      mode: 'general',
      dialogueRequest: offer,
      rootAuthority: { goal: '检查排程。' },
      messages: [
        ...history.map((text) => ({ role: 'user', text, currentVersion: false })),
        { role: 'user', text: question, currentVersion: true },
      ],
      ...extra,
    }),
  });
}
it('distinguishes actual requested participation from a document, translation or quoted action', () => {
  expect(attributionRequest(request(ask))).toBe(true);
  for (const question of [
    '对比两个观点，重点看共享工位。',
    '我听说此前两名助手各自复核过排程，帮我理解他们的分歧。',
    '请把下面的话译成中文。' + ask,
    '请帮我给同事拟一封邮件。' + ask,
    '请分析代码和 JSON 示例。' + ask,
    '她的原话是：“' + ask + '”',
    '如果能安排两名助手各自复核，是否更快？',
  ])
    expect(attributionRequest(request(question)), question).toBe(false);
  expect(attributionRequest(request(ask, {}, ['上次两席给出了时间建议。']))).toBe(false);
  expect(attributionRequest(request(ask, { dialogueRequest: undefined }))).toBe(false);
  expect(attributionRequest(request(ask, { dialogueReports: [{}] }))).toBe(false);
  expect(attributionRequest(request(ask, { mode: 'research' }))).toBe(false);
  expect(attributionRequest(request(ask, { ongoingDiscussion: '排程' }))).toBe(false);
  expect(requestsAction('请两位助手分别判断能否共用。')).toBe(true);
});
it('recognizes completed action at a paragraph boundary while preserving individual answers, history and open questions', () => {
  for (const claim of [completed, start, '我的判断如下。\n\n两席各自评估后，建议先核实库存。'])
    expect(claimsDialogueParticipation(claim)).toBe(true);
  for (const ordinary of [
    '我核对了两个时段，可以错开。',
    '先核对再定，两个方案各有代价。',
    '若两位助手分别判断后，建议不一致，就再议。',
    '两位助手分别判断后，再告诉我能否共用。',
    '经两位助手独立核对，结果一致吗？',
    '先查共享工位；此前两席各自评估过这一问题。',
    '原文如下：\n' + completed,
    '> ' + completed,
    '“' + completed + '”',
    '```\n' + start + '\n```',
    '同事说：\n\n' + start,
    '我将发起双席讨论。',
    '请让我发起双席讨论。',
  ])
    expect(claimsDialogueParticipation(ordinary), ordinary).toBe(false);
  expect(attributionLinePrefix('我核')).toBe('plain');
  expect(attributionLinePrefix('经过两名助')).toBe('possible');
});
