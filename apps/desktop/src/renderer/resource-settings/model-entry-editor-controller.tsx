import { MIN_MODEL_INPUT_TOKENS } from '../../../../../packages/contracts/src/limits.js';
import { t } from '../i18n.js';
import { parseContextTokens } from '../context-token-fields.js';
import { useEffect, useRef, useState } from 'react';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
  ResourceRole,
  SaveModelEntryInput,
} from '../../../../../packages/contracts/src/model-resources.js';
import { SaveModelEntryInputSchema } from '../../../../../packages/contracts/src/model-resources.js';
import {
  modelParameterIssue,
  type ModelParameters,
} from '../../../../../packages/contracts/src/model-parameters.js';
import { resourceRoleIssue } from '../../../../../packages/contracts/src/resource-eligibility.js';
import { resourceError, roleIssueLabel } from './resource-presentation.js';
import { modelEditorDefaults, type ModelEditorValues } from './model-editor-defaults.js';
export type ModelEntryEditorProps = {
  autoDiscover?: boolean;
  initial?: ModelEntrySummary | undefined;
  role?: ResourceRole | null;
  connection: ApiConnectionSummary;
  onSave: (value: SaveModelEntryInput) => Promise<void>;
  onCancel: () => void;
};
export function useModelEntryEditorController({
  initial,
  connection,
  role,
  autoDiscover = false,
  onSave,
  onCancel,
}: ModelEntryEditorProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [id] = useState(() => initial?.id ?? crypto.randomUUID());
  const [model, setModel] = useState(initial?.model ?? '');
  const [label, setLabel] = useState(initial?.label ?? '');
  const [parameters, setParameters] = useState<ModelParameters>(initial?.parameters ?? {});
  const [edits, setEdits] = useState<Partial<ModelEditorValues>>({});
  const { contextTokens, maxOutputTokens, nativeTools, recommended, matches } = modelEditorDefaults(
    connection,
    model,
    initial,
    edits,
  );
  const [structuredText, setStructuredText] = useState(
    initial?.capabilities.structuredText ?? role !== 'EMBEDDING',
  );
  const [vision, setVision] = useState(initial?.capabilities.vision ?? false);
  const [embedding, setEmbedding] = useState(!!initial?.capabilities.embedding);
  const [embeddingDimensions, setEmbeddingDimensions] = useState(
    initial?.capabilities.embedding?.dimensions ?? 1024,
  );
  const [embeddingVersion, setEmbeddingVersion] = useState(
    initial?.capabilities.embedding?.version ?? '1',
  );
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState('');
  const save = async () => {
    if (pending.current) return;
    const windowTokens = parseContextTokens(contextTokens);
    if (windowTokens === null) return setError(t('请输入 1,024 到 10,000,000 之间的整数。'));
    if (!embedding && windowTokens - maxOutputTokens < MIN_MODEL_INPUT_TOKENS)
      return setError(
        t('预留输出后，至少需要 4,096 个 token 用于输入。请增大上下文窗口或降低输出上限。'),
      );
    const parsed = SaveModelEntryInputSchema.safeParse({
      id,
      ...(initial ? { expectedRevision: initial.revision } : {}),
      apiConnectionId: connection.id,
      model: model.trim(),
      label: label.trim() || model.trim().slice(0, 128),
      parameters,
      maxOutputTokens,
      capabilities: {
        contextTokens: windowTokens,
        structuredText,
        nativeTools,
        vision,
        ...(embedding
          ? {
              embedding: {
                dimensions: embeddingDimensions,
                version: embeddingVersion,
                normalization: 'L2',
              },
            }
          : {}),
      },
      enabled: initial?.enabled ?? true,
    });
    if (!parsed.success || modelParameterIssue(connection.provider, parameters))
      return setError(t('请检查模型 ID 和参数范围。'));
    if (role && !initial) {
      const issue = resourceRoleIssue(role, parsed.data, connection);
      if (issue) return setError(roleIssueLabel(issue));
    }
    if (!structuredText && !embedding) return setError(t('请选择文本回复或 Embeddings 能力。'));
    if (
      parameters.thinking === 'enabled' &&
      (parameters.thinkingBudgetTokens ?? 2048) >= maxOutputTokens
    )
      return setError(t('输出上限需大于思考 token 上限。'));
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave(parsed.data);
    } catch (e) {
      if (alive.current) setError(resourceError(e));
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  };
  return {
    creating: !initial,
    role,
    autoDiscover,
    connection,
    onCancel,
    model,
    setModel,
    label,
    setLabel,
    parameters,
    setParameters,
    recommended,
    matches,
    applyRecommendation: () => {
      if (!recommended) return;
      setEdits(initial ? recommended : {});
      setError('');
    },
    maxOutputTokens,
    setMaxOutputTokens: (value: number) => setEdits((v) => ({ ...v, maxOutputTokens: value })),
    contextTokens,
    setContextTokens: (value: string) => setEdits((v) => ({ ...v, contextTokens: value })),
    structuredText,
    setStructuredText,
    nativeTools,
    setNativeTools: (value: boolean) => setEdits((v) => ({ ...v, nativeTools: value })),
    vision,
    setVision,
    embedding,
    setEmbedding,
    embeddingDimensions,
    setEmbeddingDimensions,
    embeddingVersion,
    setEmbeddingVersion,
    busy,
    error,
    save,
  };
}
