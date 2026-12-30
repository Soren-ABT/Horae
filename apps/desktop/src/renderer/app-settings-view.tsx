import { t } from './i18n.js';
import { createAppSettingsRouteCommands } from './app-settings-commands.js';
import type { ModelSettingsRouteProps } from './app-settings-page.js';
import type { AppController } from './app.js';
import { ModelTaskForm } from './model-task.js';
import { NewTask } from './views.js';
import { deferredView } from './ui/deferred-view.js';
import { VisitedSurface } from './ui/visited-surface.js';

const loading = () => (
  <div className="loading-state" role="status">
    {t('正在读取…')}
  </div>
);
const { View: KnowledgeLibrary } = deferredView(
  () => import('./features/library/knowledge-library.js').then((module) => module.KnowledgeLibrary),
  loading,
);
const { View: ScheduledView } = deferredView(
  () => import('./features/scheduled/scheduled-view.js').then((module) => module.ScheduledView),
  loading,
);
const { View: AppSettingsPage } = deferredView(
  () => import('./app-settings-page.js').then((module) => module.AppSettingsPage),
  loading,
);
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
