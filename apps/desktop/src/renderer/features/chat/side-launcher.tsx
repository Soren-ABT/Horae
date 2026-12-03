import { useSideLauncherController, type SideLauncherProps } from './side-launcher-controller.js';
import { SideLauncherView } from './side-launcher-view.js';
import { Activity } from 'react';

export function SideLauncher({ active, ...props }: SideLauncherProps & { active: boolean }) {
  return (
    <Activity mode={active ? 'visible' : 'hidden'}>
      <SideLauncherBody {...props} />
    </Activity>
  );
}
function SideLauncherBody(props: SideLauncherProps) {
  return <SideLauncherView {...useSideLauncherController(props)} />;
}
