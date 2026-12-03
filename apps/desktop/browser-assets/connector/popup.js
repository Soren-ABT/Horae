async function request(action) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const result = await chrome.runtime.sendMessage({
    action,
    tab: tab.id,
    name: document.querySelector('#name').value,
  });
  if (result.error) throw Error(result.error);
  document.querySelector('#name').value = result.name;
  document.querySelector('output').textContent = result.shared
    ? result.task
      ? '当前任务 ' + result.task
      : '已共享，请在 Horae 任务中选择此页'
    : '当前标签由你控制';
}
for (const id of ['rename', 'share', 'release'])
  document.getElementById(id).onclick = () =>
    request(id).catch((error) => (document.querySelector('output').textContent = error.message));
request('status').catch(
  () =>
    (document.querySelector('output').textContent = '打开 Horae 的浏览器连接设置，完成本机配对'),
);
