import type { ElectronApplication } from '@playwright/test';

/** The Playwright connection can close before Windows has released the Chromium profile. */
export function electronProcessExit(application: ElectronApplication): Promise<void> {
  const child = application.process();
  return new Promise((resolve) => {
    const exited = () => {
      for (const stream of child.stdio) stream?.destroy();
      resolve();
    };
    if (child.exitCode !== null || child.signalCode !== null) exited();
    else child.once('exit', exited);
  });
}
