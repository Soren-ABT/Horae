import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentMdHash, parseAgentMd } from '../dist/packages/kernel/src/agent-md-parser.js';
import { agentMdPacket, selectAgentMd } from '../dist/packages/kernel/src/agent-md-context.js';
import { SingleContextCompiler } from '../dist/packages/kernel/src/single-context-compiler.js';

// Run after pnpm build. Arguments are the default manual and an optional personal manual.
const paths = process.argv.slice(2);
if (paths.length > 2)
  throw new Error('Usage: node scripts/bench-agent-md.mjs [builtin.md [personal.md]]');
if (!paths.length)
  paths.push(
    fileURLToPath(
      new URL('../dist/packages/kernel/agent-defaults/Horae-AgentMD.md', import.meta.url),
    ),
  );
const originals = new Map();
const references = [];
const questions = ['你好', '请继续'];
const reads = [];
for (const [i, path] of paths.entries()) {
  const bytes = readFileSync(path);
  const doc = parseAgentMd(bytes);
  const ref = { origin: i ? 'personal' : 'builtin', name: basename(path), hash: doc.hash };
  originals.set(doc.hash, bytes);
  references.push(ref);
  const chapters = [...doc.sections.values()].filter((s) => s.rule.load === 'reference');
  if (doc.format === 'markdown' && chapters.length) questions.push(chapters[0].title);
  for (const { rule } of chapters.slice(0, 25))
    reads.push('@agentmd(' + ref.origin + '#' + rule.id + ')');
}

const artifacts = { read: (hash) => originals.get(hash) };
const frame = {
  mode: 'general',
  role: 'main',
  tools: ['workspace.edit', 'context.inspect'],
  paths: ['src/main.ts'],
};
const source = {
  taskId: 'benchmark',
  turnId: 'benchmark-turn',
  turnOrdinal: 1,
  mode: frame.mode,
  inputVersion: 1,
  contractVersion: 1,
  root: {
    goal: '验证资料。',
    hardConstraints: [],
    acceptanceCriteria: [{ id: 'check', text: '核对来源。' }],
  },
  messages: [],
};
const compiler = new SingleContextCompiler();
function select(question) {
  return selectAgentMd(references, artifacts, { ...frame, question });
}
const compile = (question) => compiler.compile(source, select(question));

// Each sample is an average per operation. Report the median of nine warmed batches.
function measure(work, cases, iterations) {
  let cursor = 0;
  function batch() {
    for (let i = 0; i < iterations; i++) work(cases[cursor++ % cases.length]);
  }
  batch();
  const measurements = Array.from({ length: 9 }, () => {
    const start = performance.now();
    batch();
    return (performance.now() - start) / iterations;
  });
  return Number(measurements.sort((a, b) => a - b)[4].toFixed(4));
}

const report = {
  sources: references.map(({ name, hash }) => ({ name, hash, bytes: originals.get(hash).length })),
  medianMs: {
    parseManuals: measure(
      () => {
        for (const bytes of originals.values()) parseAgentMd(bytes);
      },
      [''],
      2,
    ),
    selectAndProject: measure((q) => agentMdPacket(select(q)), questions, 40),
    selectAndCompile: measure(compile, questions, 20),
    ...(reads.length
      ? { rotatingSectionReadsAndCompile: measure(compile, reads, Math.max(reads.length, 20)) }
      : {}),
  },
  distinctReadRequests: reads.length,
  promptHashes: questions.map((q) => agentMdHash(compile(q).prompt)),
};
console.log(JSON.stringify(report, null, 2));
