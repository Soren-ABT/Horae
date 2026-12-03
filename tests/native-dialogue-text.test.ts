import { expect, it } from 'vitest';
import { AssistantPreview } from '../packages/control/src/assistant-preview.js';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';
import { nativeDialogueDeclaration } from '../packages/kernel/src/native-dialogue-control.js';
import { attributionAwarePreview } from '../packages/kernel/src/native-dialogue-attribution-preview.js';
import { noRecordedSeats } from '../packages/kernel/src/native-dialogue-attribution.js';
import {
  dialogueAwarePreview,
  mixedDialogueAnnouncement,
  offeredDialogueTextGuard,
} from '../packages/kernel/src/native-dialogue-text.js';
import { replayIntent } from './helpers/discussion-replay.js';

const premise = 'a'.repeat(64);
const request = {
  version: 1,
  kind: 'request_reasoning',
  message: 'Compare both times.',
  frontier: { summary: 'The two slots overlap.', nextSteps: [], unresolved: [] },
  requestReasoning: {
    question: 'Which time slot is acceptable?',
    reason: 'One slot overlaps another booking.',
    premiseVersion: premise,
    dialogue: {
      purpose: 'EXPLORE',
      dependsOnResult: true,
      intent: replayIntent('EXPLORE'),
      alternatives: ['Book the earlier slot', 'Reschedule the later slot'],
    },
  },
};
const offer = {
  consumer: { scopeId: 'root', epoch: 1, premiseVersion: premise },
  policyRevision: 1,
};
const packet = {
  rootAuthority: { goal: 'Compare the times and say which one to use.' },
  dialogueRequest: offer,
  messages: [
    {
      role: 'user',
      currentVersion: true,
      text: 'Please ask both assistants to compare the time slots.',
    },
  ],
};
function published(current: unknown, system: string, fn = false) {
  return buildNativeConversation({
    provider: 'anthropic',
    prompt: JSON.stringify(current),
    instructions: system,
    maxOutputTokens: 500,
    exchanges: [],
    ...(fn ? { tools: [nativeDialogueDeclaration] } : {}),
  });
}
const legacy = JSON.stringify(request);
const mixed = '时间有重合。\n\n我先发起双席讨论。\n\n' + legacy;

function attributionPreview(
  text = '请让两位助手独立核对，并告诉我结果。',
  system = noRecordedSeats,
) {
  const issued = published(
    {
      ...packet,
      mode: 'general',
      rootAuthority: { goal: text },
      messages: [{ role: 'user', currentVersion: true, text }],
    },
    system,
    true,
  );
  const preview = new AssistantPreview('attribution');
  const observe = attributionAwarePreview(
    issued,
    dialogueAwarePreview(issued, (event, sequence) => preview.observe(event, sequence)),
  );
  let sequence = 0;
  return {
    text: (delta: string) => observe({ type: 'text', delta }, ++sequence),
    finish: () => observe({ type: 'finish', reason: 'complete' }, ++sequence),
    visible: () => preview.read({})?.text ?? '',
  };
}

it.each([
  '两位助手分别判断后，建议',
  '经两位助手独立核对，结果一致',
  '（用户点名要求两位助手独立核对，我发起双席讨论。）',
  '经过两名助手各自复核，结论相同。',
  '我刚启动了双助手讨论。',
])('holds the unissued attribution %s across every stream split', (lead) => {
  for (let split = 0; split <= lead.length; split++) {
    const preview = attributionPreview();
    const prior = '当前两张表相差三项。\n\n';
    preview.text(prior);
    expect(preview.visible()).toBe(prior);
    preview.text('  ' + lead.slice(0, split));
    expect(preview.visible()).toBe(prior);
    preview.text(lead.slice(split) + '请核对明细。');
    expect(preview.visible()).toBe(prior);
    preview.finish();
    expect(preview.visible()).toBe(prior);
  }
});

it('streams ordinary prose and releases a partial match as soon as the text takes another course', () => {
  const preview = attributionPreview();
  preview.text('账面差额是');
  expect(preview.visible()).toBe('账面差额是');
  preview.text('三张。\n两位助手分别');
  expect(preview.visible()).toBe('账面差额是三张。\n');
  preview.text('在下午到场。');
  expect(preview.visible()).toBe('账面差额是三张。\n两位助手分别在下午到场。');
  const other = attributionPreview('麻烦安排两名助手各自复核两张排班表。');
  other.text('我');
  expect(other.visible()).toBe('');
  other.text('核');
  expect(other.visible()).toBe('我核');
});

it('keeps historical discussion, requested quotes, and later quote context visible verbatim', () => {
  const line = '两位助手分别判断后，建议采用早班。';
  for (const preview of [
    attributionPreview(undefined, '此前已有双席讨论。'),
    attributionPreview('请把原话逐字转发给我。'),
  ]) {
    preview.text(line);
    expect(preview.visible()).toBe(line);
  }
  const quoted = attributionPreview();
  quoted.text('“' + line + '”');
  expect(quoted.visible()).toBe('“' + line + '”');
  const explained = attributionPreview();
  explained.text(line);
  explained.text('\n这句话是对方的原话。');
  explained.finish();
  expect(explained.visible()).toBe(line + '\n这句话是对方的原话。');
});
it('requires an offer plus an actual system declaration, and preserves material requested for display', () => {
  expect(offeredDialogueTextGuard(published(packet, legacy))).toBe(premise);
  expect(offeredDialogueTextGuard(published(packet, '', true))).toBe(premise);
  expect(offeredDialogueTextGuard(published(packet, ''))).toBeUndefined();
  expect(
    offeredDialogueTextGuard(published({ ...packet, dialogueRequest: undefined }, legacy, true)),
  ).toBeUndefined();
  expect(
    offeredDialogueTextGuard(
      published(
        {
          ...packet,
          dialogueRequest: { ...offer, consumer: { ...offer.consumer, scopeId: 'child' } },
        },
        legacy,
      ),
    ),
  ).toBeUndefined();
  for (const text of [
    '请逐字展示原文。',
    'Show this JSON example and explain the protocol.',
    'Quote the dialogue transcript.',
    legacy,
  ]) {
    expect(
      offeredDialogueTextGuard(
        published(
          { ...packet, messages: [{ role: 'user', currentVersion: true, text }] },
          legacy,
          true,
        ),
      ),
    ).toBeUndefined();
  }
});
it('quarantines only a declared action followed by a complete matching control object', () => {
  expect(mixedDialogueAnnouncement(mixed, premise)).toBe(true);
  expect(mixedDialogueAnnouncement('I will ask both assistants.\n' + legacy, premise)).toBe(true);
  for (const normal of [
    'Here is the data.\n' + legacy,
    'She said “I will ask both assistants.”\n' + legacy,
    '> I will ask both assistants.\n' + legacy,
    'For example: I will ask both assistants.\n' + legacy,
    'I will ask both assistants.\n' + JSON.stringify({ ...request, version: 2 }),
    'I will ask both assistants.\n' +
      JSON.stringify({ kind: 'request_reasoning', premiseVersion: premise }),
    mixed.replace(premise, 'c'.repeat(64)),
    mixed + '\nThis is a quoted output.',
    mixed.replace('\n\n{', '\n\n\x60\x60\x60json\n{') + '\n\x60\x60\x60',
  ])
    expect(mixedDialogueAnnouncement(normal, premise)).toBe(false);
});
it('streams ordinary text immediately and withholds split Chinese and English control announcements before any protocol bytes', () => {
  for (const claim of ['我先发起双席讨论。', 'I will ask both assistants.']) {
    const preview = new AssistantPreview('op');
    const observe = dialogueAwarePreview(published(packet, legacy), (e, n) =>
      preview.observe(e, n),
    );
    const prefix = 'Two records match. ';
    observe({ type: 'text', delta: prefix }, 1);
    expect(preview.read({})?.text).toBe(prefix);
    for (const [i, c] of [...(claim + '\n' + legacy)].entries()) {
      observe({ type: 'text', delta: c }, i + 2);
      expect(preview.read({})?.text).toBe(prefix);
    }
    observe({ type: 'finish', reason: 'complete' }, 5000);
    expect(preview.read({})?.text).toBe(prefix);
  }
  const output = new AssistantPreview('op');
  const observe = dialogueAwarePreview(published(packet, legacy), (e, n) => output.observe(e, n));
  observe({ type: 'text', delta: '我先' }, 1);
  observe({ type: 'text', delta: '核对，差额是 12 张。' }, 2);
  expect(output.read({})?.text).toBe('我先核对，差额是 12 张。');
});
