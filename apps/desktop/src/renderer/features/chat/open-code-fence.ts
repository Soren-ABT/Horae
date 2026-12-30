type Point = { line: number; column: number; offset?: number | undefined };
type Positioned = {
  type: string;
  position?: { start: Point; end: Point } | undefined;
};
type SyntaxNode = Positioned & { children?: (Positioned & { value?: string })[] };
type Parser<File> = (text: string, file: File) => SyntaxNode;
const maxLead = 1024;

/** A top-level, column-zero fence has no container indentation. Until a
 * matching delimiter arrives its body is literal. Parse a short introduction
 * and the opening line with remark, retaining the same component path. */
export function remarkOpenCodeFence<File>(this: { parser: Parser<File> | undefined }) {
  const parse = this.parser;
  if (!parse) return;
  this.parser = (text, file) => {
    if (text.length < 4096) return parse(text, file);
    const opening = /^(`{3,}|~{3,})([\w+#.-]{0,48})[ \t]*\n/m.exec(text.slice(0, maxLead + 128));
    if (!opening) return parse(text, file);
    const bodyStart = opening.index + opening[0].length;
    // Any possible closer, metadata, normalization or math needs the full
    // grammar. This optimization is limited to open live code, never settlement.
    if (
      opening.index > maxLead ||
      (opening.index > 0 && text[opening.index - 1] !== '\n') ||
      opening[2] === 'math' ||
      text.includes(opening[1]!, bodyStart) ||
      /[\0\r]/.test(text)
    )
      return parse(text, file);
    const tree = parse(text.slice(0, bodyStart) + 'x', file);
    const node = tree.children?.at(-1);
    if (
      tree.type !== 'root' ||
      node?.type !== 'code' ||
      node.position?.start.offset !== opening.index ||
      node.position.start.column !== 1 ||
      node.value !== 'x'
    )
      return parse(text, file);
    // mdast removes one final line terminator. Preserve tabs, blank lines,
    // trailing spaces and all embedded markup verbatim.
    node.value = text.slice(bodyStart, text.endsWith('\n') ? -1 : undefined);
    // Positions still refer to the actual source passed to downstream plugins.
    let line = 1;
    let last = -1;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
      line++;
      last = i;
    }
    const end = { line, column: text.length - last, offset: text.length };
    if (tree.position) tree.position.end = end;
    node.position.end = { ...end };
    return tree;
  };
}
