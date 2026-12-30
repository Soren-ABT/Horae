import type { TaskView } from '../../../../packages/contracts/src/task-view.js';
import type { AttachmentSelection } from '../../../../packages/contracts/src/attachments.js';
import type { ModelResourceCatalog } from '../../../../packages/contracts/src/model-resources.js';
import type {
  NavigationProject,
  RunPresetVersion,
} from '../../../../packages/contracts/src/navigation.js';
import type { FirstSendAttemptResult } from '../shared/types.js';
import type { GoalDraft } from './draft-storage.js';
import type { readFirstSend } from './draft-storage.js';
import { newWorkMode } from './presentation.js';

export type FirstSendInput = NonNullable<ReturnType<typeof readFirstSend>['value']>;
type Refusal = Exclude<FirstSendAttemptResult, { outcome: 'OPENED' }>;
type PresetInput = Extract<FirstSendInput, { presetId: string }>;
type ResourceInput = Exclude<FirstSendInput, PresetInput>;
export interface FirstSendContext {
  draft: GoalDraft;
  resources: ModelResourceCatalog | null;
  resourcesReady: boolean;
  project: NavigationProject | null;
  projectId: string | null;
  attachmentsReady: boolean;
  selections: AttachmentSelection[];
}
export interface FirstSendState {
  pending: FirstSendInput | null;
  error: string;
  rejection: Refusal | null;
  preset: RunPresetVersion | null;
  busy: boolean;
  restoring: boolean;
}
export interface FirstSendPorts {
  uuid(): string;
  save(input: FirstSendInput): string;
  clear(): string;
  attemptPreset(input: PresetInput): Promise<FirstSendAttemptResult>;
  attemptResource(input: ResourceInput): Promise<FirstSendAttemptResult>;
  getPreset(input: { presetId: string; revision: number }): Promise<RunPresetVersion>;
  consumeAttachments(selections: AttachmentSelection[]): boolean;
  restoreAttachments(selections: AttachmentSelection[]): boolean;
  saveDraft(draft: GoalDraft): string;
  completeDraft(input: FirstSendInput): string;
  applyDefaultPermission(taskId: string): Promise<string | void>;
  navigationIntent(): number;
  opened(view: TaskView, input: FirstSendInput): void;
  openedIssue(message: string): void;
  restored(draft: GoalDraft, presetId: string | null, projectId: string | null): void;
  refresh(): Promise<unknown>;
}
interface Stamp {
  lifetime: number;
  generation: number;
}
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const attachmentOnlyGoal = '请查看附件。';
const refusedCodes: Record<Refusal['outcome'], readonly string[]> = {
  PROJECT_REJECTED: ['PROJECT_VERSION_CONFLICT', 'PROJECT_NOT_FOUND'],
  RESOURCE_REJECTED: [
    'RESOURCE_VERSION_CONFLICT',
    'RESOURCE_POOL_EMPTY',
    'ROLE_POOL_UNAVAILABLE',
    'LOCKED_MODEL_UNAVAILABLE',
    'RESOURCE_REVOKED',
    'INVALID_MODEL_PARAMETERS',
  ],
  ATTACHMENT_REJECTED: ['ATTACHMENT_INVALID', 'ATTACHMENT_LIMIT'],
};
function validRefusal(result: Refusal, input: FirstSendInput): boolean {
  return (
    result.proof === 'DURABLE_REFUSAL' &&
    result.requestId === input.requestId &&
    result.taskId === input.taskId &&
    !!refusedCodes[result.outcome]?.includes(result.code)
  );
}
function refusalMessage(result: Refusal): string {
  return result.outcome === 'PROJECT_REJECTED'
    ? '项目已变更，本次未创建任务。原提交内容已保留，可返回草稿重新选择项目。'
    : result.outcome === 'RESOURCE_REJECTED'
      ? '模型资源已变化或暂不可用，本次未创建任务。可返回草稿重新选择。'
      : '附件未通过核验，本次未创建任务。原提交内容已保留，可返回草稿核对附件。';
}
function createInput(context: FirstSendContext, uuid: () => string): ResourceInput | null {
  const { draft, resources, project } = context;
  // Wait for the selected project or an explicit decision to send without it.
  if (project?.deletedAt || context.projectId !== (project?.id ?? null)) return null;
  const goal = draft.rootGoal.trim() || (context.selections.length ? attachmentOnlyGoal : '');
  if (!goal || !resources || !context.resourcesReady || !context.attachmentsReady) return null;
  return copy({
    requestId: uuid(),
    taskId: uuid(),
    expectedResourcesRevision: resources.revision,
    useDefaultMcp: true,
    desktopMemory: draft.pauseGlobalMemory ? 'PAUSE' : 'ALLOW',
    initialWebSearch: 'public',
    strategy: resources.preferences.strategy,
    executorPool: resources.preferences.executorPool,
    pinnedModelEntryId: resources.preferences.pinnedModelEntryId,
    ...(draft.initialReasoning && { initialReasoning: draft.initialReasoning }),
    goal,
    mode: newWorkMode(draft.mode),
    ...(context.selections.length ? { attachments: context.selections } : {}),
    ...(project
      ? { projectId: project.id, projectRevision: project.revision, enableProjectEdits: true }
      : {}),
    hardConstraints: draft.hardConstraints
      .map((text) => text.trim())
      .filter(Boolean)
      .map((text, index) => ({ id: 'constraint-' + (index + 1), text })),
  });
}

/** Only retire the submitted text; a newer draft must survive a late OPENED response. */
export function completeFirstSendDraft(
  draft: GoalDraft,
  input: FirstSendInput,
  save: (draft: GoalDraft) => string,
  replace: (draft: GoalDraft) => void,
): string {
  if (
    (draft.rootGoal.trim() || (input.attachments?.length ? attachmentOnlyGoal : '')) !==
      input.goal ||
    JSON.stringify(draft.hardConstraints.map((text) => text.trim()).filter(Boolean)) !==
      JSON.stringify(input.hardConstraints?.map((item) => item.text) ?? []) ||
    newWorkMode(draft.mode) !== newWorkMode(input.mode ?? draft.mode) ||
    !!draft.pauseGlobalMemory !== ('desktopMemory' in input && input.desktopMemory === 'PAUSE') ||
    JSON.stringify(draft.initialReasoning) !==
      JSON.stringify('initialReasoning' in input ? input.initialReasoning : undefined)
  )
    return '';
  const { pauseGlobalMemory: _pause, initialReasoning: _reasoning, ...defaults } = draft;
  const next = { ...defaults, rootGoal: '', hardConstraints: [] };
  const issue = save(next);
  if (issue) return '文本草稿尚未清理，原提交身份已保留。' + issue;
  replace(next);
  return '';
}

/** Window-local UI lifecycle. Durable identity, budget and refusal proof remain in the kernel. */
export class FirstSendController {
  private state: FirstSendState;
  private listeners = new Set<() => void>();
  private active = false;
  private lifetime = 0;
  private generation = 0;
  private opened: { view: TaskView; input: FirstSendInput; seeded: boolean } | null = null;

  constructor(
    private ports: FirstSendPorts,
    initial: ReturnType<typeof readFirstSend>,
  ) {
    this.state = {
      pending: initial.value ? copy(initial.value) : null,
      error: initial.error,
      rejection: null,
      preset: null,
      busy: false,
      restoring: false,
    };
  }
  readonly getSnapshot = (): FirstSendState => this.state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  activate(): void {
    this.active = true;
    this.lifetime++;
    this.change({ busy: false, restoring: false });
    void this.loadPreset(this.stamp());
  }
  dispose(): void {
    this.active = false;
    this.lifetime++;
  }
  private stamp(): Stamp {
    return { lifetime: this.lifetime, generation: this.generation };
  }
  private current(stamp: Stamp): boolean {
    return this.active && stamp.lifetime === this.lifetime && stamp.generation === this.generation;
  }
  private change(patch: Partial<FirstSendState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }
  private async loadPreset(stamp: Stamp): Promise<void> {
    const input = this.state.pending;
    if (!input || !('presetId' in input)) return;
    try {
      const preset = await this.ports.getPreset({
        presetId: input.presetId,
        revision: input.presetRevision,
      });
      if (!this.current(stamp) || this.state.pending !== input) return;
      if (preset.id !== input.presetId || preset.revision !== input.presetRevision)
        throw new Error('原提交的运行预设身份不匹配。');
      this.change({ preset });
    } catch (error) {
      if (this.current(stamp) && this.state.pending === input && !this.state.error)
        this.change({
          error: error instanceof Error ? error.message : '无法核对原提交的运行预设。',
        });
    }
  }
  async send(context: FirstSendContext): Promise<void> {
    if (!this.active || this.state.busy) return;
    const existing = this.state.pending;
    const input = existing ?? createInput(context, () => this.ports.uuid());
    if (!input) return;
    const issue = existing ? '' : this.ports.save(input);
    if (issue) {
      this.change({ error: issue });
      return;
    }
    if (!existing) this.opened = null;
    this.generation++;
    const stamp = this.stamp(),
      navigation = this.ports.navigationIntent();
    this.change({
      pending: input,
      error: '',
      rejection: null,
      busy: true,
      ...(!existing ? { preset: null } : {}),
    });
    void this.loadPreset(stamp);
    try {
      if (!this.opened) {
        const result =
          'presetId' in input
            ? await this.ports.attemptPreset(copy(input))
            : await this.ports.attemptResource(copy(input));
        if (!this.current(stamp)) return;
        if (result.outcome !== 'OPENED') {
          if (!validRefusal(result, input)) throw new Error('首次提交的核对结果与原身份不一致。');
          this.change({ rejection: result, error: refusalMessage(result) });
          return;
        }
        if (result.view.task.id !== input.taskId)
          throw new Error('首次提交返回了另一份任务，已保留原提交身份。');
        this.opened = { view: result.view, input, seeded: false };
      }
      this.finishOpened(stamp, navigation);
    } catch {
      if (this.current(stamp))
        this.change({
          error: this.opened
            ? '任务已创建，界面尚未同步；原任务身份保持，请重新读取。'
            : '未收到首次发送回执。重试将核对同一份任务，不会重建额度。',
        });
    } finally {
      if (this.current(stamp)) this.change({ busy: false });
    }
  }
  private finishOpened(stamp: Stamp, navigation: number): void {
    const opened = this.opened!;
    let issue = '';
    try {
      if (!this.ports.consumeAttachments(opened.input.attachments ?? []))
        issue = '附件草稿尚未清理，原提交身份已保留，可重试核对。';
      else issue = this.ports.completeDraft(opened.input) || this.ports.clear();
    } catch {
      issue = '本机提交记录尚未清理，原提交身份已保留，可重试核对。';
    }
    if (!this.current(stamp)) return;
    const message = issue ? '任务已创建。' + issue : '';
    this.change({
      error: message,
      rejection: null,
      ...(!issue ? { pending: null, preset: null } : {}),
    });
    const mayOpen = this.ports.navigationIntent() === navigation;
    if (mayOpen) {
      this.ports.opened(opened.view, opened.input);
      if (message) this.ports.openedIssue(message);
    }
    const openedNavigation = mayOpen ? this.ports.navigationIntent() : navigation;
    if (!opened.seeded) {
      opened.seeded = true;
      // OPENED is already authoritative. This preference must not delay opening or turn into lost ACK.
      void Promise.resolve()
        .then(() => {
          if (this.current(stamp)) return this.ports.applyDefaultPermission(opened.view.task.id);
        })
        .then((problem) => {
          if (problem) this.permissionIssue(stamp, openedNavigation, problem);
        })
        .catch(() =>
          this.permissionIssue(stamp, openedNavigation, '默认权限未应用，请在任务中核对。'),
        );
    }
    void this.ports.refresh().catch(() => {
      if (this.current(stamp) && this.ports.navigationIntent() === openedNavigation)
        this.ports.openedIssue('任务已创建，列表尚未刷新；恢复连接后可重新读取。');
    });
  }
  private permissionIssue(stamp: Stamp, navigation: number, issue: string): void {
    if (!this.current(stamp) || this.ports.navigationIntent() !== navigation) return;
    const message = '任务已创建。' + issue;
    this.change({ error: message });
    this.ports.openedIssue(message);
  }
  async restore(draft: GoalDraft): Promise<void> {
    const { pending: input, rejection, preset } = this.state;
    if (!this.active || this.state.busy || !input || !rejection || !validRefusal(rejection, input))
      return;
    const stamp = this.stamp();
    this.change({ busy: true, restoring: true });
    try {
      if (!this.ports.restoreAttachments(input.attachments ?? [])) {
        this.change({ error: '附件草稿尚未恢复，原首次提交身份已保留。' });
        return;
      }
      const { pauseGlobalMemory: _pause, initialReasoning: _reasoning, ...defaults } = draft;
      const recovered = {
        ...defaults,
        ...('initialReasoning' in input && input.initialReasoning
          ? { initialReasoning: input.initialReasoning }
          : {}),
        ...('desktopMemory' in input && input.desktopMemory === 'PAUSE'
          ? { pauseGlobalMemory: true }
          : {}),
        mode: newWorkMode(input.mode ?? preset?.mode ?? draft.mode),
        rootGoal: input.goal,
        hardConstraints: input.hardConstraints?.map((item) => item.text) ?? [],
      };
      const saved = this.ports.saveDraft(recovered);
      if (saved) {
        this.change({ error: '文本草稿尚未恢复，原首次提交身份已保留。' + saved });
        return;
      }
      if (this.ports.clear()) {
        this.change({ error: '无法清除本机首次提交记录，已保留原提交身份，请重试。' });
        return;
      }
      this.change({ pending: null, rejection: null, preset: null, error: '' });
      this.opened = null;
      this.ports.restored(
        recovered,
        'presetId' in input ? input.presetId : null,
        rejection.outcome === 'PROJECT_REJECTED' ? null : (input.projectId ?? null),
      );
      await this.ports.refresh();
    } catch {
      if (this.current(stamp))
        this.change({
          error: this.state.pending
            ? '草稿尚未完整恢复，原首次提交身份已保留，请重试。'
            : '项目列表刷新失败，草稿已保留；请等待连接恢复后重新选择。',
        });
    } finally {
      if (this.current(stamp)) this.change({ restoring: false, busy: false });
    }
  }
}
