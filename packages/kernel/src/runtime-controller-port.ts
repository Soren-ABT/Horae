import type { TaskView } from './engine.js';
import type { UserTaskView } from '../../contracts/src/user-task.js';
export interface RootExecutionPort {
  current(): Promise<UserTaskView>;
  step(current: UserTaskView, allowModel: boolean): Promise<{ view: TaskView; again: boolean }>;
}
