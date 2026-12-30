import { useCallback, useRef } from 'react';
import { t } from './i18n.js';
import { createModelSettingsContentCommands } from './app-settings-commands.js';
import type { AppController } from './app.js';
import { ReasoningSettings } from './features/settings/reasoning.js';
import { GlobalMemorySettings } from './features/settings/global-memory.js';
import { ModelResourceSettings } from './model-resources.js';
import { PersonalSettings } from './personal-settings.js';
import { RunPresetSettings } from './run-presets.js';
type ModelSettingsContentProps = {
  settingsSection: AppController['settingsSection'];
  navigation: AppController['navigation'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  snapshot: AppController['snapshot'];
  perform: AppController['perform'];
  openSettings: AppController['openSettings'];
  closeSettings: AppController['closeSettings'];
  resources: AppController['resources'];
  setResources: AppController['setResources'];
};
export function ModelSettingsContent(props: ModelSettingsContentProps) {
  const commands = createModelSettingsContentCommands(props);

  const { resources } = props;
  if (!resources) return null;
  return (
    <>
      <ModelResourceSettings
        key={props.settingsSection}
        catalog={resources}
        onDone={props.closeSettings}
        section={props.settingsSection === 'models' ? 'connections' : 'pools'}
        enabled={props.snapshot?.capabilities.credentials ?? false}
        onChange={(next) =>
          props.setResources((current) =>
            current && current.revision > next.revision ? current : next,
          )
        }
      />
      {props.settingsSection === 'presets' && (
        <RunPresetSettings
          navigation={props.navigation}
          connections={props.connections}
          busy={props.busy}
          clusterReady={props.snapshot?.capabilities.ultra ?? false}
          onSave={commands.savePreset}
          onDelete={commands.deletePreset}
          onDefault={commands.selectDefaultPreset}
          onConnections={() => props.openSettings('models')}
        />
      )}
    </>
  );
}
export type ModelSettingsRouteProps = {
  settingsSection: AppController['settingsSection'];
  userTask: AppController['userTask'];
  selected: AppController['selected'];
  resources: AppController['resources'];
  navigation: AppController['navigation'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  snapshot: AppController['snapshot'];
  perform: AppController['perform'];
  openSettings: AppController['openSettings'];
  closeSettings: AppController['closeSettings'];
  setResources: AppController['setResources'];
  displayName: AppController['displayName'];
  setDisplayName: AppController['setDisplayName'];
  setScreen: AppController['setScreen'];
};
export function ModelSettingsRoute(props: ModelSettingsRouteProps) {
  const { resources } = props;
  if (props.settingsSection === 'reasoning') return <ReasoningSettings {...props} />;
  if (props.settingsSection === 'globalMemory') {
    const taskId = props.userTask?.view.task.id === props.selected ? props.selected : null;
    return <GlobalMemorySettings key={taskId ?? 'default'} taskId={taskId ?? null} />;
  }
  return (
    <>
      {props.settingsSection === 'presets' || props.settingsSection === 'models' ? (
        resources ? (
          <ModelSettingsContent {...props} />
        ) : (
          <p className="form-note">{t('读取模型资源…')}</p>
        )
      ) : (
        <>
          <PersonalSettings
            key={props.settingsSection}
            section={props.settingsSection}
            name={props.displayName}
            onName={props.setDisplayName}
            snapshot={props.snapshot}
            activeTaskId={props.selected}
            activeSkillTask={props.userTask}
            onOpenSamples={() => props.setScreen('samples')}
          />
        </>
      )}
    </>
  );
}
export function AppSettingsContent(props: ModelSettingsRouteProps) {
  return <div className="settings-content">{<ModelSettingsRoute {...props} />}</div>;
}

/** A delayed page may first render just its loading message. Stop following
 * layout changes as soon as the user moves or focuses anything on the page. */
function restoreReadingPosition(page: HTMLElement, top: number) {
  const content = page.firstElementChild;
  if (!top || !content || page.contains(page.ownerDocument.activeElement)) return;
  page.scrollTop = top;
  let applied = page.scrollTop;
  if (Math.abs(applied - top) < 1) return;
  const events = new AbortController();
  const stop = () => {
    observer.disconnect();
    events.abort();
  };
  const observer = new ResizeObserver(() => {
    if (Math.abs(applied - page.scrollTop) >= 1) return stop();
    page.scrollTop = top;
    applied = page.scrollTop;
    if (Math.abs(applied - top) < 1) stop();
  });
  observer.observe(content);
  for (const event of ['wheel', 'pointerdown', 'keydown', 'focusin']) {
    page.addEventListener(event, stop, { signal: events.signal, passive: true });
  }
  return stop;
}

export function AppSettingsPage(props: ModelSettingsRouteProps) {
  const section = props.settingsSection;
  // Only offsets live for the current settings visit. Forms still unmount.
  const positions = useRef(new Map<AppController['settingsSection'], number>());
  const attach = useCallback(
    (page: HTMLDivElement | null) => {
      if (!page) return;
      const stop = restoreReadingPosition(page, positions.current.get(section) ?? 0);
      return () => {
        stop?.();
        positions.current.set(section, page.scrollTop);
      };
    },
    [section],
  );
  return (
    <div key={section} ref={attach} className="settings-page">
      <AppSettingsContent {...props} />
    </div>
  );
}
