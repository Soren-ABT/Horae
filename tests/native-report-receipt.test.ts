import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/contracts/src/index.js';
import { DirectedDialogueVersions } from '../packages/contracts/src/reasoning-dialogue.js';
import { collectModelEvidence } from '../packages/providers/src/evidence.js';
import { buildNativeConversation } from '../packages/providers/src/native-conversation.js';
import type { ProviderKind } from '../packages/providers/src/types.js';
import {
  NATIVE_REPORT_DELIVERY_FUNCTION,
  nativeReportDeliveryDeclaration,
} from '../packages/kernel/src/native-report-delivery.js';
import { nativeToolProposal } from '../packages/kernel/src/native-tool-proposal.js';
import {
  nativeReportAdvertisement,
  nativeReportReference,
  normalizeNativeReportReceipt,
} from '../packages/kernel/src/native-report-receipt.js';

const identity = { workUnitId: 'check-1', reportArtifactHash: 'b'.repeat(64) };
const report = { ...identity, report: { version: 'reasoning-dialogue-v4' } };
const packet = { dialogueReports: [report] };
const ref = nativeReportReference(packet)!;
const ad = nativeReportAdvertisement(ref);
const disposition = { decision: 'QUALIFIED', refs: ['point-1'], reason: '目前只核对了第一项。' };
const candidate = {
  version: 1,
  kind: 'candidate',
  message: '目前只核对了第一项。',
  dialogueUse: { reportRef: ref, ...disposition },
  frontier: { summary: '部分核查', nextSteps: [], unresolved: ['第二项待核'] },
};
const raw = canonicalJson(candidate);

it('delivers one declared answer and attributes only a matching sealed report', () => {
  const call = {
    id: 'delivery-1',
    providerId: 'delivery-1',
    name: NATIVE_REPORT_DELIVERY_FUNCTION,
    arguments: { message: candidate.message, dialogueUse: candidate.dialogueUse },
  };
  const granted = [NATIVE_REPORT_DELIVERY_FUNCTION, 'agent.delegate'];
  const convert = (current: unknown, calls = [call], advertised = granted) =>
    nativeToolProposal(
      {
        provider: 'anthropic',
        items: [],
        calls,
      },
      canonicalJson(current),
      false,
      advertised,
    );
  expect(nativeReportDeliveryDeclaration(packet)?.parameters).toMatchObject({
    properties: { dialogueUse: { properties: { reportRef: { const: ref } } } },
  });
  expect(convert(packet)).toMatchObject({
    kind: 'candidate',
    message: candidate.message,
    dialogueUse: { ...identity, ...disposition },
  });
  for (const invalid of [
    {},
    { dialogueReports: [report, report] },
    { ...packet, ongoingDiscussion: true },
  ]) {
    expect(nativeReportDeliveryDeclaration(invalid)).toBeUndefined();
    expect(convert(invalid)).toMatchObject({
      kind: 'progress',
      message: expect.stringContaining('NOT_ADVERTISED'),
    });
  }
  expect(convert(packet, [call], [])).toMatchObject({
    kind: 'progress',
    message: expect.stringContaining('NOT_ADVERTISED'),
  });
  const changed = { dialogueReports: [{ ...report, reportArtifactHash: 'c'.repeat(64) }] };
  const unattributed = convert(changed);
  expect(unattributed).toMatchObject({ kind: 'candidate', message: candidate.message });
  expect(unattributed).not.toHaveProperty('dialogueUse');
  expect(nativeReportReference(changed)).not.toBe(ref);
  const rebound = {
    ...call,
    arguments: {
      ...call.arguments,
      dialogueUse: { ...call.arguments.dialogueUse, reportRef: nativeReportReference(changed)! },
    },
  };
  expect(convert(changed, [rebound])).toMatchObject({
    kind: 'candidate',
    message: candidate.message,
    dialogueUse: { ...identity, reportArtifactHash: 'c'.repeat(64), ...disposition },
  });
  const companion = { ...call, id: 'read', providerId: 'read', name: 'agent_delegate' };
  expect(convert(packet, [call, companion])).toMatchObject({
    kind: 'progress',
    message: expect.stringContaining('alone'),
  });
  expect(
    convert(packet, [{ ...call, arguments: { ...call.arguments, message: '字'.repeat(30_000) } }]),
  ).toMatchObject({ kind: 'progress', message: expect.stringContaining('proposal bounds') });
});

function request(provider: ProviderKind, current: unknown = packet, instructions: string = ad) {
  return buildNativeConversation({
    provider,
    instructions,
    exchanges: [],
    prompt: canonicalJson(current),
    maxOutputTokens: 128,
  });
}

it.each<ProviderKind>(['openai', 'anthropic', 'google'])(
  'resolves only the frozen %s system advertisement and current packet, including history cuts',
  (provider) => {
    const expected = canonicalJson({ ...candidate, dialogueUse: { ...disposition, ...identity } });
    const cut = { currentPacket: canonicalJson(packet), retiredHistory: { notes: ['old'] } };
    for (const current of [packet, cut]) {
      const frozen = request(
        provider,
        current,
        'Candidate instructions\n' + ad + '\nUse cited points.',
      );
      const before = canonicalJson(frozen);
      expect(normalizeNativeReportReceipt(frozen, raw)).toBe(expected);
      expect(normalizeNativeReportReceipt(JSON.parse(before), raw)).toBe(expected);
      expect(canonicalJson(frozen)).toBe(before);
    }
    for (const frozen of [
      request(provider, { ...packet, userInstructions: ad }, 'Generic'),
      request(provider, { currentPacket: '{}', retiredHistory: packet }),
      request(provider, packet, 'Example: ' + ad),
      request(provider, packet, nativeReportAdvertisement('R-000000000000')),
      request(provider, packet, ad + '\n' + ad),
    ])
      expect(normalizeNativeReportReceipt(frozen, raw)).toBe(raw);
  },
);

it('derives a stable reference for one identified, supported directed report', () => {
  expect(ref).toMatch(/^R-[a-f0-9]{12}$/);
  for (const version of DirectedDialogueVersions.options)
    expect(nativeReportReference({ dialogueReports: [{ ...report, report: { version } }] })).toBe(
      ref,
    );
  for (const change of [{ workUnitId: 'other' }, { reportArtifactHash: 'c'.repeat(64) }])
    expect(nativeReportReference({ dialogueReports: [{ ...report, ...change }] })).not.toBe(ref);
  for (const invalid of [
    {},
    { dialogueReports: [] },
    { dialogueReports: [report, report] },
    { ...packet, ongoingDiscussion: { turnId: 'still-open' } },
    ...[
      { report: { version: 'reasoning-dialogue-v1' } },
      { report: { version: 'future' } },
      { workUnitId: 'invalid id' },
      { reportArtifactHash: 'a' },
      { report: null },
    ].map((change) => ({ dialogueReports: [{ ...report, ...change }] })),
  ]) {
    expect(nativeReportReference(invalid)).toBeUndefined();
    expect(normalizeNativeReportReceipt(request('anthropic', invalid), raw)).toBe(raw);
  }
});

it('preserves ordinary replies, explicit full identities, mixed identities and incomplete receipts', () => {
  const frozen = request('anthropic');
  const use = candidate.dialogueUse;
  for (const original of [
    '收到。',
    '{"answer":"收到。"}',
    raw.replace('"candidate"', '"tool"'),
    canonicalJson({ ...candidate, frontier: null }),
    ...[
      {},
      { ...disposition, ...identity },
      { ...use, workUnitId: 'check-1' },
      { ...use, reportArtifactHash: 'a'.repeat(64) },
      { ...use, reportRef: 'R-000000000000' },
      { ...use, reason: '' },
      { ...use, decision: 'maybe' },
      { ...use, refs: null },
      { reportRef: ref },
      { ...use, extra: true },
    ].map((dialogueUse) => canonicalJson({ ...candidate, dialogueUse })),
  ])
    expect(normalizeNativeReportReceipt(frozen, original)).toBe(original);
  expect(normalizeNativeReportReceipt({ prompt: ad, maxOutputTokens: 128 }, raw)).toBe(raw);
});

it('retains the model’s explicit disposition, cited scope and outstanding inputs', () => {
  const frozen = request('openai');
  for (const use of [
    { decision: 'SET_ASIDE', refs: [], reason: '只依原件作答。' },
    {
      ...disposition,
      unreviewedInputIds: ['input-1'],
      partialInputIds: ['input-2'],
      partialInputNote: '待补末页',
      stageUse: {
        offerTurnId: 'stage-3',
        scope: 'UNRESOLVED',
        reservationRefs: ['point-1'],
        deferredRequirements: ['q1'],
      },
    },
  ]) {
    const fromModel = canonicalJson({ ...candidate, dialogueUse: { reportRef: ref, ...use } });
    expect(normalizeNativeReportReceipt(frozen, fromModel)).toBe(
      canonicalJson({
        ...candidate,
        dialogueUse: { ...identity, ...use },
      }),
    );
  }
});

it('only complete native text makes a candidate available for normalization', async () => {
  const message = {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: raw }],
  };
  const call = { type: 'function_call', name: 'project_read', call_id: 'call-1', arguments: '{}' };
  const ended = (output: unknown[]) => ({
    type: 'native',
    provider: 'openai',
    raw: {
      type: 'response.completed',
      response: { status: 'completed', output },
    },
  });
  const text = await collectModelEvidence('openai', [ended([message])]);
  expect(text.candidateJson).toBe(raw);
  expect(text.candidateText).toBe(raw);
  for (const frames of [
    [ended([message, call])],
    [ended([message]), { type: 'error', error: { code: 'CONNECTION_LOST' } }],
    [
      { type: 'text', delta: raw },
      { type: 'finish', reason: 'complete' },
    ],
  ])
    expect((await collectModelEvidence('openai', frames)).candidateJson).toBeNull();
});
