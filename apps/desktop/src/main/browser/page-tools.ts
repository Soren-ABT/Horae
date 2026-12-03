import { dialog, type WebContents } from 'electron';
import type { BrowserCommand } from '../../../../../packages/contracts/src/browser.js';
import type { BrowserRuntime, OwnedPage } from './browser-runtime.js';

interface WebTool {
  name: string;
  description?: string;
  origin?: string;
  inputSchema?: unknown;
}
interface ModelContext {
  getTools: () => Promise<WebTool[]>;
  executeTool: (tool: WebTool, input: object) => Promise<unknown>;
}
async function websiteTool(expected: string, name: string | null, input: object) {
  if (location.href !== expected) throw new Error('页面已改变');
  const ctx = (document as Document & { modelContext?: ModelContext }).modelContext;
  if (!ctx?.getTools) return { available: false, tools: [] };
  const tools = (await ctx.getTools()).filter((t) => !t.origin || t.origin === location.origin);
  if (name === null)
    return {
      available: true,
      tools: tools.slice(0, 40).map((t) => ({
        name: t.name,
        description: t.description?.slice(0, 300),
        inputSchema: t.inputSchema,
        origin: location.origin,
      })),
    };
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error('网站工具已失效');
  return await ctx.executeTool(tool, input);
}
export async function documentKey(wc: WebContents) {
  const { frameTree } = await wc.debugger.sendCommand('Page.getFrameTree');
  return String(frameTree.frame.id) + '/' + String(frameTree.frame.loaderId);
}
export async function siteTool(
  runtime: BrowserRuntime,
  page: OwnedPage,
  command: Extract<BrowserCommand, { command: 'tools' | 'invoke' }>,
) {
  const wc = page.contents,
    url = wc.getURL();
  const allowed = () =>
    runtime.library.preferences.siteTools &&
    !runtime.library.blocked(page.profile, url, 'tools') &&
    !page.paused &&
    runtime.library.preferences.control;
  if (!allowed()) throw new Error('该网站的工具已关闭');
  const version = await documentKey(wc);
  let name: string | null = null;
  let input: object = {};
  if (command.command === 'invoke') {
    name = command.name;
    input = JSON.parse(command.input);
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new Error('网站工具需要 JSON 对象');
    const prompt = await dialog.showMessageBox({
      type: 'question',
      message: '允许当前网站执行工具 ' + name + '？',
      detail: new URL(url).origin + '\n' + command.input,
      buttons: ['执行本次调用', '取消'],
      cancelId: 1,
      defaultId: 1,
    });
    if (prompt.response !== 0) throw new Error('用户取消网站工具调用');
  }
  if (!allowed() || wc.getURL() !== url || (await documentKey(wc)) !== version)
    throw new Error('网页或授权已经改变');
  const code =
    '(' +
    websiteTool.toString() +
    ')(' +
    [url, name, input].map((v) => JSON.stringify(v)).join(',') +
    ')';
  return JSON.stringify(await wc.executeJavaScriptInIsolatedWorld(801, [{ code }]));
}
export async function selectHistory(
  runtime: BrowserRuntime,
  id: string,
  command: Extract<BrowserCommand, { command: 'history' }>,
) {
  if (runtime.library.preferences.historyAccess !== 'ask') throw new Error('历史查询已禁止');
  const p = runtime.library.profile(id),
    since = Date.now() - command.days * 86400000;
  const query = command.query.toLocaleLowerCase();
  const hits = p.history
    .filter(
      (v) =>
        Date.parse(v.at) >= since &&
        (!command.site || new URL(v.url).origin === command.site) &&
        (v.title + ' ' + v.url).toLocaleLowerCase().includes(query),
    )
    .slice(0, 12);
  const approval = await dialog.showMessageBox({
    type: 'question',
    message: '向当前任务提供浏览记录？',
    detail:
      p.name +
      ' · 最近 ' +
      command.days +
      ' 天 · ' +
      (command.site ?? '所有站点') +
      '\n搜索 ' +
      command.query,
    buttons: ['选择结果', '取消'],
    defaultId: 1,
    cancelId: 1,
  });
  if (approval.response !== 0) throw new Error('用户取消历史查询');
  const selected = [];
  for (const hit of hits) {
    const choice = await dialog.showMessageBox({
      message: hit.title || hit.url,
      detail: hit.at + '\n' + hit.url,
      buttons: ['提供这条', '跳过', '结束选择'],
      defaultId: 1,
      cancelId: 2,
    });
    if (runtime.library.preferences.historyAccess !== 'ask') throw new Error('历史查询授权已关闭');
    if (choice.response === 2) break;
    if (choice.response === 0 && p.history.some((v) => v.id === hit.id))
      selected.push({ title: hit.title, url: hit.url, at: hit.at });
  }
  return JSON.stringify(selected);
}
function githubResults(kind: string) {
  const regex = kind === 'github.search' ? /^\/[^/]+\/[^/]+\/?$/ : /^\/[^/]+\/[^/]+\/issues\/\d+$/;
  const links = document.querySelectorAll<HTMLAnchorElement>('main a[href], [role="main"] a[href]');
  const found = new Map<string, string>();
  for (const a of links) {
    if (
      a.origin !== location.origin ||
      !regex.test(a.pathname) ||
      !a.innerText.trim() ||
      found.has(a.href)
    )
      continue;
    found.set(a.href, a.innerText.trim().slice(0, 180));
    if (found.size >= 30) break;
  }
  return [...found].map(([url, title]) => ({ title, url }));
}
export async function githubRead(
  page: OwnedPage,
  operation: 'github.search' | 'github.issues',
  query: string,
) {
  const wc = page.contents,
    location = new URL(wc.getURL());
  if (location.origin !== 'https://github.com') throw new Error('此站点包仅适用于 github.com');
  let url: URL;
  if (operation === 'github.search') {
    url = new URL('/search', location);
    url.searchParams.set('q', query);
    url.searchParams.set('type', 'repositories');
  } else {
    const parts = location.pathname.split('/').filter(Boolean);
    if (parts.length < 2) throw new Error('请先打开目标仓库');
    url = new URL('/' + parts[0] + '/' + parts[1] + '/issues', location);
    url.searchParams.set('q', 'is:issue is:open');
  }
  await wc.loadURL(url.href);
  if (page.paused || new URL(wc.getURL()).origin !== location.origin)
    throw new Error('页面控制已移交');
  return JSON.stringify(
    await wc.executeJavaScriptInIsolatedWorld(801, [
      { code: '(' + githubResults.toString() + ')(' + JSON.stringify(operation) + ')' },
    ]),
  );
}
