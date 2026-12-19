export const sessionGoals: Record<string, string> = {
  '中断当前运行会替换 {count} 条待发消息。仍要中断并发送吗？':
    'Interrupting will replace {count} queued messages. Interrupt and send anyway?',
  '编辑第 {index} 条待发消息': 'Edit queued message {index}',
  编辑待发消息: 'Edit queued message',
  保存到原位置: 'Save in place',
  '放弃这次编辑？输入框中的草稿会保留。':
    'Discard these edits? Your composer draft will be preserved.',
  '保留原有的 {count} 个附件。': 'The original {count} attachments will be kept.',
  '编辑期间队列会继续执行。保存只替换这条待发消息，输入框草稿不受影响。':
    'The queue keeps running while you edit. Saving replaces only this queued item and leaves the composer draft intact.',
  '队列已变化，无法替换原消息。请核对对话后再决定是否另行发送。':
    'The queue changed. This item cannot be replaced. Check the chat before sending a separate message.',
  '未能确认待发消息的状态。': 'Could not confirm the queued message status.',
  持续目标: 'Ongoing goal',
  目标已完成: 'Goal completed',
  目标已取消: 'Goal canceled',
  目标预算不足: 'Goal budget reached',
  目标待处理: 'Goal needs attention',
  目标已暂停: 'Goal paused',
  目标进行中: 'Goal active',
  '已停止自动接续。已经发生的修改和费用会保留。':
    'Automatic continuation has stopped. Existing changes and charges remain.',
  '目标已暂停。恢复后会沿用已用额度和当前权限。':
    'The goal is paused. Resuming keeps previous usage and current permissions.',
  '剩余预算不足以覆盖下一次请求。请先调整目标预算。':
    'The remaining budget cannot cover the next request. Adjust the goal budget first.',
  '已达到接续次数上限。需要继续时，请先调高上限。':
    'The continuation limit was reached. Increase it to continue.',
  '请先在对话中回应问题，再恢复目标。': 'Answer the question in chat before resuming this goal.',
  '上一次操作的结果或费用仍待核对。请先在对话中处理。':
    'The previous result or charge is unconfirmed. Resolve it in chat first.',
  '会话已经结束，无法继续此目标。': 'This conversation has ended. The goal cannot continue.',
  '请先核对当前会话中的提醒，再恢复目标。':
    'Review the notices in this chat before resuming the goal.',
  '未能读取目标。请重新读取后再操作。': 'Could not load the goal. Reload it before making changes.',
  '未能确认目标更新。请核对最新状态再操作。':
    'The update could not be confirmed. Check the latest goal before trying again.',
  '已接续 {used}/{limit} 次': '{used}/{limit} continuations',
  '每次最多 {count} 步': 'Up to {count} steps per run',
  '已用 {used}，预留 {reserved} token': '{used} tokens used, {reserved} reserved',
  '上限 {count}': 'Limit {count}',
  目标与验收条件: 'Goal and completion criteria',
  '写清要交付什么、如何验证，以及何时需要停下来询问。':
    'Describe the deliverable, how to verify it and when to stop and ask.',
  接续次数上限: 'Max continuations',
  每次最多步数: 'Steps per run',
  '目标总预算（token）': 'Goal budget (tokens)',
  '只使用会话预算，不另设目标 token 上限':
    'Use only the conversation budget, with no extra token cap for this goal',
  '启动后会自动接续并消耗模型额度。预算含输入及输出预留，原有权限和审批仍然有效。':
    'The goal continues automatically and uses model credits. Budget checks include input and reserved output. Current permissions and approvals still apply.',
  '修改会保留累计用量和接续次数。暂停或受阻的目标需要手动恢复。':
    'Edits keep previous usage and continuation counts. Resume paused or blocked goals manually.',
  '接续次数上限须高于已接续次数。': 'Set a limit above the number of continuations already used.',
  '预算不能低于已用和预留的总量。': 'The budget must cover both used and reserved tokens.',
  '目标已变化。请保留需要的文字，返回核对后重新编辑。':
    'This goal changed. Copy any edits you need, then go back to review the latest goal.',
  启动持续目标: 'Start ongoing goal',
  保存目标: 'Save goal',
  '设置验收条件、自动接续次数和预算': 'Set completion criteria, continuation limits and budget',
  暂停目标: 'Pause goal',
  查看目标: 'View goal',
  新建目标: 'New goal',
  '当前运行由你单独启动。暂停或取消目标不会停止这次运行。':
    'The current run started separately. Pausing or canceling this goal leaves it running.',
  '取消后不再自动接续，已发生的修改和费用会保留。':
    'Canceling stops automatic continuation. Existing changes and charges remain.',
  取消目标: 'Cancel goal',
  确认取消目标: 'Confirm cancellation',
  编辑目标: 'Edit goal',
  恢复目标: 'Resume goal',
};
