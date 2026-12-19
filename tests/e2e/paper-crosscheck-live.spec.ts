import { _electron as electron, expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PaperService } from '../../packages/control/src/paper-service.js';
import { callScholarlyMcp } from '../../packages/control/src/scholarly-mcp.js';
import type { KernelClient } from '../../packages/kernel/src/index.js';
import { readMcpServer } from '../../packages/kernel/src/mcp-registry.js';
import { McpTaskGrants } from '../../packages/kernel/src/mcp-task-grants.js';
import { executeReleasedMcpTool } from '../../packages/kernel/src/mcp-tool-runner.js';
import { PaperLibrary } from '../../packages/kernel/src/paper-library.js';
import { branchFixture, proposal } from '../helpers/backend-branches.js';
import { evidenceDirectory } from './helpers/evidence.js';
import { electronProcessExit } from './helpers/electron-process.js';

const title = 'Deep Residual Learning for Image Recognition';
const name = '残差网络文献核查';
const require = createRequire(import.meta.url);

async function search(e: ReturnType<typeof branchFixture>) {
  const taskId = randomUUID(),
    now = new Date().toISOString();
  const goal = '核对残差学习这篇论文的预印本和会议版本，把原文收进资料空间。';
  e.engine.userCreate(taskId, { ...e.input, title: name, goal });
  e.store.putRecord('navigation-conversation', taskId, {
    taskId,
    revision: 1,
    title: name,
    pinned: false,
    archived: false,
    projectId: null,
    presetId: null,
    presetRevision: null,
    createdAt: now,
    updatedAt: now,
  });
  const grants = new McpTaskGrants(e.store, e.owner, (id) => e.engine.view(id).task);
  const server = readMcpServer(e.store, 'arxiv')!;
  grants.change({
    action: 'grant',
    taskId,
    serverId: 'arxiv',
    serverRevision: server.revision,
    expectedGrantRevision: null,
    catalogHash: server.catalog!.catalogHash,
    allowedTools: server.config.permittedTools,
  });
  const papers = new PaperLibrary(e.store, e.artifacts, e.owner);
  const service = new PaperService(
    {
      request: async <T>(method: string, args: unknown) => {
        if (method !== 'papers.record') throw new Error('Unexpected operation: ' + method);
        return papers.record(args) as T;
      },
      changed() {},
    },
    e.directory,
    e.artifacts,
  );
  try {
    e.start(taskId);
    e.settle(e.issue(taskId), {
      ...proposal('tool'),
      message: '检索论文原始题录。',
      tool: {
        name: 'mcp.call',
        arguments: {
          serverId: 'arxiv',
          tool: 'search_papers',
          arguments: { query: '"' + title + '"', goal, limit: 5 },
        },
      },
    });
    const released = e.release(taskId),
      descriptor = released.descriptor;
    if (!descriptor || !('mcp' in descriptor)) throw new Error('MCP request was not released');
    const client = {
      request: async (method: string, input: unknown) =>
        method === 'mcp.toolLease' ? grants.lease(input) : e.engine.userToolResult(input),
      putArtifact: async (text: string) => e.artifacts.put(text),
    } as unknown as KernelClient;
    await executeReleasedMcpTool(client, released, descriptor, {
      signal: AbortSignal.timeout(90000),
      mcp: {
        call: (server, call, signal, authorize, scope) =>
          callScholarlyMcp(server.config, call, signal!, (tool, args) =>
            service.invoke(tool, args, scope!, signal!, authorize),
          ),
      },
    });
    const searchId = released.request!.id;
    const card = papers.cards({ taskId, searchId })[0];
    expect(card?.papers.some((p) => p.title === title)).toBe(true);
    return { taskId, searchId };
  } finally {
    service.stop();
    await service.drain();
  }
}

test('live research card verifies registries and imports the original arXiv PDF', async () => {
  test.skip(
    process.env.HORAE_LIVE_PAPERS !== '1',
    'Requires access to scholarly metadata and the open paper.',
  );
  test.setTimeout(300000);
  const e = branchFixture(),
    profile = mkdtempSync(join(tmpdir(), 'horae-live-paper-'));
  const evidence = evidenceDirectory('papers');
  try {
    const { taskId, searchId } = await search(e);
    e.store.releaseOwner(e.owner.id, e.owner.epoch);
    e.store.close();
    const packaged = process.env.HORAE_E2E_WORKBENCH_APP;
    const app = await electron.launch({
      executablePath: packaged || require('electron'),
      args: [...(packaged ? [] : [resolve('apps/desktop')]), '--disable-renderer-backgrounding'],
      env: {
        ...process.env,
        HORAE_E2E: '1',
        HORAE_DATA_DIR: e.directory,
        HORAE_ELECTRON_USER_DATA: profile,
        ...(!packaged && { HORAE_NODE_PATH: process.execPath }),
      },
    });
    const exited = electronProcessExit(app),
      page = await app.firstWindow();
    try {
      await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        window.webContents.setBackgroundThrottling(false);
        window.setContentSize(1440, 960);
      });
      const conversation = page.locator('.conversation-name').filter({ hasText: name });
      await conversation.click();
      const card = page.getByRole('region', { name: /^论文检索 ·/ });
      await card.getByRole('button', { name: '显示论文检索结果' }).click();
      await card.getByRole('button', { name: title, exact: true }).click();
      await card.getByRole('button', { name: '核查来源与相关性' }).click();
      const report = card.getByRole('region', { name: '论文来源与相关性' });
      await expect(report.getByRole('button', { name: /Crossref/ })).toBeVisible({
        timeout: 80000,
      });
      await expect(report.getByRole('button', { name: /DataCite/ })).toBeVisible();
      const records = () =>
        page.evaluate(({ taskId, searchId }) => window.horae.paperCards({ taskId, searchId }), {
          taskId,
          searchId,
        });
      const work = (await records())[0]!;
      const ordinal = work.papers.findIndex((p) => p.title === title) + 1;
      expect(
        work.checks?.[ordinal]?.sources
          .filter((s) => s.status === 'same')
          .map((s) => s.source)
          .sort(),
      ).toEqual(['Crossref', 'DataCite']);
      await card.getByRole('button', { name: '收录到资料库' }).click();
      await expect
        .poll(async () => (await records())[0]?.receipts[work.papers[ordinal - 1]!.id]?.pdfState, {
          timeout: 135000,
        })
        .toBe('saved');
      await expect(card.getByRole('button', { name: 'PDF', exact: true })).toBeEnabled({
        timeout: 80000,
      });
      await expect(card.getByRole('alert')).toHaveCount(0);
      await report.scrollIntoViewIfNeeded();
      const image = await app.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!;
        window.webContents.invalidate();
        await window.capturePage(undefined, { stayHidden: true });
        return (await window.capturePage(undefined, { stayHidden: true }))
          .toPNG()
          .toString('base64');
      });
      writeFileSync(join(evidence, 'live-crossref-datacite.png'), Buffer.from(image, 'base64'));
      await card.getByRole('button', { name: 'PDF', exact: true }).click();
      const reader = page.getByRole('region', { name: 'PDF 资料阅读器', exact: true });
      await expect(reader).toContainText('物理第 1 页');
      await page.getByRole('button', { name: '关闭资料预览', exact: true }).click();
      await page.reload();
      await conversation.click();
      await expect(card).toContainText('已收录到');
      expect((await records())[0]?.checks?.[ordinal]).toEqual(work.checks?.[ordinal]);
      await page.getByRole('button', { name: '打开资料空间', exact: true }).click();
      await page.getByRole('button', { name: /残差网络文献核查 \/ 参考文献/ }).click();
      await expect(page.locator('.library-results')).toContainText(title);
      await expect(
        page.locator('.library-results').getByRole('button', { name: /查看资料 .*\.pdf$/i }),
      ).toBeVisible();
    } finally {
      const close = app.waitForEvent('close', { timeout: 20000 });
      await page.evaluate(() => window.horae.shutdownAndExit());
      await close;
      await exited;
    }
  } finally {
    if (e.store.db.open) e.store.close();
    rmSync(e.directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  }
});
