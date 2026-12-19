// Run after building Horae. This measures deterministic assembly and recall,
// not a provider's tokenizer, a model's retrieval accuracy or its bill.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  rootContextBudget,
  encodedPromptBytes,
} from '../dist/packages/kernel/src/context-user-window.js';
import { buildUserContext } from '../dist/packages/kernel/src/user-context.js';
import { contextParts } from '../dist/packages/kernel/src/context-candidates.js';

const correction = '更正：只写 review.tex，保留原稿。Keep the source intact.';
function dialogue(body) {
  const messages = Array.from({ length: 100 }, (_, i) => {
    const text =
      i === 99 ? correction : ['start ' + i, body, 'source ' + i, body, 'end ' + i].join('\n');
    return {
      id: 'm' + i,
      sequence: i + 1,
      inputVersion: i + 1,
      contractVersion: 1,
      text,
      role: i % 5 === 0 || i === 99 ? 'user' : 'assistant',
      artifactHash: createHash('sha256').update(text).digest('hex'),
    };
  });
  return {
    taskId: 'task',
    turnId: 'turn',
    turnOrdinal: 100,
    mode: 'general',
    inputVersion: 100,
    contractVersion: 1,
    root: {
      goal: '撰写综述',
      hardConstraints: [{ id: 'keep', text: '保留原稿' }],
      acceptanceCriteria: [{ id: 'verify', text: '检查文件是否存在' }],
    },
    messages,
  };
}
const rows = [];
function check(source, budget, ids = []) {
  const ctx = buildUserContext({ ...source, ...budget, recallMessageIds: ids });
  const { packet } = contextParts(ctx);
  const bytes = encodedPromptBytes(ctx.prompt, budget.adaptiveHistory === 'native');
  assert.ok(bytes <= budget.maxBytes);
  assert.equal(ctx.manifest.sourceRefs.length, source.messages.length);
  assert.equal(packet.messages.at(-1).text, correction);
  for (const id of ids) {
    assert.equal(
      packet.messages.find((m) => m.id === id)?.text,
      source.messages.find((m) => m.id === id).text,
    );
  }
  for (const e of packet.historyDigest?.entries ?? []) {
    const original = Buffer.from(source.messages[e.sequence - 1].text);
    for (const r of e.ranges)
      assert.ok(
        original
          .subarray(r.offsetBytes, r.offsetBytes + Buffer.byteLength(r.content))
          .equals(Buffer.from(r.content)),
      );
  }
  return {
    bytes,
    full: packet.messages.length,
    extracts: packet.historyDigest?.entries.length ?? 0,
    visible: ctx.manifest.includedMessageIds,
  };
}

for (const [workload, body] of Object.entries({
  zh: '卷积神经网络与特征图。'.repeat(245),
  en: 'Check source document and preserve all edits. '.repeat(162),
  code: 'const msg = "路径🙂\\\\a";\n'.repeat(245),
})) {
  const history = dialogue(body);
  for (const mode of ['general', 'coding', 'research']) {
    const source = { ...history, mode, deliveryGuide: { outputTokens: 8192, smallerEdits: 0 } };
    for (const adapterProfile of ['text-single-standard-no-tools-v1', 'native-client-tools-v1']) {
      for (const window of [262144, 1048576]) {
        const limit = rootContextBudget({
          modelBinding: { adapterProfile },
          priceProfile: { unit: 'modelCalls', inputTokenCeiling: window },
          maxOutputTokens: 8192,
        });
        for (const percent of [60, 80, 95, 100]) {
          const budget = { ...limit, maxBytes: Math.floor((limit.maxBytes * percent) / 100) };
          const { visible, ...first } = check(source, budget);
          const hidden = source.messages.find((m) => !visible.includes(m.id));
          assert.ok(hidden); // Require real eviction, not a vacuous read.
          const recalled = check(source, budget, [hidden.id]);
          assert.throws(() => check(source, budget, ['foreign']), {
            code: 'CONTEXT_REFERENCE_INVALID',
          });
          rows.push({
            mode,
            workload,
            adapter: limit.adaptiveHistory,
            window,
            percent,
            maxBytes: budget.maxBytes,
            ...first,
            restored: hidden.id,
            afterRecall: recalled.full,
          });
        }
      }
    }
  }
}
console.log(JSON.stringify(rows, null, 2));
