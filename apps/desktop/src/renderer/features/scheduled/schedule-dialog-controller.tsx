import { t } from '../../i18n.js';
import { useRef } from 'react';
import { useEffect, useState } from 'react';
import {
  needsScheduledInput,
  type ScheduledTaskView,
} from '../../../../../../packages/contracts/src/scheduled-task.js';
import type { WebSearchSettings } from '../../../../../../packages/contracts/src/web-search.js';
import { messageOf } from './scheduled-presentation.js';
import {
  type Draft,
  type SchedulePreset,
  draftForTask,
  recurrenceOf,
  stepsOf,
  modelChoices,
  scheduleModelOptions,
} from './schedule-draft.js';
export type ScheduleDialogProps = {
  task?: ScheduledTaskView;
  preset?: SchedulePreset;
  onClose: () => void;
  onSaved: () => void;
};

function useScheduleWebSearch(enabled: boolean, reportError: (error: string) => void) {
  const [settings, setSettings] = useState<WebSearchSettings | null>(null);
  const [key, setKey] = useState('');
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void window.horae.getWebSearchSettings().then(
      (value) => {
        if (active) setSettings(value);
      },
      (error) => {
        if (active) reportError(messageOf(error));
      },
    );
    return () => {
      active = false;
    };
  }, [enabled, reportError]);
  const configure = async () => {
    if (!enabled) return;
    const current = await window.horae.getWebSearchSettings();
    if (current.configured) return;
    setSettings(current);
    if (!key.trim()) throw new Error(t('请填入自有 Brave Search 密钥，或使用公共搜索'));
    setSettings(
      await window.horae.configureWebSearch({ expectedRevision: current.revision, apiKey: key }),
    );
    setKey('');
  };
  return { settings, key, setKey, configure };
}

export function useScheduleDialogController({
  task,
  preset,
  onClose,
  onSaved,
}: ScheduleDialogProps) {
  const [createRequestId] = useState(() => crypto.randomUUID());
  const pending = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [initialDraft] = useState(() => draftForTask(task, preset));
  const [draft, setDraft] = useState(initialDraft);
  const [models, setModels] = useState(() =>
    scheduleModelOptions({ models: [], connections: [] }, initialDraft.modelId),
  );
  const [advanced, setAdvanced] = useState(task?.pauseReason === 'WEB_SEARCH_NOT_CONFIGURED');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const search = useScheduleWebSearch(draft.runOnDevice && draft.webSearch === 'brave', setError);
  const resumeAfterUpdate =
    !!task &&
    needsScheduledInput(task.pauseReason) &&
    task.canResume &&
    task.recurrence.kind !== 'once';
  const timeZone = draft.timeZone;
  useEffect(() => {
    let active = true;
    void modelChoices(initialDraft.modelId).then((value) => {
      if (active) setModels(value);
    });
    return () => {
      active = false;
    };
  }, [initialDraft.modelId]);
  const save = async () => {
    if (pending.current) return;
    const instruction = draft.instruction.trim();
    if (!instruction) {
      setError(t('请先填写说明'));
      return;
    }
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      const recurrence = recurrenceOf(draft);
      await search.configure();
      const {
        pinnedModelEntryId: _pinnedModel,
        webSearch: _oldWebSearch,
        ...baseTemplate
      } = task?.template ?? {
        mode: 'general' as const,
        permissionProfile: 'RESTRICTED' as const,
        timeoutMs: 900_000,
        pinnedModelEntryId: undefined,
        webSearch: undefined,
      };
      const template = {
        ...baseTemplate,
        webSearch: draft.webSearch === 'off' ? false : draft.webSearch,
        maxStepsPerRun:
          task && draft.intensity === task.intensity
            ? task.template.maxStepsPerRun
            : stepsOf[draft.intensity],
        ...(draft.modelId ? { pinnedModelEntryId: draft.modelId } : {}),
      };
      if (task) {
        const recurrenceChanged =
          JSON.stringify(recurrenceOf(initialDraft)) !== JSON.stringify(recurrence);
        await window.horae.scheduledTaskUpdate({
          id: task.id,
          expectedRevision: task.revision,
          ...(resumeAfterUpdate ? { resumeAfterUpdate: true } : {}),
          title: draft.title.trim() || instruction.slice(0, 60),
          ...(timeZone !== task.timeZone ? { timeZone } : {}),
          ...(draft.maxRuns !== task.maxRuns ? { maxRuns: draft.maxRuns } : {}),
          instruction,
          ...(recurrenceChanged ? { recurrence } : {}),
          template,
          notifyPolicy: draft.notify,
          newConversationPerRun: draft.newChat,
          runOnDevice: draft.runOnDevice,
          intensity: draft.intensity,
        });
      } else {
        await window.horae.scheduledTaskCreate({
          requestId: createRequestId,
          title: draft.title.trim() || instruction.slice(0, 60),
          instruction,
          recurrence,
          timeZone,
          maxRuns: draft.maxRuns,
          template,
          notifyPolicy: draft.notify,
          newConversationPerRun: draft.newChat,
          runOnDevice: draft.runOnDevice,
          intensity: draft.intensity,
        });
      }
      if (!alive.current) return;
      onSaved();
      onClose();
    } catch (failure) {
      const detail = messageOf(failure);
      if (alive.current) {
        setError(
          task && /SCHEDULED_CONFLICT|Scheduled task revision changed/.test(detail)
            ? t('定时任务已更新。请先复制要保留的内容，再关闭并重新打开任务。')
            : detail,
        );
      }
    } finally {
      pending.current = false;
      if (alive.current) setSaving(false);
    }
  };
  const patch = (value: Partial<Draft>) => setDraft((old) => ({ ...old, ...value }));
  return {
    task,
    onClose,
    draft,
    models,
    advanced,
    setAdvanced,
    saving,
    unchanged:
      Boolean(task) &&
      !resumeAfterUpdate &&
      !search.key.trim() &&
      JSON.stringify(initialDraft) === JSON.stringify(draft),
    resumeAfterUpdate,
    searchSettings: search.settings,
    searchKey: search.key,
    setSearchKey: search.setKey,
    error,
    timeZone,
    save,
    patch,
  };
}
