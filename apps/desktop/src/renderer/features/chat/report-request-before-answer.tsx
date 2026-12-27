import { t } from '../../i18n.js';
import { Icon } from '../../icons.js';
import type { MessageActionsProps } from '../../workspace-message-toolbar.js';
import type { ReportAnswerOrigin } from '../../message-navigation.js';

export function ReportRequestBeforeAnswer({
  item,
  previousQuestion,
  openReport,
}: {
  item: MessageActionsProps['item'];
  previousQuestion: string | undefined;
  openReport: (origin: ReportAnswerOrigin) => void;
}) {
  const request = item.reportRequest;
  if (!request) return null;
  const question = request.question.trim() !== previousQuestion?.trim() ? request.question : null;
  return (
    <button
      type="button"
      className="reasoning-status-line"
      data-report-request={request.workUnitId}
      onClick={() =>
        openReport({
          reportWorkUnitId: request.workUnitId,
          reportArtifactHash: request.reportArtifactHash,
          source: {
            kind: 'MESSAGE',
            taskId: item.taskId,
            messageId: item.id,
            sequence: item.sequence,
            artifactHash: item.artifactHash,
          },
        })
      }
    >
      <span className="transcript-report-link">
        <Icon name="reasoning" size={14} />
        {t('深入推理 · 查看报告')}
        <Icon name="chevron" size={12} />
      </span>
      {question && <span className="transcript-report-question">{question}</span>}
      {request.numericUnconfirmed && (
        <span className="transcript-report-reason" role="status">
          {t('答复与推理报告的数值是否一致，尚未确认。')}
        </span>
      )}
    </button>
  );
}
