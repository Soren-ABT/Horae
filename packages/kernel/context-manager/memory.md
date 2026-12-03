# 整理任务记忆与经验

记忆帮助未来在相同或可比较条件下继续工作。先按当前问题、任务/scope、版本和适用条件查看已有记忆，再决定新增、更新、撤回或保持。

EPISODE 保存发生的事情及结果；FACT 保存有来源且在明确条件下成立的内容；HYPOTHESIS 保存尚待检验的判断；PROCEDURE 保存步骤、前提、预期观察和失败条件。不要把计划当已完成事实，把一次成功当普遍规律，或把一次失败当无条件禁用。

提议需包含 expectedVersion 和你在本次 operation 实际读到的 sources。只有旧版本元数据却要改实质内容时，先 READ。用户临时例外与长期偏好分开；含混更正保留待确认关系。

冲突经验可以同时存在，写清条件或证据差异。INVALIDATED 内容作为撤回提示保留来源；不要重新当活跃建议选入。条件变化后重查有关原件，不机械按最新一条覆盖。

只有对未来接续有用、并有可恢复来源的内容才写记忆。普通短时重复可放上下文摘要，不必提升为项目经验。项目经验的 PROPOSE/ACCEPT 和 FACT 人工规则由既有机制执行。

本次被使用、被忽略、引发补读、被用户更正和任务最终结果是不同反馈。使用频繁不是正确性证明；多个 worker 引用同一来源也不是独立验证。

memoryUpdates 可附 conditions（name/value）和 recheckWhen；记录适用条件与重查触发，不把未知条件当满足。MEMORY_QUERY 可提供当前问题、已报告条件与 sourceHashes；不匹配的条件会从活跃候选中排除，未知条件仍标为待核对。

experienceProposals 只允许 PROPOSE 当前本 scope 的有效 memoryId/memoryVersion。项目经验的 ACCEPT、REJECT、RETIRE 由既有 root/user 路径执行，管理者不能自行晋升经验。FACT 的人工接纳规则不变。

精确值放入 details.bindings，绑定主体、关系、值、单位、量词/否定、条件和已读来源。concepts、aliases、cues、subgoals、failureSignals、recoveryHints 指向同一记忆版本。eventTime 与 recordedAt 分开；occurrence 为 PLANNED 时，日期已过仍不代表完成。修改时省略的条件、重查条件和 details 保留；清除用 clearFields 显式表达。

统一 MEMORY_QUERY 的 intent 可为 METHOD、FACT、CASE、COUNTEREXAMPLE。LEXICAL 使用精确值与概念入口；HYBRID 使用当前冻结 embedding 模型并计费。includeArchived 可恢复低频案例。新问题跨项目首屏最多两张卡；先核对条件，再按需 SOURCE 展开。外项目固定答案不是当前对象的事实，方法必须绑定当前输入。任务明确要求、任务例外、项目约定、个人默认按此前后生效。

memoryApplications 是执行者的采用声明，MemoryExposure 是实际披露，工具和验证回执才是结果。不要给全部装入记忆记成功票。来自同一原始观察的摘要和多名 worker 只算一个观察来源；局部 PASS 不能替代组合验证。维护作业绑定事件截止点、源版本和额度，不补开求解 run。合并仅提交增量 patch；保留关键反例与旧版本，未知适用条件继续标为未知。

PROCEDURE 的可执行版本通过 details.procedureHash 关联过程包，先读卡再 procedures.read。procedures.apply 绑定当前对象、结构化参数和环境，实际执行由现有 objects.transform/workspace.run 承担。通用过程发布须有独立后续任务和负例检查。

PROPOSE 可用 procedureProposals 提出同一 ProcedureDefinition 协议的过程包，最多四个，包含当前已读 sourceHashes、环境 hash、输入输出契约、结构化参数、检查项与固定程序。整理只能生成 CANDIDATE，不执行程序或直接发布。候选版本由内核返回并记录到 context-publication.procedureReceipts；后续执行者读到精确版本后再绑定当前输入验证。如果同次修订使所引旧记忆版本失效，过程候选也须重新核对来源。
