import { useRef } from 'react';
import { useEffect, useState } from 'react';
import type { ScheduledTaskView } from '../../../../../../packages/contracts/src/scheduled-task.js';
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
  const [advanced, setAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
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
      setError('请先填写说明');
      return;
    }
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      const recurrence = recurrenceOf(draft);
      const { pinnedModelEntryId: _pinnedModel, ...baseTemplate } = task?.template ?? {
        mode: 'general' as const,
        permissionProfile: 'RESTRICTED' as const,
        timeoutMs: 900_000,
        pinnedModelEntryId: undefined,
      };
      const template = {
        ...baseTemplate,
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
      if (alive.current) setError(messageOf(failure));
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
    unchanged: Boolean(task) && JSON.stringify(initialDraft) === JSON.stringify(draft),
    error,
    timeZone,
    save,
    patch,
  };
}
