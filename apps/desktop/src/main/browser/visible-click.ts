import type { WebContents } from 'electron';
import clickScript from '../../../browser-assets/connector/click-target.js?raw';

const clickFunction = `function(origin, mask, hit) {
  if (!this.isConnected || this.ownerDocument.location.origin !== origin ||
      this.matches(mask) || typeof this.click !== 'function') return false;
  ${clickScript}
  return horaeClickTarget(this, hit);
}`;

interface ClickTarget {
  objectId: string;
  context: number;
  frame: string;
  nested: boolean;
  origin: string;
  mask: string;
}

/** An iframe's local elementFromPoint cannot see an overlay in its embedding page.
 * Chromium's compositor resolves a root-viewport coordinate to the deepest frame.
 * Resolve only hits from the original target frame, in its existing isolated world.
 */
export async function clickVisibleReference(
  wc: WebContents,
  target: ClickTarget,
): Promise<boolean> {
  const send = (method: string, params: Record<string, unknown>) =>
    wc.debugger.sendCommand(method, params);
  const activate = async (hit?: string): Promise<boolean | 'miss'> => {
    const call = await send('Runtime.callFunctionOn', {
      objectId: target.objectId,
      functionDeclaration: clickFunction,
      arguments: [
        { value: target.origin },
        { value: target.mask },
        hit ? { objectId: hit } : { value: null },
      ],
      returnByValue: true,
      userGesture: true,
    });
    if (call.exceptionDetails) throw new Error('网页在检查点击目标时发生变化');
    const result: unknown = call.result.value;
    if (result === 'miss' || result === true || result === false) return result;
    throw new Error(typeof result === 'string' ? result : '无法确认点击目标');
  };
  if (!target.nested) return (await activate()) === true;
  await send('DOM.scrollIntoViewIfNeeded', { objectId: target.objectId });
  const { quads } = (await send('DOM.getContentQuads', { objectId: target.objectId })) as {
    quads: Array<[number, number, number, number, number, number, number, number]>;
  };
  for (const [ax, ay, bx, by, cx, cy, dx, dy] of quads) {
    for (const fy of [0.5, 0.1, 0.9]) {
      for (const fx of [0.5, 0.1, 0.9]) {
        const x = Math.round((ax + (bx - ax) * fx) * (1 - fy) + (dx + (cx - dx) * fx) * fy);
        const y = Math.round((ay + (by - ay) * fx) * (1 - fy) + (dy + (cy - dy) * fx) * fy);
        const hit = await send('DOM.getNodeForLocation', { x, y }).catch(() => null);
        if (hit?.frameId !== target.frame) continue;
        const resolved = await send('DOM.resolveNode', {
          backendNodeId: hit.backendNodeId,
          executionContextId: target.context,
        }).catch(() => null);
        const objectId = resolved?.object?.objectId;
        if (!objectId) continue;
        try {
          const result = await activate(objectId);
          if (result !== 'miss') return result;
        } finally {
          await send('Runtime.releaseObject', { objectId }).catch(() => {});
        }
      }
    }
  }
  throw new Error('元素被遮挡或不在可点击区域');
}
