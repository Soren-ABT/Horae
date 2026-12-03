import { describe, expect, it } from 'vitest';
import { scheduleModelOptions } from '../apps/desktop/src/renderer/features/scheduled/schedule-draft.js';

const connections = [
  { id: 'api-a', label: '编辑部' },
  { id: 'api-b', label: '资料室' },
];
const entry = (
  id: string,
  label: string,
  model: string,
  apiConnectionId = 'api-a',
  revision = 1,
) => ({ id, label, model, apiConnectionId, revision });

describe('scheduled model choices', () => {
  it('uses the catalog label and returns the newest revision only once for each saved model ID', () => {
    const options = scheduleModelOptions({
      connections,
      models: [
        entry('first', '过期名称', 'g1'),
        entry('second', '独立配置', 'g1'),
        entry('first', '访谈整理', 'g1', 'api-a', 3),
        entry('first', '旧版本', 'g1', 'api-a', 2),
      ],
    });
    expect(options).toEqual([
      { id: 'first', label: '访谈整理' },
      { id: 'second', label: '独立配置' },
    ]);
  });

  it('keeps distinct same-name entries identifiable by connection, model and finally their actual ID', () => {
    const options = scheduleModelOptions({
      connections,
      models: [
        entry('small-a', '摘要', 'small'),
        entry('large-a', '摘要', 'large'),
        entry('small-b', '摘要', 'small', 'api-b'),
        entry('other-a', '摘要', 'small'),
      ],
    });
    expect(options).toEqual([
      { id: 'small-a', label: '摘要 · 编辑部 · small [small-a]' },
      { id: 'large-a', label: '摘要 · 编辑部 · large' },
      { id: 'small-b', label: '摘要 · 资料室 · small' },
      { id: 'other-a', label: '摘要 · 编辑部 · small [other-a]' },
    ]);
  });

  it('reserves the default option and retains a saved identity when its entry is missing', () => {
    const models = [
      entry('configured-default', '默认模型', 'small'),
      entry('known', '写作', 'large'),
    ];
    expect(scheduleModelOptions({ connections, models }, 'old-plan')).toEqual([
      { id: 'configured-default', label: '默认模型 · 编辑部 · small' },
      { id: 'known', label: '写作' },
      { id: 'old-plan', label: '已保存的模型 · old-plan' },
    ]);
    expect(scheduleModelOptions({ connections, models }, 'known')).toHaveLength(2);
    expect(scheduleModelOptions({ models: [], connections: [] })).toEqual([]);
  });

  it('falls back to the real model and connection identifier for unlabeled legacy entries', () => {
    expect(
      scheduleModelOptions({
        connections: [],
        models: [entry('a', '', 'small', 'absent-a'), entry('b', '', 'small', 'absent-b')],
      }),
    ).toEqual([
      { id: 'a', label: 'small · absent-a' },
      { id: 'b', label: 'small · absent-b' },
    ]);
  });
});
