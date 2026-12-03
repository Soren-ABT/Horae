import type { Task, Operation, EvidenceReceipt } from './index.js';

/** Stable read contract; implementations must retain evidence integrity checks. */
export interface TaskView {
  task: Task;
  operations: Operation[];
  evidence: EvidenceReceipt[];
  budget: { limit: number; spent: number; reserved: number; unknown: number; available: number };
}
