import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from '@playwright/test';

export function evidenceDirectory(name: string): string {
  const root = process.env.HORAE_E2E_EVIDENCE_ROOT ?? test.info().outputPath('evidence');
  const directory = resolve(root, name);
  mkdirSync(directory, { recursive: true });
  return directory;
}
