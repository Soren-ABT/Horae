import type { ExtraProps } from 'react-markdown';

type MarkdownElement = NonNullable<ExtraProps['node']>;
type Parent = { children: readonly { type: string }[] };

const numericValue = /^[+−-]?(?:(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d+)?|\.\d+)(?:\s*%)?$/;
const missingValue = /^(?:[-–—]{1,3}|…|\/|n\/?a|暂无|缺失|未提供)?$/i;
const identifierHeader =
  /(?:编号|编码|序号|货号|型号|名称|版本|日期|时刻|时间戳|年份|邮编|账号|电话|\b(?:ids?|sku|codes?|names?|versions?|dates?|years?|phones?|zip)\b|^(?:时间|time)$)/i;
const compactDate = /^(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/;

function elements(parent: Parent) {
  return parent.children.filter((node): node is MarkdownElement => node.type === 'element');
}

function textOf(element: MarkdownElement): string {
  if (element.tagName === 'img') return String(element.properties.alt || '图片');
  if (element.tagName === 'br') return '\n';
  return element.children
    .map((node) => {
      if (node.type === 'text') return node.value;
      return node.type === 'element' ? textOf(node) : '';
    })
    .join('');
}

function markColumns(table: MarkdownElement) {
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
  }
}

/** Annotate GFM cells before React renders them, including any updates to a streamed table. */
export function rehypeTableColumns() {
  function visit(tree: Parent) {
    for (const child of elements(tree)) {
      if (child.tagName === 'table') markColumns(child);
      else visit(child);
    }
  }
  return visit;
}
