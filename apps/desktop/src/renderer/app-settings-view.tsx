import {
  createAppSettingsRouteCommands,
  createModelSettingsContentCommands,
} from './app-settings-commands.js';
import type { AppController } from './app.js';
import { KnowledgeLibrary } from './features/library/knowledge-library.js';
import { ScheduledView } from './features/scheduled/scheduled-tasks.js';
import { ReasoningSettings } from './features/settings/reasoning.js';
import { ModelResourceSettings } from './model-resources.js';
import { ModelTaskForm } from './model-task.js';
import { PersonalSettings } from './profile.js';
import { RunPresetSettings } from './run-presets.js';
import { NewTask } from './views.js';
import { VisitedSurface } from './ui/visited-surface.js';
type ModelSettingsContentProps = {
  settingsSection: AppController['settingsSection'];
  navigation: AppController['navigation'];
  connections: AppController['connections'];
  busy: AppController['busy'];
  snapshot: AppController['snapshot'];
  perform: AppController['perform'];
  openSettings: AppController['openSettings'];
  resources: AppController['resources'];
  setResources: AppController['setResources'];
};
export function ModelSettingsContent(props: ModelSettingsContentProps) {
  const commands = createModelSettingsContentCommands(props);

  const { resources } = props;
  if (!resources) return null;
  return (
    <>
      {/*
       * Run presets are the frozen configurations a task starts from.
       * The component existed with no mount point, so the page only ever
       * showed role pools — the presets themselves were unreachable.
       */}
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
      <ModelResourceSettings
        key={props.settingsSection}
        catalog={resources}
        section={props.settingsSection === 'models' ? 'connections' : 'pools'}
        enabled={props.snapshot?.capabilities.credentials ?? false}
        onChange={(next) =>
          props.setResources((current) =>
            current && current.revision > next.revision ? current : next,
          )
        }
      />
    </>
  );
}
type ModelSettingsRouteProps = {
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
  setResources: AppController['setResources'];
  displayName: AppController['displayName'];
  setDisplayName: AppController['setDisplayName'];
  setScreen: AppController['setScreen'];
};
export function ModelSettingsRoute(props: ModelSettingsRouteProps) {
  const { resources } = props;
  if (props.settingsSection === 'reasoning') return <ReasoningSettings {...props} />;
  return (
    <>
      {props.settingsSection === 'presets' || props.settingsSection === 'models' ? (
        resources ? (
          <ModelSettingsContent {...props} />
        ) : (
          <p className="form-note">读取模型资源…</p>
        )
      ) : (
        <>
          <PersonalSettings
            key={props.settingsSection}
            section={props.settingsSection}
            name={props.displayName}
            onName={props.setDisplayName}
            snapshot={props.snapshot}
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
export function AppSettingsPage(props: ModelSettingsRouteProps) {
  return (
    <div className="settings-page">
      <AppSettingsContent {...props} />
    </div>
  );
}
type AppSettingsRouteProps = ModelSettingsRouteProps & {
  screen: AppController['screen'];
  librarySeeds: AppController['librarySeeds'];
  importLibrary: AppController['importLibrary'];
  libraryFilter: AppController['libraryFilter'];
  setLibraryFilter: AppController['setLibraryFilter'];
  libraryFocus: AppController['libraryFocus'];
  setLibraryFocus: AppController['setLibraryFocus'];
  setSelected: AppController['setSelected'];
};
export function AppSettingsRoute(props: AppSettingsRouteProps) {
  const commands = createAppSettingsRouteCommands(props);

  return (
    <>
      <VisitedSurface active={props.screen === 'scheduled'}>
        <ScheduledView />
      </VisitedSurface>
      <VisitedSurface active={props.screen === 'library'}>
        <KnowledgeLibrary
          busy={props.busy}
          perform={props.perform}
          collections={props.librarySeeds}
          onImport={props.importLibrary}
          filter={props.libraryFilter}
          onFilterChange={props.setLibraryFilter}
          focus={props.libraryFocus}
          onFocusShown={() => props.setLibraryFocus(null)}
        />
      </VisitedSurface>
      {props.screen === 'settings' ? (
        <AppSettingsPage {...props} />
      ) : props.screen === 'samples' ? (
        <div className="sample-page">
          <NewTask
            onModelTask={() => props.setScreen('model-test')}
            busy={props.busy}
            onCreate={commands.createSampleTask}
          />
        </div>
      ) : props.screen === 'model-test' ? (
        <ModelTaskForm
          connections={props.connections}
          busy={props.busy}
          onConnections={() => props.openSettings('models')}
          onBack={() => props.setScreen('samples')}
          onCreate={commands.createModelTask}
        />
      ) : null}
    </>
  );
}
