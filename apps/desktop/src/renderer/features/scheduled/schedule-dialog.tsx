import {
  useScheduleDialogController,
  type ScheduleDialogProps,
} from './schedule-dialog-controller.js';
import { ScheduleDialogView } from './schedule-dialog-view.js';

export function ScheduleDialog(props: ScheduleDialogProps) {
  return <ScheduleDialogView {...useScheduleDialogController(props)} />;
}
