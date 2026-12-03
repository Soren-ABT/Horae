import { useScheduledSidebarController } from './scheduled-sidebar-controller.js';
import { ScheduledSidebarView } from './scheduled-sidebar-view.js';

export function ScheduledSidebar({ onOpenTask }: { onOpenTask: (taskId: string) => void }) {
  return <ScheduledSidebarView {...useScheduledSidebarController()} onOpenTask={onOpenTask} />;
}
