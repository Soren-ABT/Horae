import { t } from './i18n.js';
import { useState } from 'react';
import { Dialog } from './design/primitives.js';

export function TaskDiagnosticsExport({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState('');
  const [through, setThrough] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');
  const save = async () => {
    if (saving) return;
    setError('');
    setSaved('');
    setSaving(true);
    try {
      const result = await window.horae.exportTaskDiagnostics({
        taskId,
        ...(from ? { from: new Date(from).toISOString() } : {}),
        ...(through ? { through: new Date(through).toISOString() } : {}),
      });
      if (result) setSaved(result.path);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t('无法导出诊断包。'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <button className="text-button" type="button" onClick={() => setOpen(true)}>
        {t('导出诊断包')}
      </button>
      {open && (
        <Dialog open title={t('导出任务诊断包')} onClose={() => !saving && setOpen(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <p>
              {t('导出当前状态、预算和所选时间范围内的事件及关联回执。留空时从最近的记录开始。')}
            </p>
            <label>
              {t('开始时间（可选）')}
              <input
                type="datetime-local"
                value={from}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label>
              {t('结束时间（可选）')}
              <input
                type="datetime-local"
                value={through}
                onChange={(event) => setThrough(event.target.value)}
              />
            </label>
            {error && <p role="alert">{error}</p>}
            {saved && <p role="status">{t('已导出到 {path}', { path: saved })}</p>}
            <button className="primary-button" type="submit" disabled={saving}>
              {saving ? t('正在导出…') : t('导出 JSON')}
            </button>
          </form>
        </Dialog>
      )}
    </>
  );
}
