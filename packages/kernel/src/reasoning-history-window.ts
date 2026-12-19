import { createHash } from 'node:crypto';
import { z } from 'zod';
import { HoraeError } from '../../contracts/src/index.js';
import {
  IdentifierSchema as Id,
  Sha256HexSchema as Hash,
} from '../../contracts/src/protocol-primitives.js';
import type { ReasoningWorkUnit } from '../../contracts/src/reasoning-assist.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import type { UserReasoningContext } from './context-source-schema.js';
import { userHistoryExcerpts } from './context-user-window.js';
import { MAX_USER_CONTEXT_BYTES } from './user-context-types.js';

const instruction =
  'Older local inputs remain user instructions below root authority. Excerpts are separate UTF-8 byte ranges. Read missing details before relying on them. Older stages are unverified model work. For either source use kind:"recall" with recallReasoningStages:[{"stageId":"indexed stageId","expectedArtifactHash":"indexed artifactHash","offsetBytes":0,"maxBytes":2048}]. Follow nextOffsetBytes in inputPages or localStageRecallPages.';
const offset = z.number().int().nonnegative().max(65536);
const ref = { stageId: Id, artifactHash: Hash };
const excerpt = { offsetBytes: offset, content: z.string().max(16384) };
export const ReasoningHistoryWindowSchema = z.strictObject({
  instruction: z.literal(instruction),
  stages: z.array(z.strictObject(ref)).max(32),
  inputs: z
    .array(
      z.strictObject({
        ...ref,
        index: z.number().int().min(0).max(15),
        totalBytes: offset,
        excerpts: z.array(z.strictObject(excerpt)).max(2),
      }),
    )
    .max(16),
  inputPages: z
    .array(
      z.strictObject({
        ...ref,
        ...excerpt,
        totalBytes: offset,
        nextOffsetBytes: offset.nullable(),
        contentHash: Hash,
      }),
    )
    .max(4),
});
type Window = z.infer<typeof ReasoningHistoryWindowSchema>;
type Input = NonNullable<ReasoningWorkUnit['userMessages']>[number];
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
// The existing bounded local recall channel can address a user input without
// making it a model stage or granting a worker any root message visibility.
const inputId = (frame: Pick<ReasoningWorkUnit, 'taskId' | 'workUnitId'>, id: string) =>
  'input-' + digest(JSON.stringify([frame.taskId, frame.workUnitId, id]));

export function reasoningInputBudget(slot: ReasoningWorkUnit['slot']) {
  const remaining = slot.priceProfile.inputTokenCeiling - slot.maxOutputTokens;
  const overhead =
    slot.modelBinding.adapterProfile === 'native-client-tools-v1'
      ? Math.min(8192, Math.max(0, Math.floor(remaining / 8)))
      : 0;
  return Math.min(MAX_USER_CONTEXT_BYTES, remaining - overhead);
}

export function reasoningHistoryReads(
  unit: ReasoningWorkUnit,
  artifacts: Pick<ArtifactStore, 'read'>,
  requests = unit.recallReasoningStages ?? [],
) {
  const stages: typeof requests = [];
  const inputPages: Window['inputPages'] = [];
  if (
    requests.length > 4 ||
    requests.reduce((sum, r) => sum + r.maxBytes, 0) > 49152 ||
    new Set(requests.map((r) => r.stageId + ':' + r.offsetBytes)).size !== requests.length
  )
    throw new HoraeError(
      'REASONING_STAGE_INVALID',
      'Repeated or over-budget local history request',
    );
  for (const request of requests) {
    const { stageId, expectedArtifactHash, offsetBytes, maxBytes } = request;
    if (!/^input-[a-f0-9]{64}$/.test(stageId)) {
      stages.push(request);
      continue;
    }
    const answers = unit.userMessages ?? [];
    const answer = answers.slice(0, -1).find((m) => inputId(unit, m.id) === stageId);
    if (
      unit.origin === 'AUTO' ||
      unit.singlePass ||
      unit.dialogue ||
      !answer ||
      answer.artifactHash !== expectedArtifactHash ||
      digest(answer.text) !== expectedArtifactHash ||
      !Number.isInteger(offsetBytes) ||
      offsetBytes < 0 ||
      !Number.isInteger(maxBytes) ||
      maxBytes < 4 ||
      maxBytes > 16384
    )
      throw new HoraeError(
        'REASONING_STAGE_INVALID',
        'Input is outside this local reasoning history',
      );
    const bytes = artifacts.read(answer.artifactHash);
    if (
      !bytes.equals(Buffer.from(answer.text)) ||
      offsetBytes >= bytes.length ||
      (bytes[offsetBytes]! & 0xc0) === 0x80
    )
      throw new HoraeError('REASONING_STAGE_INVALID', 'Input bytes or UTF-8 offset do not match');
    let end = Math.min(bytes.length, offsetBytes + maxBytes);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    const content = bytes.toString('utf8', offsetBytes, end);
    inputPages.push({
      stageId,
      artifactHash: answer.artifactHash,
      offsetBytes,
      totalBytes: bytes.length,
      nextOffsetBytes: end < bytes.length ? end : null,
      content,
      contentHash: digest(content),
    });
  }
  return {
    stages,
    ...(inputPages.length
      ? { localHistoryWindow: { instruction, inputs: [], stages: [], inputPages } satisfies Window }
      : {}),
  };
}

/** The compiler input may contain explicit pages only. Directories and excerpts
 * are generated later from the authenticated originals, never accepted as input. */
export function validateReasoningHistory(frame: UserReasoningContext) {
  const window = frame.localHistoryWindow;
  if (!window) return;
  const invalid = () => {
    throw new HoraeError(
      'REASONING_CONTEXT_INVALID',
      'Local input page disagrees with its authorized original',
    );
  };
  if (frame.origin !== 'MANUAL' || frame.singlePass || window.inputs.length || window.stages.length)
    invalid();
  const pages = [...window.inputPages, ...(frame.localStageRecallPages ?? [])];
  if (
    pages.length > 4 ||
    new Set(pages.map((p) => p.stageId + ':' + p.offsetBytes)).size !== pages.length ||
    pages.reduce((total, p) => total + Buffer.byteLength(p.content), 0) > 49152
  )
    invalid();
  for (const page of window.inputPages) {
    const source = frame.userMessages
      ?.slice(0, -1)
      .find((m) => inputId(frame, m.id) === page.stageId);
    if (!source || source.artifactHash !== page.artifactHash) return invalid();
    const bytes = Buffer.from(source.text);
    const end = page.offsetBytes + Buffer.byteLength(page.content);
    if (
      !page.content ||
      end - page.offsetBytes > 16384 ||
      bytes.length !== page.totalBytes ||
      !bytes.subarray(page.offsetBytes, end).equals(Buffer.from(page.content)) ||
      digest(page.content) !== page.contentHash ||
      page.nextOffsetBytes !== (end < bytes.length ? end : null)
    )
      invalid();
  }
}

/** Works on the detached, authenticated frame only. The caller checks the final
 * serialized request, including surrounding task fields and protocol overhead. */
export function fitReasoningHistory(
  frame: UserReasoningContext,
  maxBytes: number,
  render: () => string,
  measure: (prompt: string) => number = Buffer.byteLength,
) {
  let prompt = render();
  if (measure(prompt) <= maxBytes || frame.origin === 'AUTO' || frame.singlePass) return prompt;
  const inputs = frame.userMessages ?? [];
  const stages = frame.localStageHistory ?? [];
  const requested = new Set(frame.localStageRecallPages?.map((page) => page.stageId));
  const window: Window = frame.localHistoryWindow ?? {
    instruction,
    stages: [],
    inputs: [],
    inputPages: [],
  };
  const update = () => {
    frame.localHistoryWindow = window;
    prompt = render();
    return measure(prompt) <= maxBytes;
  };
  // Do not spend more on metadata than the original answer. Preserve the latest
  // answer, exact targets, current candidate, checks, explicit pages and constraints.
  const pointer = (message: Input, size: number, index: number) => ({
    stageId: inputId(frame, message.id),
    index,
    artifactHash: message.artifactHash,
    totalBytes: Buffer.byteLength(message.text),
    excerpts: userHistoryExcerpts(message.text, size),
  });
  for (const size of [256, 64, 0]) {
    const hidden = new Set<Input>();
    window.inputs = [];
    for (const [index, message] of inputs.slice(0, -1).entries()) {
      const entry = pointer(message, size, index);
      if (entry.totalBytes > 65536) continue;
      if (measure(JSON.stringify(entry)) >= measure(JSON.stringify(message))) continue;
      hidden.add(message);
      window.inputs.push(entry);
      frame.userMessages = inputs.filter((m) => !hidden.has(m));
      if (update()) return prompt;
    }
    // Prefer a smaller stage directory to losing the input excerpts. Retain
    // the newest stage and the supporting identity of each requested page.
    if (size === 256 && stages.length > 1) {
      const recent = stages.at(-1);
      const visible = stages.filter((stage) => stage === recent || requested.has(stage.stageId));
      window.stages = stages
        .filter((stage) => !visible.includes(stage))
        .map(({ stageId, artifactHash }) => ({ stageId, artifactHash }));
      frame.localStageHistory = visible;
      if (update()) return prompt;
    }
  }
  return prompt;
}
