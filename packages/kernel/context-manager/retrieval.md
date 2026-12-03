# 按证据缺口检索

将缺口写成可回答的问题，并说明它影响哪个决定。区分缺来源、缺反例、缺适用条件、来源冲突和全文覆盖不足。

先复用已知 ID/引用/页号，准确补读比重复广搜更直接。没有定位时，在当前知识绑定内查询；读实际返回片段，检查限定词、版本和相邻条件。需要父段、表头、脚注或前后段时继续展开，不能仅根据标题宣布找到答案。

每次检索后把原问题、实际证据和当前候选回答一起比较：哪个判断得到支持，哪个仍缺，是否出现反例，是否只是重复同一原件。返回片段只证明你读取了这些片段，不证明整篇文献已读。

新查询应改变一个具体不足：实体/术语歧义、缺少的条件、反例、替代解释或精确位置。不要用措辞略变但信息需求不变的查询消耗剩余预算。

满足明确 stopCondition、没有新增信息或达到预算时停止。若下一步需要实验/计算，返回相应 gap，交执行者处理。充分性建议不是研究验收结论。

全文阅读任务按目录/页/段落顺序处理，并记录未读和需视觉复核范围；不能用 top-k 搜索替代全量义务。工具返回截断或失败时，保留实际状态并按 nextOffset/原件入口继续。

候选目录截断时使用 CANDIDATE_LIST 的 offset 翻页；HISTORY_LIST 用于当前消费者的历史。多个知识库必须指定 collectionId。KNOWLEDGE_SEARCH 返回精确片段、所在结构块和 relatedBlockIds；来源偏移属于各自 artifactHash 的 UTF-8 字节。父标题、相邻段及表头均需实际读取后才能据此写摘要。

readingAnalyses 可报告本次已送达原文的分析：artifactHash、offsetBytes、lengthBytes、status（ANALYZED / UNRESOLVED / NEEDS_VISUAL）、具体 note。已送达与已分析分别登记；发现表格、公式或缺失文字层需要视觉核验时使用 NEEDS_VISUAL。不能给未出现在本次实际输入中的范围记为已分析。

全文阅读先用 KNOWLEDGE_LIST 获取授权文档目录，再通过 PROPOSE.readingPlans START 指定 collectionId、documentId、visual（AUTO 或 ALL_PAGES）与 purpose。内核将按段/页顺序创建后续作业并送达当前单元。sequentialReading.currentUnits 给出本批 planId 对应的全部 unitId（每批最多 8 个正文单元，视觉页单独处理）；current 保留首个单元入口；使用 unitAnalyses 报告实际分析、术语定义、公式及单位、与先前单元的论证关系。未分析的单元不能跳过；NEEDS_VISUAL 或 UNRESOLVED 保留问题，通过 readingPlans RESUME 后补读解决。STOP 仅记录停止，不表示全文完成。readingProgress 的 firstUnreadOffset 是文字送达进度，sequentialReading 是逐段任务进度，两者不互相代领。

KNOWLEDGE_SEARCH.mode=HYBRID 使用已配置的语义检索 API，LEXICAL 使用确定性块检索。语义索引按授权范围构建并计费；查询失败时可以回到词法结果。你在实际返回片段上重排，selection 顺序就是优先级，不能凭相关性评分授予研究结论。需要反例或限定条件时读取 relatedBlockIds。

每次搜索可标注 gapId；通过 PROPOSE.gaps 新建明确缺口，通过 gapUpdates 报告 COVERED / INFORMATION_EXHAUSTED / BUDGET_EXHAUSTED / EXECUTOR_REQUIRED / OPEN。COVERED 必须引用真实 sourceReadIds。缺口关闭是模型报告，不是成果验收。

PDF_PAGE 的 LAYOUT 返回物理页和布局目录，VISION 渲染原 PDF 并交给文档视觉模型，页图真实进入 API 请求。视觉产物是有来源的模型转写；不把它当原 PDF 文字层或独立验证。精确取数、公式、跨页表头和脚注保留疑点。需要全页视觉复核时选择 ALL_PAGES。
