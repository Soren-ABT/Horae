import { observeCondition } from './observe.js';
const source = /\bEdg\//.test(navigator.userAgent) ? 'edge' : 'chrome';
let port;
let profile;
let name;
let connecting;
const shares = new Map();
const capabilities = ['observe', 'guardedClick'];
async function connect() {
  if (port) return port;
  if (connecting) return connecting;
  connecting = (async () => {
    const saved = await chrome.storage.local.get(['profile', 'name']);
    profile = saved.profile || crypto.randomUUID();
    name = saved.name || (source === 'edge' ? 'Edge' : 'Chrome') + ' · ' + profile.slice(0, 6);
    await chrome.storage.local.set({ profile, name });
    const native = chrome.runtime.connectNative('com.horae.' + source);
    port = native;
    native.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === native) {
        port = undefined;
        shares.clear();
      }
    });
    native.onMessage.addListener((message) => {
      if (message.type === 'request') void execute(message, native);
    });
    native.postMessage({ type: 'hello', source, profile, name, capabilities });
    return native;
  })();
  try {
    return await connecting;
  } finally {
    connecting = undefined;
  }
}
function publish() {
  port?.postMessage({
    type: 'tabs',
    tabs: [...shares.values()].map(({ tab, url, title }) => ({ id: String(tab), url, title })),
  });
}
async function info(tab) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: tab },
    func: () => ({ url: location.href, title: document.title }),
  });
  return r.result;
}
async function run(s, action, args) {
  if (shares.get(s.tab) !== s) throw Error('共享已撤销');
  const target = { tabId: s.tab };
  await chrome.scripting.executeScript({ target, files: ['click-target.js', 'page.js'] });
  const [result] = await chrome.scripting.executeScript({
    target,
    func: async (action, origin, args) => {
      try {
        return { value: await globalThis.horaePage(action, origin, args) };
      } catch (error) {
        return { failure: error instanceof Error ? error.message : String(error) };
      }
    },
    args: [action, s.origin, args],
  });
  if (result.error) throw Error(result.error.message || '网页操作失败');
  if (result.result?.failure) throw Error(result.result.failure);
  if (result.result?.value === undefined) throw Error('网页或引用已失效');
  return result.result.value;
}
async function snapshotPage(s, page, command) {
  const snap = await run(s, command, { document: page.document });
  if (s.document !== snap.document) {
    s.refs.clear();
    s.document = snap.document;
  }
  const lines = snap.elements.map((el) => {
    let ref = s.refs.get(el.ref);
    if (!ref) {
      ref = 'e' + ++s.counter;
      s.refs.set(el.ref, ref);
    }
    return '[' + ref + '] ' + el.role + ' ' + JSON.stringify(el.label);
  });
  return { ...page, text: lines.join('\n') + '\n\n' + snap.text };
}
async function nodeAction(s, page, cmd) {
  const node = [...s.refs].find(([, ref]) => ref === cmd.ref)?.[0];
  if (!node || s.document !== page.document) throw Error('引用失效，请重新读取页面');
  await run(s, cmd.command, { ...cmd, ref: node, document: s.document });
}
async function batch(s, page, actions) {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 8)
    throw Error('批量操作数量无效');
  const values = [];
  for (const step of actions) {
    if ((await run(s, 'info', {})).document !== page.document)
      throw Error('页面已改变，已完成 ' + values.length + ' 步');
    if (step.command === 'click') {
      await nodeAction(s, page, step);
      values.push('OK');
    } else if (step.command === 'scroll') {
      await run(s, 'scroll', { ...step, document: page.document });
      values.push('OK');
    } else if (step.command === 'snapshot')
      values.push((await snapshotPage(s, page, 'snapshot')).text);
    else throw Error('不支持的批量操作');
  }
  return { ...page, text: JSON.stringify(values).slice(0, 18000) };
}
async function navigate(s, target) {
  if (new URL(target).origin !== s.origin) throw Error('请在新站点重新共享页面');
  await chrome.tabs.update(s.tab, { url: target });
  for (let i = 0; i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (shares.get(s.tab) !== s) throw Error('共享已撤销');
    const tab = await chrome.tabs.get(s.tab);
    if (tab.status === 'complete' && tab.url !== undefined && new URL(tab.url).origin === s.origin)
      return run(s, 'info', {});
  }
  throw Error('导航结果待核实');
}
async function siteRead(s, page, cmd) {
  if (s.origin !== 'https://github.com') throw Error('需要 GitHub 页面');
  const target = new URL(page.url);
  if (cmd.operation === 'github.search') {
    target.pathname = '/search';
    target.search = '';
    target.searchParams.set('q', cmd.query ?? '');
    target.searchParams.set('type', 'repositories');
  } else {
    const [owner, repo] = target.pathname.split('/').filter(Boolean);
    if (!owner || !repo) throw Error('请先打开仓库');
    target.pathname = '/' + owner + '/' + repo + '/issues';
    target.search = '?q=is%3Aissue+is%3Aopen';
  }
  target.hash = '';
  const current = await navigate(s, target.href);
  return {
    ...current,
    text: JSON.stringify(await run(s, 'githubLinks', { ...cmd, document: current.document })),
  };
}
async function execute(m, native) {
  try {
    const s = shares.get(Number(m.tab));
    if (!s) throw Error('共享已结束');
    const cmd = m.command;
    if (cmd.command === 'release') {
      if (s.task && s.task !== m.task) throw Error('标签已移交');
      shares.delete(s.tab);
      publish();
      native.postMessage({ type: 'result', id: m.id, ok: true, value: {} });
      return;
    }
    if (cmd.command === 'bind') {
      if (s.task && s.task !== m.task) throw Error('标签已由其他任务使用');
      const page = await info(s.tab);
      if (shares.get(s.tab) !== s || new URL(page.url).origin !== s.origin)
        throw Error('共享已改变');
      s.task = m.task;
      s.refs.clear();
      native.postMessage({ type: 'result', id: m.id, ok: true, value: page });
      return;
    }
    if (!s.task || s.task !== m.task) throw Error('标签未授权给此任务');
    const page = await run(s, 'info', {});
    if (page.challenge) {
      shares.delete(s.tab);
      publish();
      throw Error('该页需要登录或验证，请手动完成后重新共享');
    }
    if (cmd.document && cmd.document !== page.document) throw Error('确认后网页已改变');
    let value;
    if (cmd.command === 'navigate' || cmd.command === 'open') {
      value = new URL(cmd.url).href === page.url ? page : await navigate(s, cmd.url);
    } else if (cmd.command === 'info') {
      value = page;
    } else if (cmd.command === 'observe') {
      const [sample] = await chrome.scripting.executeScript({
        target: { tabId: s.tab },
        func: observeCondition,
        args: [s.origin, cmd.condition],
      });
      if (!sample?.result) throw Error('无法观察共享页面');
      value = sample.result;
    } else if (cmd.command === 'batch') {
      value = await batch(s, page, cmd.actions);
    } else if (cmd.command === 'site') {
      value = await siteRead(s, page, cmd);
    } else if (cmd.command === 'snapshot' || cmd.command === 'diagnose') {
      value = await snapshotPage(s, page, cmd.command);
    } else if (cmd.command === 'click' || cmd.command === 'type') {
      await nodeAction(s, page, cmd);
      value = page;
    } else if (cmd.command === 'screenshot') {
      const css =
        'input[type=password i],input[autocomplete*="password" i],input[autocomplete~="one-time-code" i],input[autocomplete^="cc-" i],iframe,frame,object,embed{visibility:hidden!important}';
      const style = { target: { tabId: s.tab }, css, origin: 'USER' };
      const debuggee = { tabId: s.tab };
      await chrome.debugger.attach(debuggee, '1.3');
      try {
        await chrome.scripting.insertCSS(style);
        if (shares.get(s.tab) !== s || (await run(s, 'info', {})).document !== page.document)
          throw Error('页面已改变');
        const image = await chrome.debugger.sendCommand(debuggee, 'Page.captureScreenshot', {
          format: 'jpeg',
          quality: 55,
        });
        if (image.data.length > 850000 || (await run(s, 'info', {})).document !== page.document)
          throw Error('截图超过大小限制或页面已改变');
        value = { ...page, image: image.data };
      } finally {
        await chrome.scripting.removeCSS(style).catch(() => {});
        await chrome.debugger.detach(debuggee).catch(() => {});
      }
    } else {
      value = {
        ...page,
        text: JSON.stringify(await run(s, cmd.command, { ...cmd, document: page.document })).slice(
          0,
          18000,
        ),
      };
    }
    if (shares.get(s.tab) !== s) throw Error('共享已撤销');
    native.postMessage({ type: 'result', id: m.id, ok: true, value });
  } catch (error) {
    native.postMessage({
      type: 'result',
      id: m.id,
      ok: false,
      error: String(error.message).slice(0, 400),
    });
  }
}
chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  (async () => {
    await connect();
    if (m.action === 'rename' && m.name.trim()) {
      name = m.name.trim().slice(0, 80);
      await chrome.storage.local.set({ name });
      port.postMessage({ type: 'hello', source, profile, name, capabilities });
    }
    if (m.action === 'share') {
      const p = await info(m.tab);
      if (!/^https?:\/\//i.test(p.url)) throw Error('只能共享 HTTP 或 HTTPS 网页');
      if (!shares.has(m.tab))
        shares.set(m.tab, {
          tab: m.tab,
          ...p,
          origin: new URL(p.url).origin,
          counter: 0,
          refs: new Map(),
        });
      publish();
    }
    if (m.action === 'release') {
      shares.delete(m.tab);
      publish();
    }
    return { name, shared: shares.has(m.tab), task: shares.get(m.tab)?.task };
  })().then(
    (result) => reply(result),
    (e) => reply({ error: e.message }),
  );
  return true;
});
chrome.tabs.onRemoved.addListener((id) => {
  if (shares.delete(id)) publish();
});
chrome.tabs.onUpdated.addListener((id, change) => {
  const s = shares.get(id);
  if (!s || !change.url) return;
  if (new URL(change.url).origin !== s.origin) shares.delete(id);
  else s.url = change.url;
  publish();
});
chrome.runtime.onStartup.addListener(() => connect().catch(() => {}));
