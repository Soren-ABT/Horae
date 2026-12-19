import { texNavigation } from './tex-navigation.mjs';

const el = (id) => document.getElementById(id);
const surface = el('surface'),
  status = el('status'),
  tools = document.querySelector('nav');
let reader,
  navigation,
  pdfWorker,
  loading,
  fitBody,
  savedScroll,
  magnification = 1,
  resetPosition = true,
  redraw = false,
  version = 0,
  zoom = 1,
  position = 0,
  busy = false;
function controls() {
  const total = reader?.count() ?? 0;
  el('pages').textContent = total ? position + 1 + ' / ' + total : '';
  el('prev').disabled = busy || position === 0;
  el('next').disabled = busy || position + 1 >= total;
  for (const id of ['fit', 'body-fit', 'larger', 'smaller']) el(id).disabled = busy || !total;
  if (!el('body-fit').hidden) {
    el('fit').setAttribute('aria-pressed', String(!fitBody && zoom === 1));
    el('body-fit').setAttribute('aria-pressed', String(fitBody));
  }
}
function replacePage(sheet) {
  const previous = surface.querySelector('.pdf-sheet canvas');
  surface.replaceChildren(...(sheet ? [sheet] : []));
  if (previous) previous.width = 0;
}

// Estimate the margins of the finished page, including figures.
// Sampling a thumbnail avoids reading an entire high-DPI canvas back to JS.
function bodyLayout(canvas, width) {
  if (width >= 900) return null;
  const sample = document.createElement('canvas');
  sample.width = 160;
  sample.height = 200;
  const ctx = sample.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(canvas, 0, 0, 160, 200);
  const pixels = ctx.getImageData(0, 0, 160, 200).data;
  let margin = 80;
  let top;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 744) continue;
    const x = (i / 4) % 160;
    top ??= Math.floor(i / 640) / 200;
    margin = Math.min(margin, x, 159 - x);
  }
  if (margin === 80) return null;
  return { top, scale: Math.max(1, Math.min(1.65, 900 / width, 74 / (80 - margin))) };
}

async function pdfReader(bytes, id, serial) {
  const pdfjs = await import('./pdf/build/pdf.min.mjs');
  if (version !== id) return null;
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    './pdf/build/pdf.worker.min.mjs',
    import.meta.url,
  ).href;
  const base = new URL('./pdf/', import.meta.url).href;
  const task = pdfjs.getDocument({
    worker: (pdfWorker ??= new pdfjs.PDFWorker()),
    data: bytes,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    wasmUrl: base + 'wasm/',
    iccUrl: base + 'iccs/',
    isEvalSupported: false,
  });
  loading = task;
  let pdf;
  try {
    pdf = await task.promise;
  } catch (error) {
    if (loading === task) await task.destroy();
    throw error;
  } finally {
    if (loading === task) loading = null;
  }
  return {
    count: () => pdf.numPages,
    destroy: () => task.destroy(),
    async draw(index, scale) {
      const page = await pdf.getPage(index + 1),
        original = page.getViewport({ scale: 1 });
      const width = Math.max(100, surface.clientWidth - 24),
        viewport = page.getViewport({ scale: Math.min(4, (width / original.width) * scale) });
      const sheet = document.createElement('div'),
        canvas = document.createElement('canvas'),
        layer = document.createElement('div');
      sheet.className = 'pdf-sheet';
      if (navigation) {
        sheet.dataset.serial = String(serial);
        sheet.dataset.page = String(index + 1);
        sheet.dataset.width = String(original.width);
        sheet.dataset.height = String(original.height);
      }
      layer.className = 'textLayer';
      sheet.style.width = viewport.width + 'px';
      sheet.style.height = viewport.height + 'px';
      sheet.style.setProperty('--total-scale-factor', String(viewport.scale));
      sheet.style.setProperty('--scale-factor', String(viewport.scale));
      sheet.style.setProperty('--scale-round-x', '1px');
      sheet.style.setProperty('--scale-round-y', '1px');
      const ratio = Math.min(
        (window.devicePixelRatio || 1) * (fitBody && width < 900 ? 1.4 : 1),
        2,
        4096 / Math.max(viewport.width, viewport.height),
        Math.sqrt(6_000_000 / (viewport.width * viewport.height)),
      );
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      canvas.style.width = viewport.width + 'px';
      canvas.style.height = viewport.height + 'px';
      sheet.append(canvas, layer);
      try {
        await page.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] }).promise;
        if (id !== version) return;
        const body = fitBody && bodyLayout(canvas, width);
        magnification = body?.scale ?? 1;
        sheet.style.zoom = String(magnification);
        // Keep the current page and scroll offset until the next bitmap is complete.
        replacePage(sheet);
        if (fitBody || resetPosition)
          surface.scrollLeft = (surface.scrollWidth - surface.clientWidth) / 2;
        if (savedScroll) {
          surface.scrollTop = savedScroll.top;
          if (!fitBody) surface.scrollLeft = savedScroll.left;
          savedScroll = undefined;
        } else if (resetPosition) {
          surface.scrollTop = body
            ? Math.max(0, body.top * viewport.height * magnification - 32)
            : 0;
        }
        resetPosition = false;
        await new pdfjs.TextLayer({
          textContentSource: page.streamTextContent(),
          container: layer,
          viewport,
        }).render();
      } finally {
        if (!sheet.isConnected) canvas.width = 0;
        page.cleanup();
      }
    },
  };
}
async function legacyOptions(kind) {
  if (!['doc', 'ppt', 'xls'].includes(kind)) return {};
  // The legacy worker accepts browser-standard URLs. Both assets come from
  // this app's packaged preview origin and expire when the iframe closes.
  async function asset(name) {
    const response = await fetch(new URL('./legacy/' + name, import.meta.url));
    if (!response.ok) throw new Error('无法读取本地解析器。');
    return URL.createObjectURL(await response.blob());
  }
  const [wasmUrl, moduleUrl, adapter] = await Promise.all([
    asset('legacy_' + kind + '_direct_bg.wasm'),
    asset('legacy-' + kind + '-source-module.mjs'),
    import('./legacy/' + kind + '.mjs'),
  ]);
  window.addEventListener(
    'pagehide',
    () => {
      URL.revokeObjectURL(wasmUrl);
      URL.revokeObjectURL(moduleUrl);
    },
    { once: true },
  );
  const suffix = kind[0].toUpperCase() + kind.slice(1);
  return { ['legacy' + suffix]: adapter['createLegacy' + suffix]({ wasmUrl, moduleUrl }) };
}
async function officeReader(kind, bytes) {
  if (!['doc', 'xls', 'ppt'].includes(kind)) return layoutReader(kind, bytes);
  // The layout worker takes ownership of its buffer. Keep the original for
  // documents with content outside its supported binary-format subset.
  try {
    return await layoutReader(kind, bytes.slice(0));
  } catch {
    surface.replaceChildren();
    surface.classList.remove('sheet');
    tools.hidden = false;
    const { legacyReader } = await import('./legacy-reader.mjs');
    return legacyReader(kind, new Uint8Array(bytes), surface);
  }
}
async function layoutReader(kind, bytes) {
  const canvas = document.createElement('canvas');
  const options = await legacyOptions(kind);
  if (kind === 'xls' || kind === 'xlsx') {
    surface.classList.add('sheet');
    const { XlsxViewer } = await import('./office/xlsx.mjs');
    const viewer = new XlsxViewer(surface, options);
    try {
      await viewer.load(bytes);
    } catch (error) {
      viewer.destroy();
      throw error;
    }
    tools.hidden = true;
    return {
      count: () => viewer.sheetNames.length,
      draw: async () => {},
      destroy: () => viewer.destroy(),
    };
  }
  const page = document.createElement('div');
  page.className = 'office-page';
  page.append(canvas);
  surface.replaceChildren(page);
  const word = kind === 'doc' || kind === 'docx';
  const viewer = word
    ? new (await import('./office/docx.mjs')).DocxViewer(canvas, options)
    : new (await import('./office/pptx.mjs')).PptxViewer(canvas, options);
  try {
    await viewer.load(bytes);
    await viewer.waitUntilLayoutComplete();
  } catch (error) {
    viewer.destroy();
    throw error;
  }
  return {
    count: () => (word ? viewer.pageCount : viewer.slideCount),
    destroy: () => viewer.destroy(),
    async draw(index, scale) {
      if (word) await viewer.goToPage(index);
      else await viewer.goToSlide(index);
      await viewer.fitWidth();
      if (scale !== 1) await viewer.setScale(viewer.getScale() * scale);
    },
  };
}
function revealTarget() {
  if (!reader || busy || !navigation || !surface.clientWidth) return;
  const page = navigation.reveal(position + 1, reader.count());
  if (!page) return;
  position = page - 1;
  resetPosition = true;
  void paint();
}
async function paint() {
  if (!reader || !surface.clientWidth) return;
  if (busy) {
    redraw = true;
    return;
  }
  redraw = false;
  const id = version;
  busy = true;
  controls();
  try {
    await reader.draw(position, zoom);
    if (id === version) status.textContent = '';
  } catch (error) {
    if (id === version) status.textContent = error.message || '这一页暂时无法显示。';
  } finally {
    if (id === version) {
      busy = false;
      controls();
      if (redraw) void paint();
      else revealTarget();
    }
  }
}
el('prev').onclick = () => {
  if (position > 0) {
    position--;
    resetPosition = true;
    void paint();
  }
};
el('next').onclick = () => {
  if (reader && position + 1 < reader.count()) {
    position++;
    resetPosition = true;
    void paint();
  }
};
el('fit').onclick = () => {
  fitBody = false;
  resetPosition = true;
  zoom = 1;
  void paint();
};
el('body-fit').onclick = () => {
  fitBody = true;
  resetPosition = true;
  zoom = 1;
  void paint();
};
el('smaller').onclick = () => {
  fitBody = false;
  zoom = Math.max(0.4, (zoom * magnification) / 1.25);
  void paint();
};
el('larger').onclick = () => {
  fitBody = false;
  zoom = Math.min(4, zoom * magnification * 1.25);
  void paint();
};
async function releaseReader(suspend) {
  const previous = reader,
    pending = loading,
    worker = pdfWorker;
  reader = loading = null;
  if (suspend) {
    pdfWorker = null;
    if (surface.firstChild) savedScroll = { top: surface.scrollTop, left: surface.scrollLeft };
    replacePage();
  }
  try {
    await Promise.allSettled([previous?.destroy(), pending?.destroy()]);
  } finally {
    if (suspend) worker?.destroy();
  }
}
window.addEventListener('pagehide', () => {
  version++;
  void releaseReader(true);
});
window.addEventListener('message', async (event) => {
  if (event.origin !== 'app://local' || event.source !== parent) return;
  if (event.data?.type === 'appearance') {
    document.body.dataset.dark = String(!!event.data.dark);
    return;
  }
  if (event.data?.type === 'suspend') {
    version++;
    navigation?.disable();
    navigation = null;
    await releaseReader(true);
    return;
  }
  if (event.data?.type === 'tex-target' || event.data?.type === 'tex-sync') {
    navigation?.receive(event.data);
    return;
  }
  if (event.data?.type !== 'document' || !(event.data.bytes instanceof ArrayBuffer)) return;
  const id = ++version;
  const { kind, bytes, dark, serial } = event.data;
  const manuscript = kind === 'pdf' && !!event.data.manuscript;
  navigation?.disable();
  navigation = manuscript ? texNavigation(surface, serial, revealTarget) : null;
  busy = true;
  controls();
  tools.hidden = false;
  surface.classList.remove('sheet');
  await releaseReader(false);
  if (id !== version) return;
  surface.classList.toggle('manuscript', manuscript);
  el('body-fit').hidden = !manuscript;
  fitBody ??= manuscript;
  if (kind !== 'pdf') replacePage();
  document.body.dataset.dark = String(!!dark);
  status.textContent = surface.firstChild ? '' : '正在打开文档…';
  try {
    const next =
      kind === 'pdf' ? await pdfReader(bytes, id, serial) : await officeReader(kind, bytes);
    if (!next) return;
    if (version !== id) {
      await next.destroy();
      return;
    }
    reader = next;
    position = Math.max(0, Math.min(position, next.count() - 1));
    busy = false;
    await paint();
    if (id === version)
      parent.postMessage({ type: 'preview-ready', count: next.count() }, 'app://local');
  } catch (error) {
    if (version === id) {
      busy = false;
      controls();
      status.textContent = '无法打开文档 · ' + (error.message || error);
    }
  }
});
let resized;
window.addEventListener('resize', () => {
  clearTimeout(resized);
  resized = setTimeout(() => {
    if (reader && !tools.hidden) void paint();
  }, 160);
});
controls();
