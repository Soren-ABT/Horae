import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { AppController } from './app.js';
import type { SkillPreviewIntent } from './integrations/skills-preview.js';
import type { McpScopeIntent } from './integrations/mcp-scope.js';

export type IntegrationIntent = SkillPreviewIntent | McpScopeIntent;
interface Preview {
  open: (intent: IntegrationIntent) => void;
  pending: IntegrationIntent | null;
  handled: (intent: IntegrationIntent) => void;
}

const PreviewContext = createContext<Preview | null>(null);
export const useIntegrationPreview = () => useContext(PreviewContext);

const destination = (intent: IntegrationIntent) => ('card' in intent ? 'skills' : 'mcp');

/** Carry a one-shot request across the screen change. History, desktop settings
 * and the draft never receive the selected card, tool scope or an action. */
export function IntegrationPreviewBoundary({
  app,
  children,
}: {
  app: Pick<AppController, 'selected' | 'screen' | 'settingsSection' | 'openSettings'>;
  children: ReactNode;
}) {
  const [request, setRequest] = useState<IntegrationIntent | null>(null);
  const { selected, screen, settingsSection, openSettings } = app;
  const open = useCallback(
    (intent: IntegrationIntent) => {
      if (intent.taskId !== selected) return;
      setRequest(intent);
      openSettings(destination(intent));
    },
    [selected, openSettings],
  );
  const handled = useCallback((intent: IntegrationIntent) => {
    setRequest((prev) => (prev === intent ? null : prev));
  }, []);
  const pending =
    screen === 'settings' &&
    request &&
    settingsSection === destination(request) &&
    request.taskId === selected
      ? request
      : null;
  useLayoutEffect(() => {
    if (request && !pending) handled(request);
  }, [request, pending, handled]);
  const state = useMemo(() => ({ open, pending, handled }), [open, pending, handled]);
  return <PreviewContext.Provider value={state}>{children}</PreviewContext.Provider>;
}
