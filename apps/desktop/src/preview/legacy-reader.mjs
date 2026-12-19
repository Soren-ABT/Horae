function paragraphGroup(lines) {
  const blocks = [];
  let current = [],
    size = 0;
  for (const line of lines) {
    if (current.length && (size >= 4400 || current.length >= 90)) {
      blocks.push(current);
      current = [];
      size = 0;
    }
    current.push(line);
    size += line.length;
  }
  if (current.length) blocks.push(current);
  return blocks;
}
function colName(index) {
  let name = '';
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}
function sheetPages(sheets) {
  return sheets
    .filter((sheet) => sheet.state === 'visible')
    .flatMap((sheet) => {
      const rows = new Map();
      for (const cell of sheet.cells) {
        if (!rows.has(cell.row)) rows.set(cell.row, new Map());
        const value = cell.value;
        rows
          .get(cell.row)
          .set(
            cell.col,
            value && typeof value === 'object' ? (value.error ?? '#ERROR') : String(value ?? ''),
          );
      }
      const sorted = [...rows].sort(([a], [b]) => a - b);
      const count = Math.max(1, Math.ceil(sorted.length / 80));
      return Array.from({ length: count }, (_, i) => ({
        title: sheet.name,
        rows: sorted.slice(i * 80, (i + 1) * 80),
      }));
    });
}
function node(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}
function addRows(page, rows) {
  const columns = [...new Set(rows.flatMap(([, cells]) => [...cells.keys()]))].sort(
    (a, b) => a - b,
  );
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  head.append(node('th', ''), ...columns.map((index) => node('th', colName(index))));
  const body = table.createTBody();
  for (const [row, cells] of rows) {
    const tr = body.insertRow();
    tr.append(
      node('th', String(row + 1)),
      ...columns.map((col) => node('td', cells.get(col) ?? '')),
    );
  }
  page.append(table);
}
export async function legacyReader(kind, bytes, surface) {
  let pages;
  if (kind === 'doc') {
    const { DocDocument } = await import('./ole2/doc-document.js');
    const paragraphs = new DocDocument(bytes).paragraphs.map((p) => p.text);
    pages = paragraphGroup(paragraphs).map((lines) => ({ lines }));
  } else if (kind === 'ppt') {
    const { PptDocument } = await import('./ole2/ppt-document.js');
    pages = new PptDocument(bytes).slides.map((s, i) => ({
      title: '幻灯片 ' + (i + 1),
      lines: s.texts.map((t) => t.text),
    }));
  } else {
    const { XlsDocument } = await import('./ole2/xls-document.js');
    pages = sheetPages(new XlsDocument(bytes).sheets);
  }
  if (!pages.length) throw new Error('这个旧版文件没有可读取的页面或工作表。');
  return {
    count: () => pages.length,
    destroy() {},
    draw(i, scale) {
      const data = pages[i];
      const page = document.createElement('article');
      page.className = 'legacy-content';
      page.style.fontSize = 15 * scale + 'px';
      page.append(
        node('small', kind === 'xls' ? '单元格预览 · 原版式不可用' : '文本预览 · 原版式不可用'),
      );
      if (data.title) page.append(node('h2', data.title));
      if (data.rows) addRows(page, data.rows);
      else
        for (const text of data.lines.length ? data.lines : ['这一页没有可提取的文字。'])
          page.append(node('p', text));
      surface.replaceChildren(page);
      surface.scrollTop = 0;
    },
  };
}
