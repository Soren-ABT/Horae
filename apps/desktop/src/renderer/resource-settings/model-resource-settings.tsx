import {
  useModelResourceSettingsController,
  type ModelResourceSettingsProps,
} from './model-resource-settings-controller.js';
import { ModelResourceSettingsView } from './model-resource-settings-view.js';

export function ModelResourceSettings(props: ModelResourceSettingsProps) {
  return <ModelResourceSettingsView {...useModelResourceSettingsController(props)} />;
}
