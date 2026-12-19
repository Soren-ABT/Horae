(() => {
  if (globalThis.horaePage) return;
  const doc = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
  const ids = new WeakMap();
  const nodes = new Map();
  let next = 0;
  const secret =
    'input[type=password i],input[autocomplete~="one-time-code" i],input[autocomplete*="password" i],input[autocomplete^="cc-" i]';
  function snapshot() {
    const elements = [];
    for (const el of document.querySelectorAll(
      'a[href],button,input,textarea,select,[role=button],[role=link],[contenteditable=true]',
    )) {
      if (!el.getClientRects().length) continue;
      let ref = ids.get(el);
      if (!ref) {
        ref = ++next;
        ids.set(el, ref);
        nodes.set(ref, new WeakRef(el));
      }
      const label = el.matches(secret)
        ? '受保护的输入框'
        : (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '')
            .trim()
            .slice(0, 160);
      elements.push({ ref, role: el.getAttribute('role') || el.tagName.toLowerCase(), label });
      if (elements.length === 200) break;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT),
      chunks = [];
    let size = 0;
    while (walker.nextNode() && size < 9500) {
      const p = walker.currentNode.parentElement;
      if (
        !p ||
        p.closest('textarea,script,style,select,[contenteditable],[hidden]') ||
        !p.getClientRects().length
      )
        continue;
      const t = walker.currentNode.textContent.trim().slice(0, 9500 - size);
      if (t) {
        chunks.push(t);
        size += t.length + 1;
      }
    }
    return { elements, text: chunks.join('\n') };
  }
  globalThis.horaePage = async (action, expected, args) => {
    if (location.origin !== expected || (args.document && args.document !== doc))
      throw Error('网页或引用已改变');
    const challenge = Array.from(
      document.querySelectorAll(
        'iframe[src*="recaptcha/api2/bframe"],iframe[src*="hcaptcha.com"][title*="challenge"],input[autocomplete="one-time-code"],form input[autocomplete="current-password"]',
      ),
    ).some((el) => el.getClientRects().length > 0);
    if (challenge && action !== 'info') throw Error('请接管页面完成验证');
    switch (action) {
      case 'info':
        return { document: doc, url: location.href, title: document.title, challenge };
      case 'snapshot':
      case 'diagnose':
        return { document: doc, ...snapshot() };
      case 'click':
      case 'type': {
        const el = nodes.get(args.ref)?.deref();
        if (!el?.isConnected) throw Error('元素引用已失效');
        if (el.matches(secret + ',input[type=file],a[download]'))
          throw Error('此操作请在原标签手动完成');
        if (action === 'click') {
          const result = horaeClickTarget(el, null, true);
          if (result !== true) throw Error(result || '元素引用已失效');
          return true;
        }
        el.scrollIntoView({ block: 'center' });
        el.focus();
        if (!(
          el instanceof HTMLInputElement ||
          el instanceof HTMLTextAreaElement ||
          el.isContentEditable
        ))
          throw Error('字段不可填写');
        if (el.isContentEditable) el.textContent = args.text;
        else el.value = args.text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (args.submit && el.form) el.form.requestSubmit();
        return true;
      }
      case 'press': {
        const el = document.activeElement;
        if (!el || el.matches(secret + ',input[type=file]')) throw Error('请手动完成输入');
        if (args.key === 'Enter' && el.form) {
          el.form.requestSubmit();
          return true;
        }
        el.dispatchEvent(new KeyboardEvent('keydown', { key: args.key, bubbles: true }));
        el.dispatchEvent(new KeyboardEvent('keyup', { key: args.key, bubbles: true }));
        return true;
      }
      case 'scroll':
        window.scrollBy(0, 600 * args.pages * (args.direction === 'up' ? -1 : 1));
        return true;
      case 'githubLinks': {
        if (location.origin !== 'https://github.com') throw Error('需要 GitHub 页面');
        const pattern =
          args.operation === 'github.search'
            ? /^\/[^/]+\/[^/]+\/?$/
            : /^\/[^/]+\/[^/]+\/issues\/\d+$/;
        const found = new Map();
        for (const link of document.querySelectorAll('main a[href],[role="main"] a[href]')) {
          if (
            link.origin === location.origin &&
            pattern.test(link.pathname) &&
            link.innerText.trim()
          )
            found.set(link.href, link.innerText.trim().slice(0, 180));
          if (found.size >= 30) break;
        }
        return [...found].map(([url, title]) => ({ url, title }));
      }
      case 'tools':
      case 'invoke': {
        const ctx = document.modelContext;
        if (!ctx?.getTools) return { available: false, tools: [] };
        const tools = (await ctx.getTools()).filter(
          (t) => !t.origin || t.origin === location.origin,
        );
        if (action === 'tools')
          return {
            available: true,
            tools: tools.slice(0, 30).map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          };
        const tool = tools.find((t) => t.name === args.name);
        if (!tool) throw Error('工具已失效');
        return await ctx.executeTool(tool, JSON.parse(args.input));
      }
      default:
        throw Error('不支持此操作');
    }
  };
})();
