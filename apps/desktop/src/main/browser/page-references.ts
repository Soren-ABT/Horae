import type { WebContents } from 'electron';
import { clickVisibleReference } from './visible-click.js';
import {
  browserOriginAllowed,
  BROWSER_LIMITS,
} from '../../../../../packages/contracts/src/browser.js';

interface FrameTree {
  frame: { id: string; loaderId: string; url: string };
  childFrames?: FrameTree[];
}
interface AxNode {
  ignored?: boolean;
  backendDOMNodeId?: number;
  role?: { value?: string };
  name?: { value?: string };
}
interface NodeRef {
  frame: string;
  document: string;
  node: number;
  origin: string;
}
const controls = new Set([
  'button',
  'link',
  'textfield',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'menuitem',
  'listboxoption',
]);
const sensitive =
  'input[type="password" i],input[autocomplete~="one-time-code" i],input[autocomplete~="current-password" i],input[autocomplete~="new-password" i],input[autocomplete^="cc-" i]';

function readText() {
  const tree = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const chunks: string[] = [];
  let length = 0;
  while (tree.nextNode() && length < 16000) {
    const parent = tree.currentNode.parentElement;
    if (
      !parent ||
      parent.closest(
        'script,style,noscript,template,input,textarea,[contenteditable],select,[hidden],[aria-hidden="true"]',
      ) ||
      !parent.getClientRects().length
    )
      continue;
    const text = (tree.currentNode.textContent ?? '').trim().slice(0, 16000 - length);
    if (text) {
      chunks.push(text);
      length += text.length + 1;
    }
  }
  return chunks.join('\n');
}
function operate(this: HTMLElement, origin: string, action: string, text: string, mask: string) {
  if (!this.isConnected || this.ownerDocument.location.origin !== origin) return false;
  const fileInput = this instanceof HTMLInputElement && this.type === 'file';
  if (action === 'upload') return fileInput;
  if (fileInput || this.matches(mask)) return false;
  if (!(
    this instanceof HTMLInputElement ||
    this instanceof HTMLTextAreaElement ||
    this.isContentEditable
  ))
    return false;
  this.focus();
  if (this.isContentEditable) this.textContent = text;
  else
    Object.getOwnPropertyDescriptor(
      this instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      'value',
    )?.set?.call(this, text);
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}
export class PageReferences {
  private next = 0;
  private readonly ids = new Map<string, string>();
  private readonly refs = new Map<string, NodeRef>();
  constructor(private wc: WebContents) {}
  private send(method: string, params?: Record<string, unknown>) {
    return this.wc.debugger.sendCommand(method, params);
  }
  private async frames(origins: string[]) {
    const { frameTree } = (await this.send('Page.getFrameTree')) as { frameTree: FrameTree };
    const result: FrameTree['frame'][] = [];
    function visit(tree: FrameTree) {
      if (!browserOriginAllowed(tree.frame.url, origins)) return;
      result.push(tree.frame);
      tree.childFrames?.forEach(visit);
    }
    visit(frameTree);
    return result;
  }
  private async world(frameId: string) {
    const { executionContextId } = await this.send('Page.createIsolatedWorld', {
      frameId,
      worldName: 'horae.browser',
    });
    return executionContextId as number;
  }
  private ref(frame: FrameTree['frame'], node: number) {
    const key = JSON.stringify([frame.id, frame.loaderId, node]);
    let id = this.ids.get(key);
    if (!id) {
      id = 'e' + ++this.next;
      this.ids.set(key, id);
      this.refs.set(id, {
        frame: frame.id,
        document: frame.loaderId,
        node,
        origin: new URL(frame.url).origin,
      });
    }
    return id;
  }
  invalidate() {
    this.ids.clear();
    this.refs.clear();
  }
  async snapshot(origins: string[]) {
    const frames = await this.frames(origins);
    if (!frames.length) throw new Error('页面已离开授权来源');
    const elements: string[] = [];
    const texts: string[] = [];
    for (const frame of frames) {
      if (elements.length >= BROWSER_LIMITS.elements) break;
      const tree = (await this.send('Accessibility.getFullAXTree', { frameId: frame.id }).catch(
        (error) => {
          if (frame === frames[0]) throw error;
          return null;
        },
      )) as { nodes: AxNode[] } | null;
      if (!tree) continue;
      const { nodes } = tree;
      const contextId = await this.world(frame.id);
      const text = await this.send('Runtime.evaluate', {
        contextId,
        expression: '(' + readText.toString() + ')()',
        returnByValue: true,
      });
      texts.push(String(text.result.value ?? '').slice(0, 16000));
      for (const ax of nodes) {
        const role = (ax.role?.value ?? '').toLowerCase();
        if (ax.ignored || !ax.backendDOMNodeId || !controls.has(role)) continue;
        const backendNodeId = ax.backendDOMNodeId;
        const described = await this.send('DOM.describeNode', { backendNodeId }).catch(() => null);
        if (!described?.node) continue;
        const { node } = described;
        const attrs = new Map<string, string>();
        const pairs: string[] = node.attributes ?? [];
        for (let i = 0; i + 1 < pairs.length; i += 2) attrs.set(pairs[i]!, pairs[i + 1]!);
        const secret =
          attrs.get('type')?.toLowerCase() === 'password' ||
          /(password|one-time-code|cc-)/i.test(attrs.get('autocomplete') ?? '');
        const name = secret ? '受保护的输入框' : (ax.name?.value ?? '').slice(0, 160);
        elements.push(
          '[' + this.ref(frame, backendNodeId) + '] ' + role + ' ' + JSON.stringify(name),
        );
        if (elements.length >= BROWSER_LIMITS.elements) break;
      }
    }
    if ((await this.frames(origins))[0]?.loaderId !== frames[0]?.loaderId)
      throw Error('快照期间网页已改变，请重新读取');
    return {
      url: this.wc.getURL(),
      title: this.wc.getTitle(),
      elements,
      text: texts.join('\n').slice(0, 16000),
    };
  }
  async act(
    ref: string,
    origins: string[],
    action: 'click' | 'type' | 'upload',
    text = '',
    file?: string,
  ) {
    const item = this.refs.get(ref);
    if (!item) return false;
    const frames = await this.frames(origins);
    const current = frames.find(
      (f) =>
        f.id === item.frame &&
        f.loaderId === item.document &&
        new URL(f.url).origin === item.origin,
    );
    if (!current) return false;
    const context = await this.world(current.id);
    const resolved = await this.send('DOM.resolveNode', {
      backendNodeId: item.node,
      executionContextId: context,
    }).catch(() => null);
    if (!resolved?.object?.objectId) return false;
    const { object } = resolved;
    try {
      if (action === 'click')
        return await clickVisibleReference(this.wc, {
          objectId: object.objectId,
          context,
          frame: current.id,
          nested: current.id !== frames[0]?.id,
          origin: item.origin,
          mask: sensitive + ',input[type=file i]',
        });
      const value = await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: operate.toString(),
        arguments: [item.origin, action, text, sensitive].map((value) => ({ value })),
        returnByValue: true,
        userGesture: true,
      });
      if (value.result.value !== true) return false;
      if (file && action === 'upload')
        await this.send('DOM.setFileInputFiles', { files: [file], objectId: object.objectId });
      return true;
    } finally {
      await this.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});
    }
  }
}
export async function maskedCapture(wc: WebContents) {
  const css = await wc.insertCSS(
    sensitive + ',iframe,frame,object,embed { visibility: hidden !important; }',
    { cssOrigin: 'user' },
  );
  try {
    await wc.executeJavaScriptInIsolatedWorld(801, [
      {
        code: 'new Promise(resolve => {setTimeout(resolve,150);requestAnimationFrame(()=>requestAnimationFrame(resolve));})',
      },
    ]);
    return await wc.capturePage(undefined, { stayHidden: true });
  } finally {
    if (!wc.isDestroyed()) await wc.removeInsertedCSS(css).catch(() => {});
  }
}
