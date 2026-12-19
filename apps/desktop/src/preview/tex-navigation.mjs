// Only a manuscript preview binds a PDF position to a source editor.
export function texNavigation(surface, serial, goToPage) {
  let enabled = false,
    pending,
    timer;
  function clear() {
    pending = null;
    clearTimeout(timer);
    surface.querySelector('.tex-marker')?.remove();
  }
  function locateSource(event) {
    if (!enabled || !(event.ctrlKey || event.metaKey)) return;
    const sheet = event.target.closest('.pdf-sheet');
    if (!sheet || Number(sheet.dataset.serial) !== serial) return;
    const bounds = sheet.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const page = Number(sheet.dataset.page);
    const x = ((event.clientX - bounds.left) / bounds.width) * Number(sheet.dataset.width);
    const y = ((event.clientY - bounds.top) / bounds.height) * Number(sheet.dataset.height);
    parent.postMessage({ type: 'tex-source', page, x, y, serial }, 'app://local');
  }
  function enable(value) {
    enabled = value;
    if (enabled) surface.addEventListener('click', locateSource);
    else {
      surface.removeEventListener('click', locateSource);
      clear();
    }
  }
  return {
    disable: () => enable(false),
    receive(message) {
      if (message.serial !== serial) return;
      if (message.type === 'tex-sync') enable(message.enabled === true);
      if (enabled && message.type === 'tex-target') {
        const point = message.point;
        if (
          !Number.isSafeInteger(point?.page) ||
          point.page < 1 ||
          !Number.isFinite(point.x) ||
          !Number.isFinite(point.y)
        )
          return;
        clear();
        pending = point;
        goToPage();
      }
    },
    reveal(currentPage, count) {
      if (!pending || pending.page > count) return;
      if (pending.page !== currentPage) return pending.page;
      const sheet = surface.querySelector('.pdf-sheet');
      if (
        !sheet ||
        Number(sheet.dataset.serial) !== serial ||
        Number(sheet.dataset.page) !== currentPage
      )
        return;
      const marker = document.createElement('span');
      marker.className = 'tex-marker';
      marker.style.left = (pending.x / Number(sheet.dataset.width)) * 100 + '%';
      marker.style.top = (pending.y / Number(sheet.dataset.height)) * 100 + '%';
      sheet.append(marker);
      marker.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      pending = null;
      timer = setTimeout(() => marker.remove(), 2600);
    },
  };
}
