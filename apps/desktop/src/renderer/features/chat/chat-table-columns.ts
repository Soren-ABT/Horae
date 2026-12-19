import { t } from '../../i18n.js';
import type { ExtraProps } from 'react-markdown';

type MarkdownElement = NonNullable<ExtraProps['node']>;
type Parent = { children: readonly { type: string }[] };

const numericValue = /^[+−-]?(?:(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?|\.\d+)(?:\s*%)?$/;
const missingValue = /^(?:[-–—]{1,3}|…|\/|n\/?a|暂无|缺失|未提供)?$/i;
const numericFragment =
  /^(?:[+−-]|[+−-]?(?:(?:0|[1-9]\d*)?\.|[1-9]\d{0,2}(?:,\d{3})*(?:,\d{0,2}|\.)))$/;
const identifierHeader =
  /(?:编号|编码|序号|货号|型号|名称|版本|日期|时刻|时间戳|年份|邮编|账号|电话|\b(?:ids?|sku|codes?|names?|versions?|dates?|years?|phones?|zip)\b|^(?:时间|time)$)/i;
const compactDate = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

function elements(parent: Parent) {
  return parent.children.filter((node): node is MarkdownElement => node.type === 'element');
}

function textOf(element: MarkdownElement): string {
  if (element.tagName === 'img') return String(element.properties.alt || t('图片'));
  if (element.tagName === 'br') return '\n';
  return element.children
    .map((node) => {
      if (node.type === 'text') return node.value;
      return node.type === 'element' ? textOf(node) : '';
    })
    .join('');
}

// A plain, pipe-delimited heading can be displayed as soon as it is complete.
// Wait for GFM on markup, escaped pipes, indented code, or ambiguous paragraphs.
export function previewTableHead(node: MarkdownElement, source: string) {
  if (node.tagName !== 'p') return false;
  const first = node.children[0];
  if (first?.type !== 'text' || first.value.length > 512 || !first.value.startsWith('|'))
    return false;
  // remark-breaks can split the text node and discard its position.
  const raw = source.slice(first.position?.start.offset ?? node.position?.start.offset);
  const [line, rule, extra] = raw.split(/\r?\n/, 3);
  const heading = line?.trimEnd();
  if (
    extra !== undefined ||
    !heading ||
    !heading.endsWith('|') ||
    first.value !== heading ||
    /[\\`]/.test(heading) ||
    (!rule && !/^\|\s/.test(heading)) ||
    (rule && !/^\|[\t :|-]*$/.test(rule))
  )
    return false;
  const cells = heading
    .slice(1, -1)
    .split('|')
    .map((label) => label.trim());
  if (cells.length < 2 || cells.length > 24 || cells.some((label) => !label)) return false;
  // A stream may stop for a whole frame just before the newline. Two terms
  // could still be an expression, so require a spaced, multi-column header.
  if (rule === undefined && (cells.length < 3 || !/^\|(?:[ \t]+[^|]+[ \t]+\|){3,}$/.test(heading)))
    return false;
  const row: MarkdownElement = {
    type: 'element',
    tagName: 'tr',
    properties: {},
    children: cells.map((value) => ({
      type: 'element',
      tagName: 'th',
      properties: {},
      children: [{ type: 'text', value }],
    })),
  };
  node.tagName = 'table';
  node.children = [{ type: 'element', tagName: 'thead', properties: {}, children: [row] }];
  return true;
}

function markColumns(table: MarkdownElement, liveOffset?: number) {
  const sections = elements(table);
  const head = sections.find((node) => node.tagName === 'thead');
  const body = sections.find((node) => node.tagName === 'tbody');
  const headerRow = head && elements(head)[0];
  if (!headerRow || !body) return;
  const headers = elements(headerRow);
  const rows = elements(body).map(elements);
  const numeric = headers.map((header, column) => {
    if (identifierHeader.test(textOf(header))) return false;
    let hasNumber = false;
    for (const row of rows) {
      const cell = row[column];
      const value = cell ? textOf(cell).normalize('NFKC').trim() : '';
      if (missingValue.test(value)) continue;
      // A decimal separator, sign or a partly typed thousands group must
      // not move all the preceding numbers back to the opposite margin.
      if (
        liveOffset !== undefined &&
        cell?.position?.end.offset === liveOffset &&
        numericFragment.test(value)
      ) {
        if (/\d/.test(value)) hasNumber = true;
        continue;
      }
      if (!numericValue.test(value) || compactDate.test(value)) return false;
      hasNumber = true;
    }
    return hasNumber;
  });

  for (const row of [headers, ...rows]) {
    row.forEach((cell, column) => {
      if (numeric[column]) cell.properties.dataNumericColumn = '';
    });
  }
  const first = headers[0];
  if (
    first &&
    headers.length >= 2 &&
    headers.length <= 3 &&
    !numeric[0] &&
    numeric.slice(1).every(Boolean)
  ) {
    first.properties.dataComparisonLabel = '';
    // Three short labels and values should read across one evenly spaced line.
    // Give prose descriptions their original wider column.
    if (
      headers.length === 3 &&
      textOf(first).length <= 12 &&
      rows.every(([label]) => !label || textOf(label).length <= 12)
    )
      first.properties.dataShortLabel = '';
  }
}

/** Annotate GFM cells before React renders them, including any updates to a streamed table. */
export function rehypeTableColumns({ streaming = false } = {}) {
  return (root: Parent, file: { value: unknown }) => {
    const source = streaming ? String(file.value) : '';
    const liveOffset = source && !source.endsWith('|') ? source.length : undefined;
    function visit(tree: Parent) {
      for (const child of elements(tree)) {
        if (child.tagName === 'table') markColumns(child, liveOffset);
        else visit(child);
      }
    }
    visit(root);
  };
}
