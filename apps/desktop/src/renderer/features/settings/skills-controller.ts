import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  SkillCatalogQuery,
  SkillCatalogView,
} from '../../../../../../packages/contracts/src/desktop-skills.js';
import { t } from '../../i18n.js';
import { mergeSkillSelection, selectionErrorKey, type SkillChange } from './skills-catalog.js';
import { skillTitle } from '../../integrations/skills-catalog.js';

type ReadState = { status: 'loading' | 'failed' } | { status: 'ready'; view: SkillCatalogView };

// The owner remounts for a different task. Never show the previous task's selection
// during a path change, or let a delayed read replace a newer response.
export function useSkillCatalog(scope: SkillCatalogQuery | null, authorizationVersion?: number) {
  const taskId = scope?.taskId ?? null;
  const path = scope?.path ?? null;
  const key = JSON.stringify([taskId, path, taskId && authorizationVersion]);
  const [request, setRequest] = useState(0);
  const [read, setRead] = useState<ReadState & { key: string }>({ key, status: 'loading' });
  const [pending, setPending] = useState(false);
  const [outcome, setFeedback] = useState<{ key: string; issue: string | null } | null>(null);
  const pendingRef = useRef(false);
  useEffect(() => {
    let current = true;
    setRead({ key, status: 'loading' });
    const promise: Promise<SkillCatalogView> = taskId
      ? window.horae.skillCatalog({ taskId, path })
      : window.horae.skillProfile().then((catalog) => ({ catalog, activation: null }));
    void promise.then(
      (view) => {
        if (current) setRead({ key, status: 'ready', view });
      },
      () => {
        if (current) setRead({ key, status: 'failed' });
      },
    );
    return () => {
      current = false;
    };
  }, [key, taskId, path, request]);

  const reload = () => {
    if (pendingRef.current) return;
    setFeedback(null);
    setRead({ key, status: 'loading' });
    setRequest((revision) => revision + 1);
  };
  const visible = read.key === key ? read : { status: 'loading' as const };
  const view = visible.status === 'ready' ? visible.view : null;
  const card = view?.activation?.card;
  const feedback =
    outcome?.key === key
      ? {
          error: !!outcome.issue,
          text: outcome.issue
            ? t(outcome.issue)
            : card
              ? t('已为当前对话选择 {name}。', { name: skillTitle(card) })
              : t('已停用当前对话的技能。'),
        }
      : null;
  const activeView = useRef(view);
  useLayoutEffect(() => {
    activeView.current = view;
  }, [view]);
  const review = (error: unknown) => {
    // Read once after a conflict or lost reply. Never replay a write.
    setFeedback({ key, issue: selectionErrorKey(error) });
    setRead((old) => ({ key: old.key, status: 'loading' }));
    setRequest((revision) => revision + 1);
  };
  const commit = async (change: SkillChange) => {
    if (
      pendingRef.current ||
      !view ||
      !scope ||
      change.input.taskId !== taskId ||
      (change.action === 'activate' && change.input.path !== path)
    )
      return;
    pendingRef.current = true;
    setPending(true);
    setFeedback(null);
    try {
      const activation =
        change.action === 'activate'
          ? await window.horae.activateSkill(change.input)
          : await window.horae.deactivateSkill(change.input);
      const next = mergeSkillSelection(view, activeView.current, activation, authorizationVersion);
      if (!next) return review({ code: 'SKILL_SOURCE_CHANGED' });
      setRead({ key, status: 'ready', view: next });
      setFeedback({ key, issue: null });
    } catch (error) {
      review(error);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };
  return { key, read: visible, reload, commit, pending, feedback, clear: () => setFeedback(null) };
}
