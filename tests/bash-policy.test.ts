import { describe, expect, it } from 'vitest';
import { parseToolRules, type ToolRuleView } from '../packages/contracts/src/tool-rules.js';
import { inspectBash } from '../packages/kernel/src/bash-policy-syntax.js';
import { assessToolRules } from '../packages/kernel/src/tool-rule-matching.js';

const shell = (script: string) => ['/bin/bash', '-c', script];
const run = (script: string, cwdRelative?: string) => ({
  name: 'workspace.run',
  arguments: { argv: shell(script), cwdRelative },
});

function rules(text: string): ToolRuleView {
  const parsed = parseToolRules(text);
  if (!parsed.ok) throw new Error('Invalid rule fixture');
  return {
    version: 1,
    layers: [
      { scope: 'DEVICE', ownerId: 'device', revision: 0, rules: [] },
      { scope: 'TASK', ownerId: 'test', revision: 1, rules: parsed.rules },
    ],
    deniedTools: [],
    fingerprint: '0'.repeat(64),
  };
}

describe('Bash execution policy', () => {
  it('reads a real syntax tree for a pipeline, redirections, and arguments after a redirect', () => {
    const inspection = inspectBash(
      shell('sort < inputs.txt -r | cat >> ../output.txt 2>&1'),
      'reports',
    );
    expect(inspection).toEqual({
      status: 'READY',
      commands: [['sort', '-r'], ['cat']],
      redirects: ['reports/inputs.txt', 'output.txt'],
      opaque: false,
    });
    expect(
      assessToolRules(
        rules('deny workspace.run argv ["sort","-r"]'),
        run('sort < inputs.txt -r | cat >> ../output.txt 2>&1', 'reports'),
      ).deny?.uncertain,
    ).toBe(false);
    expect(
      assessToolRules(
        rules('deny workspace.run path output.txt'),
        run('sort < inputs.txt -r | cat >> ../output.txt 2>&1', 'reports'),
      ).deny?.uncertain,
    ).toBe(false);
    expect(
      assessToolRules(rules('deny workspace.run path 1'), run('printf "ok" 2>&1')).deny,
    ).toBeUndefined();
  });

  it('checks literal shell invocations and substitutions inside a command', () => {
    const script = 'printf "%s" "$(bash -c \'sort -r\')"';
    const inspection = inspectBash(shell(script));
    expect(inspection?.status).toBe('PARTIAL');
    expect(inspection?.opaque).toBe(false);
    expect(inspection?.commands).toContainEqual(['sort', '-r']);
    const policy = rules('deny workspace.run argv-prefix ["sort","-r"]');
    expect(assessToolRules(policy, run(script)).deny?.uncertain).toBe(false);
    expect(assessToolRules(policy, run('env LANG=C sort -r')).deny?.uncertain).toBe(false);
    expect(assessToolRules(policy, run('command -- sort -r')).deny?.uncertain).toBe(false);
  });

  it('keeps each action under its own approval exception and treats uncertain paths conservatively', () => {
    const policy = rules(
      'ask workspace.run argv-prefix ["sort"]\nallow workspace.run argv ["sort","-r"]',
    );
    expect(assessToolRules(policy, run('sort -r')).ask).toBeUndefined();
    expect(assessToolRules(policy, run('sort -r | sort -u')).ask?.uncertain).toBe(false);
    const path = rules('deny workspace.run path private/**');
    expect(assessToolRules(path, run('printf ok > "$REPORT"')).deny?.uncertain).toBe(true);
    expect(assessToolRules(path, run('cd reports && printf ok > output.txt')).deny?.uncertain).toBe(
      true,
    );
    expect(assessToolRules(path, run('printf ok >/dev/null')).deny).toBeUndefined();
  });

  it('bounds unparseable, oversized and opaque input while preserving literal argv calls', () => {
    const policy = rules('deny workspace.run argv-prefix ["sort"]');
    expect(assessToolRules(policy, run('printf "unfinished')).bash?.status).toBe('INVALID');
    const oversized = assessToolRules(policy, run('printf ok;\n'.repeat(4000)));
    expect(oversized.bash?.status).toBe('LIMIT');
    expect(oversized.deny?.uncertain).toBe(true);
    expect(
      assessToolRules(policy, {
        name: 'workspace.run',
        arguments: { argv: ['bash', 'local-script.sh'] },
      }).deny?.uncertain,
    ).toBe(true);
    expect(
      assessToolRules(policy, {
        name: 'workspace.run',
        arguments: { argv: ['node', '--test'] },
      }),
    ).toMatchObject({ deny: undefined, bash: undefined });
  });
});
