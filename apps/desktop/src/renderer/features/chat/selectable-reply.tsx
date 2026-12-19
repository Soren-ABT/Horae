import { Component } from 'react';
import { ChatContent } from './chat-content.js';
import { showNewText } from './stream-ink.js';

type Props = { id: string; text: string; streaming: boolean };
type SelectionOffsets = { anchor: number; focus: number; selected: string };

function offsetIn(root: Element, node: Node, offset: number) {
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, offset);
  return range.toString().length;
}

function pointAt(root: Element, offset: number): [Node, number] | undefined {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = node.textContent?.length ?? 0;
    if (offset <= size) return [node, offset];
    offset -= size;
  }
}

/** React can replace a selected text node when a streaming Markdown block changes shape. */
export class SelectableReply extends Component<
  Props,
  Record<never, never>,
  SelectionOffsets | null
> {
  private clearInk: (() => void) | undefined;

  componentDidMount() {
    if (this.props.streaming) this.clearInk = showNewText(this.props.id, '', this.props.text);
  }

  componentWillUnmount() {
    this.clearInk?.();
  }

  getSnapshotBeforeUpdate(previous: Props): SelectionOffsets | null {
    if (previous.text === this.props.text && previous.streaming === this.props.streaming)
      return null;
    const selection = document.getSelection();
    const root = document.getElementById(this.props.id);
    if (
      !selection ||
      selection.isCollapsed ||
      !selection.anchorNode ||
      !selection.focusNode ||
      !root?.contains(selection.anchorNode) ||
      !root.contains(selection.focusNode)
    )
      return null;
    return {
      anchor: offsetIn(root, selection.anchorNode, selection.anchorOffset),
      focus: offsetIn(root, selection.focusNode, selection.focusOffset),
      selected: selection.toString(),
    };
  }

  componentDidUpdate(
    previous: Props,
    _state: Record<never, never>,
    before: SelectionOffsets | null,
  ) {
    if (previous.text !== this.props.text || !this.props.streaming) {
      this.clearInk?.();
      this.clearInk =
        this.props.streaming && !before
          ? showNewText(this.props.id, previous.text, this.props.text)
          : undefined;
    }
    if (!before) return;
    const root = document.getElementById(this.props.id);
    const selection = document.getSelection();
    if (!root || !selection || selection.toString() === before.selected) return;
    const { anchor, focus } = before;
    if (
      root.textContent.slice(Math.min(anchor, focus), Math.max(anchor, focus)) !== before.selected
    )
      return;
    const start = pointAt(root, anchor),
      end = pointAt(root, focus);
    if (start && end) selection.setBaseAndExtent(start[0], start[1], end[0], end[1]);
  }

  render() {
    return <ChatContent {...this.props} />;
  }
}
