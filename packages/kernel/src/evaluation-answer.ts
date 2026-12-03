import { canonicalJson } from '../../contracts/src/index.js';
import type { ArtifactStore } from '../../storage/src/index.js';

type JsonAnswer = { ok: true; value: unknown } | { ok: false };

/** Missing/corrupt evidence is a checker error; syntactically invalid delivered JSON is not. */
function readJsonAnswer(artifacts: ArtifactStore, hash: string): JsonAnswer {
  const text = artifacts.read(hash).toString('utf8');
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Preserve candidate-message semantics; never extract a JSON fragment or strip Markdown fences. */
export function readEvaluationAnswer(artifacts: ArtifactStore, hash: string): JsonAnswer {
  const parsed = readJsonAnswer(artifacts, hash);
  if (!parsed.ok) return parsed;
  const raw = parsed.value as { kind?: unknown; message?: string } | null;
  if (raw && typeof raw === 'object' && raw.kind === 'candidate') {
    try {
      return { ok: true, value: JSON.parse(raw.message!) };
    } catch {
      return { ok: true, value: raw.message };
    }
  }
  return parsed;
}

/** Legacy mechanism packs compare raw JSON products, independently of real-trial grading. */
export function exactJsonProductMatches(
  artifacts: ArtifactStore,
  hash: string,
  expectedHash: string,
): boolean {
  const parsed = readJsonAnswer(artifacts, hash);
  const expected = JSON.parse(artifacts.read(expectedHash).toString('utf8'));
  return parsed.ok && canonicalJson(parsed.value) === canonicalJson(expected);
}
