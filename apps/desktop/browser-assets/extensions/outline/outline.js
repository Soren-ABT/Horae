(async () => {
  const { depth = 'h1,h2,h3' } = await chrome.storage.local.get('depth');
  const headings = [...document.querySelectorAll(depth === 'h1,h2' ? 'h1,h2' : 'h1,h2,h3')].slice(
    0,
    64,
  );
  if (headings.length < 2) return;
  const host = document.createElement('aside'),
    root = host.attachShadow({ mode: 'closed' });
  const details = document.createElement('details'),
    summary = document.createElement('summary');
  summary.textContent = '页面目录';
  details.append(summary);
  for (const h of headings) {
    const b = document.createElement('button');
    b.textContent = h.textContent.trim().slice(0, 100);
    b.onclick = () => {
      h.scrollIntoView();
      details.open = false;
    };
    details.append(b);
  }
  const css = document.createElement('style');
  css.textContent =
    ':host{all:initial;position:fixed;right:10px;bottom:8px;z-index:2147483000;font:13px system-ui;color:#222}details{background:white;border:1px solid #ccc;padding:8px;border-radius:6px;max-height:50vh;overflow:auto;max-width:260px}button{display:block;text-align:left;width:100%;padding:5px;border:0;background:white}summary,button{cursor:pointer}:focus{outline:none}:focus-visible{background:#ededed;text-decoration:underline}';
  root.append(css, details);
  document.body.append(host);
})().catch(() => {});
