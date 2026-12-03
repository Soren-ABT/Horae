import { useEffect } from 'react';
import { useRef, useState } from 'react';
import type {
  ApiConnectionSummary,
  ModelEntrySummary,
  SaveModelEntryInput,
} from '../../../../../packages/contracts/src/model-resources.js';
import { SaveModelEntryInputSchema } from '../../../../../packages/contracts/src/model-resources.js';
import {
  modelParameterIssue,
  type ModelParameters,
} from '../../../../../packages/contracts/src/model-parameters.js';
import { resourceError } from './resource-presentation.js';
export type ModelEntryEditorProps = {
  initial?: ModelEntrySummary | undefined;
  connection: ApiConnectionSummary;
  onSave: (value: SaveModelEntryInput) => Promise<void>;
  onCancel: () => void;
};
export function useModelEntryEditorController({
  initial,
  connection,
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
  const [maxOutputTokens, setMaxOutputTokens] = useState(initial?.maxOutputTokens ?? 8192);
  const [contextTokens, setContextTokens] = useState(initial?.capabilities.contextTokens ?? 262144);
  const [nativeTools, setNativeTools] = useState(initial?.capabilities.nativeTools ?? false);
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
    const parsed = SaveModelEntryInputSchema.safeParse({
      id,
      ...(initial ? { expectedRevision: initial.revision } : {}),
      apiConnectionId: connection.id,
      model: model.trim(),
      label: label.trim() || model.trim(),
      parameters,
      maxOutputTokens,
      capabilities: {
        contextTokens,
        structuredText: true,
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
      return setError('请检查模型 ID 和参数范围。');
    if (
      parameters.thinking === 'enabled' &&
      (parameters.thinkingBudgetTokens ?? 2048) >= maxOutputTokens
    )
      return setError('输出上限需大于思考 token 上限。');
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
    connection,
    onCancel,
    model,
    setModel,
    label,
    setLabel,
    parameters,
    setParameters,
    maxOutputTokens,
    setMaxOutputTokens,
    contextTokens,
    setContextTokens,
    nativeTools,
    setNativeTools,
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
