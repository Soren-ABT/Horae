import { type ModelResourceSettingsViewProps } from './model-resource-settings-view.js';
export type BulkModelsFormProps = Pick<
  ModelResourceSettingsViewProps,
  | 'importBulk'
  | 'fetchBulk'
  | 'onChange'
  | 'role'
  | 'bulkConnection'
  | 'setBulkConnection'
  | 'bulk'
  | 'setBulk'
  | 'bulkStatus'
  | 'busy'
  | 'catalogRequest'
>;
export function BulkModelsForm({
  importBulk,
  fetchBulk,
  bulkConnection,
  setBulkConnection,
  bulk,
  setBulk,
  bulkStatus,
  busy,
  catalogRequest,
}: BulkModelsFormProps) {
  return (
    <>
      {bulkConnection && (
        <form className="resource-form" aria-label="批量添加模型" onSubmit={importBulk}>
          <label>
            模型 ID
            <textarea
              value={bulk}
              rows={5}
              maxLength={12864}
              placeholder="每行一个模型 ID"
              onChange={(e) => setBulk(e.target.value)}
            />
          </label>
          <div className="resource-form-actions">
            <button type="button" className="text-button" disabled={busy} onClick={fetchBulk}>
              读取模型列表
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => {
                catalogRequest.current += 1;
                setBulkConnection(null);
              }}
            >
              取消
            </button>
            <button type="submit" className="primary-button" disabled={busy || !bulk.trim()}>
              添加
            </button>
          </div>
          {bulkStatus && (
            <p className="resource-status" role="status">
              {bulkStatus}
            </p>
          )}
        </form>
      )}
    </>
  );
}
