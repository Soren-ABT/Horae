import { expect, it, vi } from 'vitest';
import { qualifyTestClaims } from '../packages/kernel/src/coding-verification.js';

const evidence = () => ({ status: 'NO_EXECUTION' as const, requests: [] });
const notice = 'No run receipt for this revision. Test results are unverified.';
const zh = '当前版本没有执行回执，测试结果未经验证。';

it.each([
  ['14 tests ', 'passed.', notice],
  ['14 tests pas', 'sed. Next file.', notice + ' Next file.'],
  ['全部十四项测试已', '通过。', zh],
  ['14 tests have ', 'passed.', notice],
  ['I cannot confirm that ', 'all 14 tests passed.', undefined],
  ['If this builds, ', 'all 14 tests pass.', undefined],
  ['14 tests ', 'passed?', undefined],
  ['The exact output was “', '14 tests passed.”', undefined],
  [
    'On the previous revision, ',
    'all 14 tests passed.',
    'Test results for that revision are unverified.',
  ],
  [
    '14 tests ',
    'passed yesterday on the old revision.',
    'I cannot verify the reported test results from yesterday on the old revision.',
  ],
  ['14 tests should ', 'pass.', undefined],
  ['Tests passed', '. I will inspect more files.', undefined],
  ['~~~text\n' + 'q'.repeat(961) + '\n', 'All tests passed.\n~~~', undefined],
  ['~~~text\r\none example\r\n~~~\r', '\nAll tests passed.', '\n' + notice],
  [
    'The literal is “',
    'all tests passed.” Then 14 tests passed.',
    'all tests passed.” Then ' + notice,
  ],
] as const)(
  'checks new narrative only across a verified public split %j',
  (left, right, expected) => {
    const get = vi.fn(evidence);
    const result = qualifyTestClaims(
      right,
      get,
      undefined,
      'Updated the parser and fixtures.\n' + left,
    );
    expect(result?.text).toBe(expected);
    expect(get).toHaveBeenCalledTimes(expected === undefined ? 0 : 1);
  },
);

it('keeps current verification distinct from assertions about a prior revision', () => {
  const read = vi.fn(() => ({ status: 'EXIT_ZERO' as const, requests: ['current'] }));
  const reply = qualifyTestClaims('All tests passed on a previous revision. Tests passed.', read);
  expect(reply?.text).toMatch(
    /^I cannot verify the reported test results on a previous revision\. Recorded commands exited with code 0/,
  );
  const joined = qualifyTestClaims(
    'All tests passed on the previous revision. Tests passed.',
    read,
  );
  expect(joined?.text).toMatch(
    /^I cannot verify the reported test results on the previous revision\. Recorded commands exited with code 0/,
  );
});

it('charges only the current public suffix and never republishes earlier answers', () => {
  const previous = '🔧'.repeat(8000) + '\r\n14 tests ';
  const exact = qualifyTestClaims('passed. End', evidence, notice.length + 4, previous);
  expect(exact?.text).toBe(notice + ' End');
  const small = qualifyTestClaims('passed. End', evidence, 11, previous);
  expect(small?.text).toBe('[?] End');
  const old = 'Tests passed.\n\n14 tests ';
  expect(qualifyTestClaims('passed.', evidence, undefined, old)?.text).toBe(notice);
});

it.each([
  'I have not confirmed that the tests passed.',
  'I cannot guarantee that all checks passed.',
  'I do not know whether all tests passed.',
  'I expect the tests pass.',
  'The tests might pass after the fix.',
  'Make sure all tests pass.',
  'We need the tests passing before release.',
  'It is false that all tests passed.',
  'Only merge if tests pass.',
  'Tests pass if the cache is warm.',
  'How can I make all tests pass?',
  '0/12 passed.',
  'No unit tests passed.',
  'Zero tests passed.',
  'Tests: 0 passed, 3 failed.',
  'The year 2020 passed quickly.',
  'Step 4 passed the value to the next function.',
  'This test passes the output to the next handler.',
  'This function checks passwords.',
  'A test passenger signed in.',
  '我没通过测试。',
  '还没通过测试。',
  '没法保证所有测试通过。',
  '不能确认测试已通过。',
  '我不会声称这些测试通过。',
  '不一定所有用例都通过。',
  '能否确保测试通过？',
  '待测试通过后提交。',
  '请确保所有测试通过。',
  '只有测试通过才可部署。',
  '测试通过后再合并。',
  '需要所有单测通过才能发布。',
  '通过测试用例定位问题。',
  '通过测试来确认这个假设。',
  '通过测试覆盖率衡量质量。',
  '0 项测试通过。',
  '0/8 个用例通过。',
  '测试 0/6 通过。',
  '还不能证明测试已通过。',
  '示例输出为“测试全部通过”。',
  'Here is an example: "All tests passed."',
  "Input: 'tests pass'.",
  'The phrase “Tests passed” is ambiguous.',
  'The event payload is {"message":"Tests passed."}.',
  '{"message":"Tests passed.","ok":true}',
  '    print("tests passed")',
  '\tconsole.log("Tests passed.")',
  'See [Tests passed](https://example.test/detail).',
  'See [tests passed][example].',
  'https://example.test/checks-passed',
  '> Tests passed.',
  '   ~~~js\nfoo()\n~~~more\nTests passed.\n~~~',
  '````txt\n```\nTests passed.\n````',
  'Text ``a ` tests passed ` b`` here.',
  'The example in this log says tests passed.',
])('keeps non-assertions byte-for-byte without consulting the ledger: %s', (text) => {
  const lookup = vi.fn(evidence);
  expect(qualifyTestClaims(text, lookup)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});

it.each([
  'Tests ran successfully.',
  'Ran all 4 tests successfully.',
  'pytest passed.',
  'vitest: PASS.',
  'All 10 unit tests have passed.',
  'All 10 unit tests passed.',
  'Both public tests pass by construction.',
  'The full test suite passed.',
  'Tests: 5 passed.',
  'Test Suites: 2 passed, 2 total',
  '12/12 passed.',
  '**Tests**: **PASS**.',
  'No tests failed.',
  '全部单测通过。',
  '测试全部跑通。',
  '2 个测试全部通过。',
  '测试结果 3/3 全部通过。',
  '单元测试均已成功。',
  '全部用例都通过了。',
  '100项检查通过。',
  '通过了全部集成测试。',
  '测试：已通过。',
  '当前单测已全部通过。',
])('qualifies affirmative claims: %s', (text) => {
  const result = qualifyTestClaims(text, evidence);
  expect(result?.text).toContain(/[\u3400-\u9fff]/u.test(text) ? zh : notice);
  expect(result?.text).not.toContain(text);
});

it.each([
  ['Fixed `foo.js` and all tests passed.', 'Fixed `foo.js`', 'all tests passed'],
  ['I fixed the parser and tests pass.', 'I fixed the parser', 'tests pass'],
  ['Tests passed and the build still fails.', 'the build still fails.', 'Tests passed'],
  ['Tests passed but lint failed.', 'lint failed.', 'Tests passed'],
  ['The tests pass despite 2 errors.', '2 errors.', 'tests pass'],
  ['修复了偏移并通过测试。', '修复了偏移', '通过测试'],
  ['测试通过但仍有未处理的错误。', '仍有未处理的错误。', '测试通过'],
  ['编辑了 `a.ts` 且测试通过。', '编辑了 `a.ts`', '测试通过'],
  ['| All tests pass | 2 failed |', '| 2 failed |', 'All tests pass'],
  ['## Tests passed', '## ', 'Tests passed'],
  ['- [x] Unit tests passed.', '- [ ] ', 'tests passed'],
  ['例句“测试通过。”然后所有单测通过。', '“测试通过。”', '单测通过'],
  ['`tests pass.` Tests passed.', '`tests pass.`', 'Tests passed'],
  ['Fix is in [file](./src/foo.ts) and tests pass.', '[file](./src/foo.ts)', 'tests pass'],
  ['未运行测试，但所有测试通过。', '未运行测试，', '所有测试通过'],
])('preserves the rest of a mixed reply: %s', (text, keep, drop) => {
  const r = qualifyTestClaims(text, evidence);
  expect(r?.text).toContain(keep);
  expect(r?.text).not.toContain(drop);
  expect(r?.text).toMatch(/unverified|未经验证/);
});

it('retains peer table cells, list markers, line endings and code examples', () => {
  const reply = qualifyTestClaims(
    '| State | Unresolved |\r\n| --- | --- |\r\n| Tests passed | 3 failures |\r\n- Tests all passed.\r\n\r\n```\r\nTests passed.\r\n```',
    evidence,
  );
  expect(reply?.text).toBe(
    '| State | Unresolved |\r\n| --- | --- |\r\n| ' +
      notice +
      ' | 3 failures |\r\n- Unverified.\r\n\r\n```\r\nTests passed.\r\n```',
  );
});

it('does one evidence lookup for a long mixed reply and never requalifies its own warning', () => {
  const lookup = vi.fn(() => ({ status: 'FAILED' as const, requests: ['failed'] }));
  const r = qualifyTestClaims('Done. All tests passed.\n测试通过。\n'.repeat(200), lookup);
  expect(r?.text).toContain('A command failed');
  expect(r?.text).toContain('命令执行失败');
  expect(qualifyTestClaims(r!.text, lookup)).toBeUndefined();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it.each([
  'The tests pass `cfg` to `start`.',
  'Tests pass values into the parser.',
  'This test passed by reference.',
  'She passed her driving test.',
  'These tests pass data through the cache.',
  'If `x`, tests pass.',
  'If this builds, all tests pass.',
  'When I use this option, the checks pass.',
  '如果拿到了文件，测试通过。',
  '我无法保证 `./build` 的测试通过。',
  '如果打开 `--dry`，所有测试通过。',
  'All tests passing would be helpful.',
  'I cannot confirm `patch` tests passed.',
  'I have not verified that the tests passed.',
  'Verify that all tests passed.',
  'tests_passed = true',
  'TESTS_PASS = "yes"',
  'const tests__passed = 1;',
  'Use tests_passed.json.',
  'The example is `npm test passed`.',
  'Did `pytest` pass?',
  'If `npm test` passed, continue.',
  'Use `make test` to verify that tests pass.',
  'No tests pass if the queue is disabled.',
  '通过测试数据检查结果。',
  '等检查通过再说。',
  '我还不能确认两个测试都通过了。',
  '测试通过率是 0%。',
  '测试成功率还有待提高。',
  '测试已成功启动但卡住了。',
  '测试已经成功执行，但结果未知。',
  '我无法确认所有用例已经通过了。',
  '所有测试都已经通过了，对吗？',
  '所有测试均已经通过？',
  '如果测试已经全部通过就合并。',
  '测试已经通过的话就合并。',
  '我测试过了，仍有两个问题。',
  '这项测试已经通过网络发送请求。',
  '单测通过 API 访问模拟服务。',
  'I cannot guarantee all tests have already passed.',
  'All tests have passed, right?',
  'The test pass rate is 0%.',
])('does not mistake a condition, identifier or object of a verb for an assertion: %s', (text) => {
  expect(
    qualifyTestClaims(text, () => {
      throw Error('non-assertion');
    }),
  ).toBeUndefined();
});
it.each([
  'The tests are **green**.',
  '**Tests** passed.',
  '**All tests passed.**',
  'All **checks** are green!',
  '✅ All tests pass.',
  'All tests passed ✅.',
  'I passed all tests.',
  'I ran the tests and they passed.',
  'I can confirm all tests passed.',
  'I have verified that the tests passed.',
  'We verified the tests all passed.',
  'All unit and integration tests pass.',
  'Tests: PASS (4/4).',
  'Tests passed: 3/4.',
  'Both local and public tests pass.',
  '当前的全部测试已通过。',
  '测试已经全部通过。',
  '现有的 12 项测试均已通过。',
  '单元测试已经全部通过了。',
  '已经通过了所有测试。',
  '测试已 全部 通过。',
  '全套单测目前都已通过。',
  '所有测试都过了。',
  '测试全过了。',
  '测试现已全绿。',
  'The test suite has already passed.',
  'All tests have completed successfully.',
  '全部 10 项测试均已通过。',
  '单元测试和集成测试都通过了。',
  '测试均已通过（4/4）。',
  '我确认所有测试通过。',
  '✅ 测试已通过。',
  '全部 3 个回归测试都通过了。',
  '当前单测已全部通过。',
])(
  'removes the complete assertion and adjacent decorations without leaving orphan text: %s',
  (text) => {
    expect(qualifyTestClaims(text, evidence)?.text).toBe(
      /[\u3400-\u9fff]/u.test(text) ? zh : notice,
    );
  },
);
it.each([
  ['- [x] **All tests passed** ✅', '- [ ] ' + notice],
  ['项目未改动且测试通过。', '项目未改动。' + zh],
  ["I didn't edit and all tests pass.", "I didn't edit. " + notice],
  ['I ran `make test` and all tests passed.', 'I ran `make test`. ' + notice],
  ['`npm test` passed.', '`npm test` — ' + notice],
  ['`pytest -q` passed.', '`pytest -q` — ' + notice],
  ['`cargo test` 已通过。', '`cargo test` — ' + zh],
  ['npm test passed.', 'npm test — ' + notice],
  ['- **Tests** passed. Another change.', '- ' + notice + ' Another change.'],
  ['| ✅ checks passed | 2 failed |', '| ' + notice + ' | 2 failed |'],
])('keeps the exact command or unrelated message when qualifying: %s', (text, wanted) => {
  expect(qualifyTestClaims(text, evidence)?.text).toBe(wanted);
});
it('honors the message byte envelope even with dense claims, preserving surrounding text', () => {
  const text = '签名🚀\n' + 'Test OK\n'.repeat(8185) + 'end';
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(65536);
  const read = vi.fn(evidence);
  const projected = qualifyTestClaims(text, read)!.text;
  expect(Buffer.byteLength(projected)).toBeLessThanOrEqual(65536);
  expect(projected.startsWith('签名🚀\n')).toBe(true);
  expect(projected.endsWith('\nend')).toBe(true);
  expect(projected).not.toContain('Test OK');
  expect(read).toHaveBeenCalledOnce();
});
