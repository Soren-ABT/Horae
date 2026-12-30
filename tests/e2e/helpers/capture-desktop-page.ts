import type { ElectronApplication, Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidenceDirectory } from './evidence.js';

/** Capture the settled UI of a hidden test window, including its current theme. */
export async function captureDesktopPage(
  desktop: ElectronApplication,
  page: Page,
  suite: string,
  name: string,
) {
  const offscreen = await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.webContents.isOffscreen(),
  );
  const dark = await page.evaluate(async (waitForPaint) => {
    await document.fonts.ready;
    // Hidden windows can pause a transition, even after the control has disappeared.
    // Leave the repeating progress indicators running.
    for (const motion of document.getAnimations()) {
      if (motion.playbackRate && Number.isFinite(motion.effect?.getComputedTiming().endTime))
        motion.finish();
    }
    // On an offscreen resize the previous viz surface can disappear before
    // a frame of the new size is available to capture.
    if (waitForPaint)
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    return getComputedStyle(document.documentElement).colorScheme === 'dark';
  }, offscreen);
  if (name.endsWith('dark') && !dark) throw Error('Expected dark theme for ' + name);
  const data = await desktop.evaluate(async ({ BrowserWindow }, expectDark) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    if (win.isVisible()) throw Error('Expected hidden test window');
    // capturePage may initially return the frame from before a theme switch.
    for (let attempt = 0; attempt < 5; attempt++) {
      win.webContents.invalidate();
      const capture = () => win.capturePage(undefined, { stayHidden: true });
      const frame = await capture()
        .then(capture)
        .catch(async (error: unknown) => {
          if (
            attempt === 4 ||
            !(error instanceof Error) ||
            !error.message.includes('UnknownVizError')
          )
            throw error;
          await new Promise((resolve) => setTimeout(resolve, 32));
          return null;
        });
      if (!frame) continue;
      const [b, g, r] = frame.resize({ width: 1, height: 1 }).toBitmap();
      const frameIsDark = (r! + g! + b!) / 3 < 128;
      if (frameIsDark === expectDark)
        return frame.resize({ width: win.getContentSize()[0] }).toPNG().toString('base64');
    }
    throw Error('Desktop capture did not reflect the selected theme');
  }, dark);
  writeFileSync(join(evidenceDirectory(suite), name + '.png'), Buffer.from(data, 'base64'));
}
