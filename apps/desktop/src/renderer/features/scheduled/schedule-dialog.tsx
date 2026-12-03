import {
  useScheduleDialogController,
  type ScheduleDialogProps,
} from './schedule-dialog-controller.js';
import { ScheduleDialogView } from './schedule-dialog-view.js';
import { createPortal } from 'react-dom';

export function ScheduleDialog(props: ScheduleDialogProps) {
  return createPortal(
    <ScheduleDialogView {...useScheduleDialogController(props)} />,
    document.body,
  );
}
