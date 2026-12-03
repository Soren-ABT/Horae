import { HoraeError } from '../../../contracts/src/index.js';
import type {
  WorkspaceLanguageRequest,
  WorkspaceLanguageResult,
} from '../../../contracts/src/workspace-language.js';
import type { DiagnosticPosition } from '../../../contracts/src/workspace-diagnostics.js';

export type LanguageFiles = ReadonlyMap<string, string>;
export type AnalysisResult = Pick<
  WorkspaceLanguageResult,
  'diagnostics' | 'locations' | 'hover' | 'truncated' | 'nextOffset'
>;
export interface LanguageAnalysis {
  provider: NonNullable<WorkspaceLanguageResult['provider']>;
  query(request: WorkspaceLanguageRequest): AnalysisResult | Promise<AnalysisResult>;
  close(): void | Promise<void>;
}
export const EMPTY_ANALYSIS: AnalysisResult = Object.freeze({
  diagnostics: [],
  locations: [],
  hover: null,
  truncated: false,
  nextOffset: null,
});
export const MAX_DIAGNOSTICS = 2000;
export const MAX_LOCATIONS = 200;

export function requirePosition(text: string, position: DiagnosticPosition): void {
  const line = text.split(/\r\n|\n|\r/)[position.line];
  if (line === undefined || position.character > line.length)
    throw new HoraeError('INVALID_LANGUAGE_POSITION', 'Position is outside the captured document');
}

export function pageDiagnostics(
  request: Extract<WorkspaceLanguageRequest, { operation: 'diagnostics' }>,
  items: AnalysisResult['diagnostics'],
): AnalysisResult {
  const end = Math.min(items.length, MAX_DIAGNOSTICS, request.offset + request.limit);
  return {
    ...EMPTY_ANALYSIS,
    diagnostics: items.slice(request.offset, end),
    truncated: items.length > MAX_DIAGNOSTICS,
    nextOffset: end < Math.min(items.length, MAX_DIAGNOSTICS) ? end : null,
  };
}
