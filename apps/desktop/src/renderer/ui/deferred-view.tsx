import { useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { t } from '../i18n.js';

// Keep the already-loaded view synchronous. Wrapping a fulfilled module promise
// in a fresh Suspense boundary would still commit a second loading screen.
export function deferredView<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  placeholder: () => ReactNode,
) {
  let component: ComponentType<Props> | undefined;
  let pending: Promise<ComponentType<Props>> | undefined;
  function request() {
    return (pending ??= load().then(
      (view) => (component = view),
      (error) => {
        pending = undefined;
        throw error;
      },
    ));
  }
  function prepare() {
    // No error to present during speculation. A real visit can retry.
    void request().catch(() => {});
  }
  function View(props: Props) {
    const [Content, setContent] = useState(() => component);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Content || failed) return;
      let active = true;
      void request().then(
        (view) => {
          if (active) setContent(() => view);
        },
        () => {
          if (active) setFailed(true);
        },
      );
      return () => {
        active = false;
      };
    }, [Content, failed]);
    if (Content) return <Content {...props} />;
    if (!failed) return placeholder();
    return (
      <div className="loading-state" role="alert">
        {t('无法载入界面。')}{' '}
        <button className="secondary-button" onClick={() => setFailed(false)}>
          {t('重试')}
        </button>
      </div>
    );
  }
  return { View, prepare };
}
