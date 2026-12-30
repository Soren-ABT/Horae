import { expect, test, type Page } from '@playwright/test';
import { launchProjectDesktop } from './helpers/local-model-project.js';
import { shutdownProjectDesktop } from './helpers/electron-process.js';

async function settleSidebar(page: Page) {
  await page.locator('.app-shell').evaluate(async (shell) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await Promise.allSettled(shell.getAnimations().map((animation) => animation.finished));
  });
}

function sampleSidebar(page: Page) {
  return page.locator('.app-shell').evaluateHandle((shell) => {
    const sidebar = shell.querySelector<HTMLElement>('#task-sidebar')!;
    const rail = shell.querySelector<HTMLElement>('.app-rail')!;
    const main = shell.querySelector<HTMLElement>('.workspace')!;
    const frames: Array<{
      viewport: number;
      width: number;
      left: number;
      rail: number;
      gap: number;
      transitions: string[];
    }> = [];
    let frame = 0;
    const sample = () => {
      const origin = shell.getBoundingClientRect().left;
      const side = sidebar.getBoundingClientRect();
      const account = rail.getBoundingClientRect();
      frames.push({
        viewport: innerWidth,
        width: side.width,
        left: side.left - origin,
        rail: account.left - origin,
        gap: main.getBoundingClientRect().left - side.right,
        transitions: shell
          .getAnimations()
          .filter((item): item is CSSTransition => item instanceof CSSTransition)
          .map((item) => item.transitionProperty),
      });
      if (frames.length < 360) frame = requestAnimationFrame(sample);
    };
    sample();
    return {
      stop() {
        cancelAnimationFrame(frame);
        return frames;
      },
    };
  });
}

test('native resize keeps the sidebar and account rail flush while explicit toggles remain interruptible', async () => {
  const desktop = await launchProjectDesktop(
    test.info().outputPath('runtime'),
    test.info().outputPath('profile'),
  );
  try {
    const page = await desktop.firstWindow();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const resize = (width: number) =>
      desktop.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.webContents.setBackgroundThrottling(false);
        win.setContentSize(width, 720);
      }, width);
    await resize(1440);
    const sidebar = page.locator('#task-sidebar');
    const input = page.locator('#root-goal');
    await input.fill('保留视窗调整前的草稿');
    await expect(sidebar).toBeVisible();
    await settleSidebar(page);
    // Pin the sidebar open before crossing the automatic collapse breakpoint.
    await input.press('Control+b');
    await expect(sidebar).toBeHidden();
    await page.keyboard.press('Control+b');
    await expect(sidebar).toBeVisible();
    await settleSidebar(page);
    const trace = await sampleSidebar(page);
    for (const width of [1080, 1260, 960, 760, 1440]) {
      await resize(width);
      await settleSidebar(page);
    }
    const frames = await trace.evaluate((probe) => probe.stop());
    await trace.dispose();
    await test.info().attach('native-resize', {
      body: JSON.stringify(frames, null, 2),
      contentType: 'application/json',
    });
    const offset = Math.max(
      ...frames.map(({ left, rail }) => Math.max(Math.abs(left), Math.abs(rail))),
    );
    const gap = Math.max(...frames.map(({ gap }) => Math.abs(gap)));
    const widths = [...new Set(frames.map(({ width }) => width))];
    console.log('Sidebar resize', { samples: frames.length, widths, offset, gap });
    expect(widths.length).toBeGreaterThan(2);
    expect.soft(offset).toBeLessThan(1);
    expect.soft(gap).toBeLessThan(1);

    const reversal = await sampleSidebar(page);
    for (let index = 0; index < 4; index++) {
      await page.keyboard.press('Control+b');
      await page.evaluate(() => new Promise(requestAnimationFrame));
    }
    await settleSidebar(page);
    const toggles = await reversal.evaluate((probe) => probe.stop());
    await reversal.dispose();
    expect(toggles.some(({ transitions }) => transitions.includes('--sidebar-open'))).toBe(true);
    expect(Math.max(...toggles.map((frame) => Math.abs(frame.left - frame.rail)))).toBeLessThan(1);
    await expect(sidebar).toBeVisible();
    await resize(760);
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce' });
    await page.evaluate(() => {
      document.documentElement.dataset.motion = 'reduced';
    });
    await settleSidebar(page);
    await expect(page.locator('.app-shell')).toHaveCSS('transition-duration', '0s');
    const reduced = await sampleSidebar(page);
    await page.keyboard.press('Control+b');
    await expect(sidebar).toBeHidden();
    await page.keyboard.press('Control+b');
    await expect(sidebar).toBeVisible();
    await settleSidebar(page);
    const instant = await reduced.evaluate((probe) => probe.stop());
    await reduced.dispose();
    expect(instant.every(({ transitions }) => !transitions.includes('--sidebar-open'))).toBe(true);
    expect(Math.abs(instant.at(-1)!.left)).toBeLessThan(1);
    await expect(input).toHaveValue('保留视窗调整前的草稿');
  } finally {
    await shutdownProjectDesktop(desktop);
  }
});
