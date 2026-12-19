import { t } from '../../i18n.js';
import { toast } from '../../ui/toast.js';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSection } from '../../ui/index.js';

/** Every action here opens the same native pickers the library and project flows already use. */
export function ImportSettings() {
  const run = (action: () => Promise<unknown>, done: string) => {
    void action()
      .then(() => toast({ title: done, tone: 'success' }))
      .catch((error) =>
        toast({ title: t('导入未完成'), description: String(error), tone: 'error' }),
      );
  };
  return (
    <SettingsPage title={t('导入')} description={t('导入后，在需要的任务中选择这些资料或快照。')}>
      <SettingsSection title={t('资料')}>
        <SettingsCard>
          <SettingsRow
            label={t('导入资料文件夹')}
            description={t('搜索文件夹中的 Markdown 和纯文本。')}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => run(() => window.horae.importKnowledgeCollection(), t('资料已导入'))}
              >
                {t('选择文件夹')}
              </button>
            }
          />
          <SettingsRow
            label={t('导入 PDF')}
            description={t('保存原件并提取文字。扫描件暂不支持文字识别。')}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() =>
                  run(
                    () => window.horae.importKnowledgePdfs({ requestId: crypto.randomUUID() }),
                    t('PDF 已导入'),
                  )
                }
              >
                {t('选择文件')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('项目')}>
        <SettingsCard>
          <SettingsRow
            label={t('导入项目快照')}
            description={t('保存当前文件的只读副本。源文件后续的改动不会同步。')}
            control={
              <button
                type="button"
                className="st-button"
                onClick={() => run(() => window.horae.importProjectSnapshot(), t('项目快照已导入'))}
              >
                {t('选择文件夹')}
              </button>
            }
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
