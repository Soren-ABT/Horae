import type { Store } from '../../storage/src/index.js';
import {
  BROWSER_LIMITS,
  BROWSER_POLICY_VERSION,
  BrowserGrantSchema,
  type BrowserGrant,
} from '../../contracts/src/browser.js';

/** The minimum task identity a grant needs; keeping it narrow makes the authority pure. */
export interface BrowserGrantTask {
  id: string;
  authorizationVersion: number;
}

/**
 * Task-scoped origin grants for the detached browser.
 *
 * There is no global browser allowlist: a grant belongs to one task and one
 * authorization version, exactly like host execution and network grants. A task
 * revision invalidates the grant without deleting the audit record.
 */
export class BrowserGrantAuthority {
  constructor(private readonly store: Store) {}

  get(taskId: string): BrowserGrant | null {
    const raw = this.store.getRecord<BrowserGrant>('browser-grant', taskId);
    if (!raw) return null;
    const parsed = BrowserGrantSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  active(task: BrowserGrantTask): BrowserGrant | null {
    const grant = this.get(task.id);
    return grant &&
      grant.state === 'ACTIVE' &&
      grant.authorizationVersion === task.authorizationVersion
      ? grant
      : null;
  }

  origins(task: BrowserGrantTask): string[] {
    return this.active(task)?.origins ?? [];
  }

  /**
   * Add one exact origin and return the complete active set.
   *
   * Called after the user approved the exact origin for this task and authorization version.
   */
  allow(task: BrowserGrantTask, origin: string): string[] {
    const current = this.get(task.id);
    const usable =
      current &&
      current.state === 'ACTIVE' &&
      current.authorizationVersion === task.authorizationVersion
        ? current
        : null;
    const origins = [...new Set([...(usable?.origins ?? []), origin])];
    if (origins.length > BROWSER_LIMITS.origins)
      throw new Error('BROWSER_ORIGIN_LIMIT: revoke the task grant before adding another site');
    const now = new Date().toISOString();
    const grant = BrowserGrantSchema.parse({
      taskId: task.id,
      origins,
      authorizationVersion: task.authorizationVersion,
      state: 'ACTIVE',
      policyVersion: BROWSER_POLICY_VERSION,
      createdAt: usable?.createdAt ?? now,
      updatedAt: now,
    });
    this.store.putRecord('browser-grant', task.id, grant);
    return grant.origins;
  }

  revoke(taskId: string, authorizationVersion: number): void {
    const current = this.get(taskId);
    if (!current) return;
    this.store.putRecord(
      'browser-grant',
      taskId,
      BrowserGrantSchema.parse({
        ...current,
        state: 'REVOKED',
        authorizationVersion,
        updatedAt: new Date().toISOString(),
      }),
    );
  }
}
