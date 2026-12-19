// Run from the root of a built checkout with node.
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const { AnswerTextStream } = await import(
  pathToFileURL('dist/packages/contracts/src/answer-text-stream.js')
);
const message = '我会先核对 CNN 原论文 🙂，再写入独立文件。';
const frontier = { summary: 'PRIVATE_SUMMARY', nextSteps: ['never reveal'], unresolved: [] };
const tool = { name: 'net.search', arguments: { query: 'PRIVATE_QUERY', limit: 10 } };
const permutations = (keys) =>
  keys.length === 0
    ? [[]]
    : keys.flatMap((k) => permutations(keys.filter((x) => x !== k)).map((rest) => [k, ...rest]));
const o = { version: 1, kind: 'tool', message, tool, frontier };
let bad = 0,
  count = 0,
  visibleErrors = 0;
const failures = [];
for (const keys of permutations(Object.keys(o))) {
  const json = JSON.stringify(Object.fromEntries(keys.map((k) => [k, o[k]])));
  for (const [name, wire] of Object.entries({
    root: json,
    mixed: message + '\n' + json,
    fenced: message + '\r\n\r\n```json\n' + json + '\n```',
    cut: message + '\n' + json.slice(0, -1),
    escaped: message + '\n' + json.replaceAll('"tool"', '"to\\u006fl"'),
  })) {
    for (let i = 0; i <= wire.length; i++) {
      const stream = new AnswerTextStream();
      const answer = stream.push(wire.slice(0, i)) + stream.push(wire.slice(i)) + stream.finish();
      count++;
      if (/PRIVATE|"(frontier|kind|tool|version)"|net\.search/.test(answer)) {
        if (failures.length < 3) failures.push({ keys, name, i, excerpt: answer.slice(0, 66) });
        bad++;
      }
      if (answer.trim() !== (name === 'root' ? '' : message)) visibleErrors++;
    }
  }
}
const control =
  '普通 JSON 示例。\n' +
  JSON.stringify({ version: 1, kind: 'config', tool: 'paint', value: '示例' });
for (let i = 0; i <= control.length; i++) {
  const s = new AnswerTextStream();
  assert.equal(s.push(control.slice(0, i)) + s.push(control.slice(i)) + s.finish(), control);
}
console.log(
  JSON.stringify({ count, bad, visibleErrors, controls: control.length + 1, failures }, null, 2),
);
assert.equal(bad + visibleErrors, 0);
