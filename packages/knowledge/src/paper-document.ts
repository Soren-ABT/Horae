import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { canonicalJson } from '../../contracts/src/index.js';
import { PROJECT_POLICY_VERSION } from '../../contracts/src/project.js';
import type { Paper } from '../../contracts/src/paper-search.js';
import type { ArtifactStore } from '../../storage/src/index.js';
import { createKnowledgeGeneration } from './corpus.js';

export const paperHash = (text: string) => createHash('sha256').update(text).digest('hex');
export function paperFilename(paper: Paper) {
  const base = [
    ...paper.title
      .normalize('NFC')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim(),
  ]
    .slice(0, 100)
    .join('')
    .replace(/[. ]+$/u, '');
  return (
    (base && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base) ? base : 'Paper') +
    ' · ' +
    paperHash(paper.id).slice(0, 8)
  );
}
export function paperMetadata(
  artifacts: ArtifactStore,
  collection: { id: string; label: string },
  paper: Paper,
) {
  const text =
    [
      '# ' + paper.title,
      paper.authors.join(', '),
      [paper.year, paper.venue].filter(Boolean).join(' · '),
      paper.url,
      paper.doi && 'DOI ' + paper.doi,
      paper.abstract,
    ]
      .filter(Boolean)
      .join('\n\n') + '\n';
  const artifact = artifacts.put(text);
  const path = paperFilename(paper) + '.md';
  const createdAt = new Date().toISOString();
  const manifest = {
    version: 1,
    kind: 'project-snapshot',
    policyVersion: PROJECT_POLICY_VERSION,
    createdAt,
    consistency: 'per-file-capture',
    entries: [{ path, artifactHash: artifact.hash, size: artifact.size }],
    totalBytes: artifact.size,
    excludedCount: 0,
    partial: false,
    exclusions: [],
  };
  const summary = createKnowledgeGeneration(
    dirname(artifacts.directory),
    {
      ...collection,
      manifestHash: artifacts.put(canonicalJson(manifest)).hash,
      createdAt,
      fileCount: 1,
      totalBytes: artifact.size,
      excludedCount: 0,
      partial: false,
      policyVersion: PROJECT_POLICY_VERSION,
    },
    collection,
  );
  return { summary, documentId: paperHash(path) };
}
