import { HoraeError, type Task } from '../../contracts/src/index.js';
import { netHostAllowed } from '../../contracts/src/net.js';
import type { UserToolRequest } from '../../contracts/src/user-task.js';
import {
  ChangeWebSearchProfileSchema,
  WEB_SEARCH_HOST,
  WebSearchLeaseSchema,
  WebSearchProfileSchema,
} from '../../contracts/src/web-search.js';
import type { Store } from '../../storage/src/index.js';
import { readNetGrant } from './net-state.js';
import { toolRuleView } from './tool-rule-state.js';
import { findToolVeto } from './tool-rule-matching.js';
import { dialogueSearchFrameCurrent, dialogueSearchTurn } from './reasoning-dialogue-search.js';

const PROFILE_KIND = 'web-search-profile';
const PROFILE_ID = 'brave';
type SearchReads = Pick<Store, 'getRecord'>;

export function readWebSearchProfile(store: SearchReads) {
  const value = store.getRecord(PROFILE_KIND, PROFILE_ID);
  return value === undefined ? null : WebSearchProfileSchema.parse(value);
}

export function allowedWebSearch(store: SearchReads, task: Task) {
  if (!task.allowedCapabilities.includes('net.search')) return null;
  const grant = readNetGrant(store, task.id);
  if (grant?.state !== 'ACTIVE' || !netHostAllowed(WEB_SEARCH_HOST, grant.domains)) return null;
  const profile = readWebSearchProfile(store);
  return profile?.credentialRef
    ? { profileRevision: profile.revision, credentialRef: profile.credentialRef }
    : null;
}

export class WebSearchAuthority {
  constructor(
    private readonly store: Store,
    private readonly owner: { id: string; epoch: number },
    private readonly task: (id: string) => Task,
  ) {}

  profile() {
    return readWebSearchProfile(this.store);
  }

  configure(raw: unknown) {
    const input = ChangeWebSearchProfileSchema.parse(raw);
    return this.store.transaction(() => {
      this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
      const current = this.profile();
      if ((current?.revision ?? null) !== input.expectedRevision)
        throw new HoraeError('WEB_SEARCH_PROFILE_CONFLICT', 'The search provider setting changed');
      const next = {
        revision: (current?.revision ?? 0) + 1,
        credentialRef: input.credentialRef,
      };
      this.store.putRecord(PROFILE_KIND, PROFILE_ID, next);
      this.store.appendEvent({
        taskId: null,
        type: 'WebSearchProfileChanged',
        payload: { revision: next.revision, configured: !!next.credentialRef },
      });
      return next;
    });
  }

  lease(raw: unknown) {
    const input = WebSearchLeaseSchema.parse(raw);
    this.store.assertOwner(this.owner.id, this.owner.epoch, Date.now());
    const request = this.store.getRecord<UserToolRequest>('user-tool-request', input.requestId);
    const task = this.task(input.taskId);
    const binding = allowedWebSearch(this.store, task);
    const rules = toolRuleView(this.store, task.id);
    const dialogue = request ? dialogueSearchTurn(this.store, request) : null;
    return request?.taskId === task.id &&
      request.call.name === 'net.search' &&
      request.state === 'DISPATCHED' &&
      request.attemptId === input.attemptId &&
      request.inputVersion === task.inputVersion &&
      request.contractVersion === task.contractVersion &&
      request.authorizationVersion === task.authorizationVersion &&
      (!dialogue || dialogueSearchFrameCurrent(this.store, task, dialogue)) &&
      (!request.ruleFingerprint || request.ruleFingerprint === rules.fingerprint) &&
      !findToolVeto(rules, request.call) &&
      !['ACCEPTED', 'CANCELLED'].includes(task.status) &&
      binding?.profileRevision === request.webSearchRevision
      ? binding
      : null;
  }
}
