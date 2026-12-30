import {
  useCallback,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from 'react';

// Below this width the rail and open task list leave under 600 px for reading.
const twoColumns = '(min-width: 900px)';
function subscribeWidth(notify: () => void) {
  const query = window.matchMedia(twoColumns);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
}
const hasReadingSpace = () => window.matchMedia(twoColumns).matches;

export function useNavigationSidebar(inSettings: boolean) {
  const roomy = useSyncExternalStore(subscribeWidth, hasReadingSpace, () => true);
  const [preference, setPreference] = useState<boolean | null>(null);
  const [settingsVisible, setSettingsVisible] = useState(true);
  const visible = inSettings ? settingsVisible : (preference ?? roomy);
  const setVisible = useCallback(
    (next: SetStateAction<boolean>) => {
      if (inSettings) setSettingsVisible(next);
      else
        setPreference((previous) => (typeof next === 'function' ? next(previous ?? roomy) : next));
    },
    [inSettings, roomy],
  );
  return { visible, setVisible, setSettingsVisible };
}

/** A collapsed secondary page keeps its navigation buttons in the titlebar. */
export function useCollapsedNavigationFocus(visible: boolean, inTitlebar: boolean) {
  useLayoutEffect(() => {
    if (visible) return;
    const hiddenRail = inTitlebar ? '.app-rail .profile-anchor' : '.app-rail';
    if (document.activeElement?.closest(`#task-sidebar, ${hiddenRail}`))
      document
        .querySelector<HTMLElement>('[aria-controls="task-sidebar"]')
        ?.focus({ preventScroll: true });
  }, [visible, inTitlebar]);
}
