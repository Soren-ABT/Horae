import { toast } from '../../ui/toast.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

/** Every action here opens the same native pickers the library and project flows already use. */
export function ImportSettings() {
  const run = (action: () => Promise<unknown>, done: string) => {
    void action()
      .then(() => toast({ title: done, tone: 'success' }))
      .catch((error) => toast({ title: '导入未完成', description: String(error), tone: 'error' }));
  };
  return (
    <SettingsPage
      title="导入"
      description="把本地资料、项目快照或 PDF 带进 Horae，导入后仍需在任务中显式绑定。"
    >
      <SettingsSection title="资料">
        <SettingsCard>
          <SettingsRow
            label="导入资料文件夹"
            description="注册文件夹内的 Markdown 与纯文本，作为可检索的资料集合。"
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => run(() => window.horae.importKnowledgeCollection(), '资料已导入')}
              >
                选择文件夹
              </button>
            }
          />
          <SettingsRow
            label="导入 PDF"
            description="提取文本层并保存原件；不包含 OCR。"
            control={
              <button
                type="button"
                className="st-button"
                onClick={() =>
                  run(
                    () => window.horae.importKnowledgePdfs({ requestId: crypto.randomUUID() }),
                    'PDF 已导入',
                  )
                }
              >
                选择文件
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="项目">
        <SettingsCard>
          <SettingsRow
            label="导入项目快照"
            description="只读快照，导入时捕获文件内容；源目录后的修改不会自动同步。"
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => run(() => window.horae.importProjectSnapshot(), '项目快照已导入')}
              >
                选择文件夹
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
