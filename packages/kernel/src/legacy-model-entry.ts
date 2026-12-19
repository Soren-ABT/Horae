import { isDeepStrictEqual } from 'node:util';
import type { ConnectionRecord } from '../../contracts/src/connections.js';
import type { ModelEntry, SaveModelEntryInput } from '../../contracts/src/model-resources.js';

/** V1 connections cannot express all V2 settings. Keep those on same-model edits only. */
export function legacyModelEntry(
  c: ConnectionRecord,
  previous?: ModelEntry,
  priorConnection?: ConnectionRecord,
): Pick<
  SaveModelEntryInput,
  'model' | 'label' | 'parameters' | 'capabilities' | 'maxOutputTokens' | 'enabled'
> {
  // An unchanged legacy form can predate edits in the model directory. An explicit
  // clear, on the other hand, removes a previously present V1 parameter object.
  const parameters =
    previous && priorConnection
      ? isDeepStrictEqual(c.parameters, priorConnection.parameters)
        ? previous.parameters
        : c.parameters
      : (c.parameters ?? previous?.parameters);
  const contextTokens =
    previous &&
    (c.contextTokens === undefined || c.contextTokens === priorConnection?.contextTokens)
      ? previous.capabilities.contextTokens
      : c.contextTokens;
  return {
    model: c.model,
    label: c.label,
    parameters,
    capabilities: {
      ...previous?.capabilities,
      contextTokens,
    },
    maxOutputTokens: Math.max(
      previous?.maxOutputTokens ?? 8192,
      parameters?.thinkingBudgetTokens ? parameters.thinkingBudgetTokens + 1024 : 0,
    ),
    enabled: previous?.enabled ?? true,
  };
}
