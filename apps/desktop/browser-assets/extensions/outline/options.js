const select = document.getElementById('depth');
chrome.storage.local.get('depth').then(({ depth }) => {
  select.value = depth || 'h1,h2,h3';
});
select.onchange = () => chrome.storage.local.set({ depth: select.value });
