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

/** A clean quit can close Chromium before evaluate() receives its reply.
 * A closing window alone is not a successful shutdown. */
export async function shutdownProjectDesktop(application: ElectronApplication) {
  const child = application.process();
  const page = await application.firstWindow();
  if (page.isClosed() || child.exitCode !== null || child.signalCode !== null)
    throw new Error('Test application closed before shutdown was requested.');
  const exited = electronProcessExit(application);
  try {
    await page.evaluate(() => window.horae.shutdownAndExit());
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !error.message.includes('Target page, context or browser has been closed')
    )
      throw error;
  }
  await exited;
  if (child.exitCode !== 0 || child.signalCode !== null)
    throw new Error('Unexpected Electron exit ' + (child.signalCode ?? child.exitCode));
}
