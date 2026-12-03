import type { AppController } from './app.js';
import { ProfileMenu } from './profile.js';
type createAppRailCommandsPorts = { perform: AppController['perform'] };
type createAppRailCommandsResult = {
  stopAndExit: NonNullable<Parameters<typeof ProfileMenu>[0]['onExit']>;
};
export function createAppRailCommands(
  props: createAppRailCommandsPorts,
): createAppRailCommandsResult {
  return {
    stopAndExit: () => {
      return void props.perform('shutdown', () => window.horae.shutdownAndExit());
    },
  };
}
