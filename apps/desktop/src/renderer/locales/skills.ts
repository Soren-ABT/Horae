export const skills: Record<string, string> = {
  '当前对话未关联可读项目，仅显示全局技能。':
    'This chat has no readable project. Only global skills are shown.',
  技能: 'Skills',
  '查看技能来源，为当前对话选择或停用技能':
    'Review sources, select a skill for this chat, or turn it off',
  验证修复: 'Verify a fix',
  项目技能: 'Project skills',
  个人技能: 'Personal skills',
  插件技能: 'Plugin skills',
  内置技能: 'Built-in skills',
  复现故障与验证修复: 'Reproduce a bug and verify a fix',
  核对研究证据: 'Check research evidence',
  'IEEE 引用与参考文献': 'IEEE citations and references',
  'IEEE 实验设计': 'IEEE experiment design',
  'IEEE 图表': 'IEEE figures and tables',
  'IEEE LaTeX 排版': 'IEEE LaTeX layout',
  'IEEE 论文精读': 'Read an IEEE paper',
  'IEEE 英文润色': 'Polish IEEE manuscripts',
  'IEEE 审稿回复': 'Respond to IEEE reviewers',
  'IEEE 论文评审': 'Review IEEE papers',
  'IEEE 写作材料整理': 'Organize notes for an IEEE paper',
  'IEEE 论文写作': 'Write an IEEE paper',
  '复现问题，核对修复后原来的故障是否仍会出现。':
    'Reproduce a failure and check whether the fix prevents it from recurring.',
  '根据原始证据核对研究结论，比较实验条件。':
    'Check a research claim against its original evidence and compare experimental conditions.',
  '核对正文引文、参考文献和 BibTeX 条目，检查 DOI 与期刊或会议名称。':
    'Check citations, references, BibTeX entries, DOIs and journal or conference names.',
  '对照论文主张检查基线、消融实验、评价指标和比较的公平性。':
    'Review baselines, ablations, metrics and fair comparisons against the claims in a paper.',
  '检查图表、图注和排版，改进结果的可读性。':
    'Review figures, tables, captions and layout to make results easier to read.',
  '排查 IEEEtran 模板、编译、公式、浮动体和双栏排版问题。':
    'Diagnose IEEEtran template, compilation, equation, float and two-column layout issues.',
  '梳理论文的问题、方法、数据集、实验结果和局限。':
    'Identify the research question, methods, datasets, results and limitations of a paper.',
  '翻译或润色英文稿件，调整技术表述与段落结构。':
    'Translate or polish a manuscript in English and refine technical wording and paragraph structure.',
  '整理审稿意见，制定修改计划并逐条起草回复。':
    'Organize reviewer comments, plan revisions and draft a point-by-point response.',
  '从审稿人角度检查选题、创新性、技术论证、实验和表达。':
    'Assess scope, novelty, technical validity, experiments and clarity from a reviewer’s perspective.',
  '根据实验记录、代码、笔记和文献整理写作提纲。':
    'Turn experiment logs, code, notes and literature into a writing brief.',
  '起草或重组 IEEE 论文的标题、摘要、引言、相关工作和方法等部分。':
    'Draft or revise the title, abstract, introduction, related work and methods of an IEEE paper.',
  '未能核对技能来源或对话状态。请从当前目录重新选择。':
    'The skill source or chat state could not be verified. Choose again from this catalog.',
  '技能来源或对话选择已变化。请核对最新目录后再操作。':
    'The skill source or selection changed. Review the updated catalog before trying again.',
  '未能确认技能变更。请核对最新选择。':
    'The change could not be confirmed. Check the current selection.',
  '已为当前对话选择 {name}。': 'Selected {name} for this chat.',
  '已停用当前对话的技能。': 'Skills disabled for this chat.',
  技能名称: 'Skill name',
  技能来源: 'Source',
  原技能位置: 'Previous location',
  技能版本: 'Version',
  适用目录: 'Applies in',
  内容哈希: 'Content hash',
  来源哈希: 'Source hash',
  确认停用技能: 'Disable skill',
  替换技能: 'Replace skill',
  激活技能: 'Activate skill',
  '对话已结束，技能仅供查看。': 'This chat is closed. Skills are read-only.',
  '此对话将停止使用已选技能，也不再自动匹配。之后可重新选择。':
    'This chat will stop using the selected skill and automatic matching. You can select another skill later.',
  '将替换 {name}（{source}，版本 {version}）。':
    'This will replace {name} ({source}, version {version}).',
  '从后续请求开始，仅在此对话的适用范围内使用。工具权限保持不变。':
    'Applies to future requests within scope in this chat. Tool permissions stay the same.',
  刷新技能目录: 'Refresh skill catalog',
  暂无个人技能: 'No personal skills yet',
  '未能读取此对话的技能目录和选择状态。请重试。':
    'Could not load the skill catalog or selection for this chat. Try again.',
  '未能读取个人技能。请重试。': 'Could not load personal skills. Try again.',
  如何添加技能: 'How to add a skill',
  '在 SKILL.md 文件开头填写名称和说明，再写下技能步骤。':
    'Start SKILL.md with a name and description, then add the steps for your skill.',
  核对文稿中的引文: 'Check citations in a draft',
  '将文件放入项目，例如下方路径。对话需要有权读取包含该文件的项目快照。':
    'Add the file to your project using a path like the one below. The chat needs read access to a project snapshot containing the file.',
  '先确认 Horae CLI 已连接此用户资料。以下子命令会提交当前目录中的文件内容，审核通过后刷新此页。':
    'Check that the Horae CLI is connected to this profile. This subcommand submits the file contents from the current directory. Refresh after approval.',
  此范围内没有可用技能: 'No skills in this scope',
  '通过 Horae CLI 提交并审核通过的个人技能会显示在这里。':
    'Personal skills submitted and approved through the Horae CLI appear here.',
  '请核对项目路径与对话的访问范围。': 'Check the project path and this chat’s access.',
  '搜索技能、说明或来源': 'Search skills, descriptions, or sources',
  筛选技能来源: 'Filter by skill source',
  全部来源: 'All sources',
  技能目录: 'Skill catalog',
  已选择: 'Selected',
  '没有匹配的技能。': 'No matching skills.',
  '显示更多技能（还剩 {count} 项）': 'Show more skills ({count} left)',
  按项目路径查看: 'View by project path',
  相对项目路径: 'Relative project path',
  查看目录: 'View catalog',
  清除路径: 'Clear path',
  '请输入项目内的相对路径，例如 src/components。':
    'Enter a relative path within the project, such as src/components.',
  '未手动选择。编程和研究模式可按问题自动匹配内置技能。':
    'No manual selection. Coding and research modes can match built-in skills to a request.',
  '已停用，重新选择后恢复。': 'Disabled. Select a skill to resume.',
  '已选技能的来源或权限发生变化，请重新核对。':
    'The skill source or access changed. Review the current selection.',
  '已选技能不在当前路径的目录中。': 'The selected skill is outside this path’s catalog.',
  '已选技能 · {name}': 'Selected skill · {name}',
  停用技能: 'Turn off skill',
  技能视图: 'Skills view',
  '发送第一条消息后，即可为该对话选择内置、个人、项目或插件技能。':
    'Send a first message to choose a built-in, personal, project, or plugin skill for that chat.',
  '正在读取技能目录…': 'Loading skills…',
};
