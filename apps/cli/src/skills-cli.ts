import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { SkillCommandSchema, type SkillReply } from '../../../packages/contracts/src/skills.js';
import {
  ReviewCommandSchema,
  type ExperienceReviewDetail,
} from '../../../packages/contracts/src/reviews.js';
import type { SkillCandidateDetail } from '../../../packages/contracts/src/skills.js';
import { sessionClient } from './session-client.js';
import { candidateReviewOptions } from './review-options.js';

export async function runSkillsCli(args: string[]): Promise<unknown> {
  const {
    values,
    positionals: [action, first, second, ...extra],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      server: { type: 'string' },
      path: { type: 'string' },
      base: { type: 'string' },
      session: { type: 'string' },
      message: { type: 'string' },
    },
  });
  const api = sessionClient(values.server);
  if (action === 'resources' && first && second) {
    return api.manageSkills(
      SkillCommandSchema.parse({
        action,
        taskId: first,
        name: second,
        path: values.path ?? null,
        paths: extra.length ? extra : ['SKILL.md'],
      }),
    );
  }
  if (extra.length) throw new Error('Unexpected skill arguments.');
  if (action === 'profile' && !first) return api.manageSkills({ action });
  if (action === 'propose' && first && !second) {
    const content = await readFile(first, 'utf8');
    const source =
      values.session || values.message
        ? { kind: 'MESSAGE', taskId: values.session, messageId: values.message }
        : { kind: 'FILE', label: basename(first) };
    return api.manageSkills(
      SkillCommandSchema.parse({ action, content, source, expectedBaseHash: values.base ?? null }),
    );
  }
  if (first && ['catalog', 'activate', 'deactivate'].includes(action ?? '')) {
    const path = values.path ?? null;
    const state = (await api.manageSkills({ action: 'catalog', taskId: first, path })) as Extract<
      SkillReply,
      { catalog: unknown }
    >;
    if (action === 'catalog' && !second) return state;
    if (action === 'deactivate' && !second && state.activation)
      return api.manageSkills({
        action,
        taskId: first,
        expectedRevision: state.activation.revision,
      });
    if (action === 'activate' && second) {
      const card = state.catalog.find((skill) => skill.name === second);
      if (!card) throw new Error('The selected skill is unavailable in this scope.');
      return api.manageSkills({
        action,
        taskId: first,
        path,
        name: card.name,
        contentHash: card.contentHash,
        expectedRevision: state.activation?.revision ?? null,
      });
    }
  }
  throw new Error(
    'Use skills profile | catalog <session-id> | activate <session-id> <name> | resources <session-id> <name> [files...] | deactivate <session-id> | propose <SKILL.md>.',
  );
}

export async function runReviewCli(args: string[]): Promise<unknown> {
  const {
    values,
    positionals: [action, kind, candidateId, ...rest],
  } = parseArgs({
    args,
    allowPositionals: true,
    options: candidateReviewOptions,
  });
  const api = sessionClient(values.server);
  const review = (value: unknown) => api.review(ReviewCommandSchema.parse(value));
  if (action === 'list' && !candidateId)
    return review({ action, taskId: values.session ?? kind, includeReviewed: values.all ?? false });
  if ((kind !== 'skill' && kind !== 'experience') || !candidateId || rest.length)
    throw new Error(
      'Use review list [session-id] | show|source|approve|reject skill|experience <candidate-id>.',
    );
  const ref =
    kind === 'skill'
      ? { kind, candidateId }
      : {
          kind,
          candidateId,
          taskId: values.session,
          target: values.target?.toUpperCase() ?? 'PROJECT',
        };
  if (action === 'source' && kind === 'experience')
    return review({
      action,
      ref: { ...ref, sourceIndex: Number(values.index ?? 0), offset: Number(values.offset ?? 0) },
    });
  const inspected = (await review({ action: 'inspect', ref })) as
    SkillCandidateDetail | ExperienceReviewDetail;
  if (action === 'show') return inspected;
  if (action === 'source' && 'source' in inspected) return inspected.source;
  if (action === 'approve' || action === 'reject') {
    const binding =
      'taskRevision' in inspected
        ? {
            expectedRevision: inspected.taskRevision,
            proposalHash: inspected.candidate.proposalHash,
            ...(values.reason ? { reason: values.reason } : {}),
          }
        : { artifactHash: inspected.candidate.artifactHash };
    return review({ action: 'decide', decision: action, ref: { ...ref, ...binding } });
  }
  throw new Error('Choose show, source, approve or reject.');
}
