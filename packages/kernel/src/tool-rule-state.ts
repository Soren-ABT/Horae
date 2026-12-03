import { createHash } from 'node:crypto';
import { canonicalJson, HoraeError, type Task } from '../../contracts/src/index.js';
import type { ConversationRecord } from '../../contracts/src/navigation.js';
import type { SubagentRecord } from '../../contracts/src/subagent.js';
import {
  parseToolRules,
  ToolRuleLayerSchema,
  type ToolRuleEdit,
  type ToolRuleLayer,
  type ToolRuleScope,
  type ToolRuleView,
} from '../../contracts/src/tool-rules.js';
import {
  ToolHookObservationSchema,
  type ToolHookDecision,
  type ToolHookInput,
} from '../../contracts/src/tool-hooks.js';
import type { Store } from '../../storage/src/index.js';
import { toolDefinition } from './tool-registry.js';
import { assessToolRules, type ToolRuleCall } from './tool-rule-matching.js';

export const TOOL_RULE_LAYER_KIND = 'tool-rule-layer';
export type ToolRuleRecordKind =
  'tool-rule-layer' | 'navigation-conversation' | 'subagent-child' | 'subagent';
export type ToolRuleRecords = { getRecord<T>(kind: ToolRuleRecordKind, id: string): T | undefined };

function inheritedTask(records: ToolRuleRecords, taskId: string): string {
  const delegated = records.getRecord<{ subagentId: string }>('subagent-child', taskId);
  return (
    (delegated && records.getRecord<SubagentRecord>('subagent', delegated.subagentId)?.taskId) ||
    taskId
  );
}

function layerId(scope: ToolRuleScope, ownerId: string) {
  return `${scope.toLowerCase()}:${ownerId}`;
}

function layer(records: ToolRuleRecords, scope: ToolRuleScope, ownerId: string): ToolRuleLayer {
  const raw = records.getRecord(TOOL_RULE_LAYER_KIND, layerId(scope, ownerId));
  const current = raw ? ToolRuleLayerSchema.parse(raw) : { scope, ownerId, revision: 0, rules: [] };
  if (current.scope !== scope || current.ownerId !== ownerId)
    throw new HoraeError('TOOL_RULE_SCOPE_CHANGED', 'The saved tool rule owner changed');
  return current;
}

export function toolRuleView(records: ToolRuleRecords, taskId: string): ToolRuleView {
  const owner = inheritedTask(records, taskId);
  const projectId = records.getRecord<ConversationRecord>(
    'navigation-conversation',
    owner,
  )?.projectId;
  const layers = [layer(records, 'DEVICE', 'local')];
  if (projectId) layers.push(layer(records, 'PROJECT', projectId));
  layers.push(layer(records, 'TASK', owner));
  const deniedTools = [
    ...new Set(
      layers.flatMap((entry) =>
        entry.rules
          .filter((rule) => rule.action === 'DENY' && !rule.selector)
          .map((rule) => rule.tool),
      ),
    ),
  ].sort();
  return {
    version: 1,
    layers,
    deniedTools,
    fingerprint: createHash('sha256').update(canonicalJson(layers)).digest('hex'),
  };
}

export function setToolRuleLayer(store: Store, taskId: string, edit: ToolRuleEdit): void {
  const view = toolRuleView(store, taskId);
  const current = view.layers.find((entry) => entry.scope === edit.scope);
  if (!current || (edit.scope === 'TASK' && current.ownerId !== taskId))
    throw new HoraeError('TOOL_RULE_SCOPE_UNAVAILABLE', '此任务无法编辑该范围的工具规则。');
  if (current.revision !== edit.expectedRevision)
    throw new HoraeError('VERSION_CONFLICT', '工具规则已更新，请重新读取。');
  const parsed = parseToolRules(edit.text);
  if (!parsed.ok)
    throw new HoraeError(
      'TOOL_RULE_SYNTAX',
      `规则第 ${parsed.line} 行 ${parsed.reason === 'RULE_LIMIT' ? '超过数量上限' : '格式有误'}`,
    );
  const unknown = parsed.rules.find((rule) => !toolDefinition(rule.tool));
  if (unknown) throw new HoraeError('UNKNOWN_TOOL', `未识别工具 ${unknown.tool}`);
  if (canonicalJson(parsed.rules) === canonicalJson(current.rules)) return;
  const next = ToolRuleLayerSchema.parse({
    ...current,
    revision: current.revision + 1,
    rules: parsed.rules,
  });
  store.putRecord(TOOL_RULE_LAYER_KIND, layerId(next.scope, next.ownerId), next);
  store.appendEvent({
    taskId,
    type: 'ToolRuleLayerChanged',
    payload: { scope: next.scope, ownerId: next.ownerId, revision: next.revision },
  });
}

/** The first typed hook applies current rules and records bounded observations. */
export function evaluateToolRules(
  records: ToolRuleRecords & Pick<Store, 'appendEvent'>,
  task: Task,
  requestId: string,
  call: ToolRuleCall,
  phase: ToolHookInput['phase'],
) {
  const view = toolRuleView(records, task.id);
  const input: ToolHookInput = {
    version: 1,
    phase,
    taskId: task.id,
    requestId,
    tool: call.name,
    authorizationVersion: task.authorizationVersion,
  };
  return { view, outcome: beforeToolHook(records, input, view, call) };
}

function beforeToolHook(
  events: Pick<Store, 'appendEvent'>,
  input: ToolHookInput,
  view: ToolRuleView,
  call: ToolRuleCall,
): ToolHookDecision {
  const { deny, ask, observed, bash } = assessToolRules(view, call);
  const outcome: ToolHookDecision = deny
    ? {
        decision: 'VETO',
        reason: deny.uncertain
          ? 'The Bash command may match an explicit deny rule'
          : 'An explicit tool rule denies this action',
        scope: deny.layer.scope,
      }
    : ask
      ? {
          decision: 'ASK',
          reason: ask.uncertain
            ? 'The Bash command may require approval under the current rules'
            : 'A matching tool rule requires your approval',
          scope: ask.layer.scope,
        }
      : { decision: 'ALLOW' };
  if (observed || bash) {
    const payload = ToolHookObservationSchema.parse({
      hook: 'permission.rules',
      input,
      outcome,
      ruleFingerprint: view.fingerprint,
      ...(bash && {
        bash: {
          status: bash.status,
          commands: bash.commands.length,
          redirections: bash.redirects.length,
        },
      }),
    });
    events.appendEvent({ taskId: input.taskId, type: 'ToolHookObserved', payload });
  }
  return outcome;
}
