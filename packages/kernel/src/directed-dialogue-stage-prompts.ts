import type {
  BilateralDialogueState,
  DialogueSeat,
} from '../../contracts/src/reasoning-dialogue.js';
import { requestedStageAction } from './directed-dialogue-stage.js';

export const stageGoalInstruction =
  '开题和换题时 intent 必填 stageGoal。核对现有说法、验算或找盲区用 EVALUATION；需要当前取舍或定案用 DECISION；要若干方向用 OPTIONS；要能区分方案的试验设计用 EXPERIMENT。deliverable 写清读者、用途和表达形式。requirements 只列需要双方核查的实质问题，一道问题可以只有一项。把用户保留的决定和执行权限写清楚。用户要一个可经四则运算、等权均值或原文核对的确切数值时，把该项编号填入 intent.numericRequirements，例如第二项要求返回精确值就填 ["q2"]。主观评分、计划观测的指标和待估参数留在原有问题中。';

export function numericResultInstructions(state: BilateralDialogueState, hasPeer: boolean) {
  if (!state.directed?.intent?.numericRequirements?.length) return '';
  const finding =
    '仅为 intent.numericRequirements 要求交付的确切数值填写 points[].result，该条观点的 kind 必须是 finding。value 用数值字符串，unit 单列。中间数据、未确定的值、是否同意等判断写进 text。缺数据可在 frontier.unresolved 说明。\n';
  if (!hasPeer) return finding;
  return (
    finding +
    '核对对方数值的检查放在 replies[].checks 里。forResult:true 只标直接核对最终交付值的检查。若原话给的是输入数值，引用它时省略 forResult；独立复算出的结果可单独标 forResult:true。算术可用 SUM、MEAN、PRODUCT、DIFFERENCE、QUOTIENT，支持十进制和分数。直接对照原文用 method:"SOURCE"、sources 和 witness:{kind:"QUOTE",sourceId:"来源ID",text:"本席已读原件中的连续原文"}。阶段交付用 stage.items[].resultRef 指向已核对的 finding 完整 ref。\n'
  );
}

export function comparisonInstructions(state: BilateralDialogueState) {
  const goal = state.directed?.intent?.stageGoal;
  if (
    !state.directed?.optionComparison ||
    state.phase !== 'RESPOND' ||
    (goal !== 'OPTIONS' && goal !== 'DECISION')
  )
    return '';
  return '路线可适用于同一人群或工况。交付 COMPARE 时，在 stage.comparison 写 {requirement:"q1",scenario:"同一输入、预算或限制",routes:[{ref:"路线一的完整ref",implication:"此时的输出、行动或代价"},{ref:"路线二的完整ref",implication:"同一情形下的输出、行动或代价"}]}。评议时把同一输入分别代入两种方法，检查声称的差别。交代结果来自原件、复算还是待检验的预测。如果两种做法在这里相同，明确给出相同结果；其余区别没有证据时保留候选和缺项。\n';
}

export function criticalExchangeInstructions(state: BilateralDialogueState, seat: DialogueSeat) {
  if (state.rounds.at(-1)?.independent)
    return '独立从原题提出有依据的路线，说明机制、成立条件和什么观察会改变判断。只有一条有据就保留一条。';
  if (state.phase === 'DRAFT')
    return seat === 'A'
      ? '从原主张或上轮留下的具体争点出发。说明你的判断、最有力的依据，以及什么条件下需要改判。'
      : '先准确表述刚读到的论点，再用自己的依据审视它。抓住会改变本题答案的前提、反例或替代解释，说明你保留或修订什么。';
  const goal = state.directed?.intent?.stageGoal;
  const action = goal
    ? JSON.stringify(requestedStageAction[goal])
    : '"REVIEW"|"APPLY"|"COMPARE"|"EXPERIMENT"';
  return seat === 'A'
    ? `回应对方最重要的质疑，写出你现在的立场、改变或坚持的理由。若已有可交出的阶段成果，在 stage 提议具体版本：{kind:"PROPOSE",actionKind:${action},nextStep:"具体结论或下一步",use:"适用条件",items:[{requirement:"q1",refs:["已发表的完整观点ref"],status:"ANSWERED"|"DEFERRED"}],reservations:[{ref,impact,reason}]}。nextStep 的文字会直接显示给用户。用原题里的名称写下结论或具体下一步，use 说明谁能据此做什么、适用到哪里。逐项覆盖要求，系统分配的要求编号写在 items[].requirement。原题的变量、型号和引文照原样保留。实验还须 experiment:{observation,ifFirst,ifSecond,inconclusive}，说明怎样看出差别、两种观测各怎样改变决定、区分不开时怎么办。`
    : '读 stageOffer 和 A 的原话后，从你的立场独立检验这份具体交付。给出公开理由；有实质保留时说明它改变行动还是限制结论，没有发现时说明查过的范围。能否按所列条件进入下一步？有 stageOffer 才填 stage:{kind:"ASSESS",offerTurnId:stageOffer.turnId,readiness:"READY"|"BLOCKED",reason,reservations:[{ref,impact,reason}]}。新改的实质版本要让对方看过。';
}

function answerTemplate(numeric: boolean, hasPeer: boolean, exchange: boolean) {
  return {
    proposal: {
      version: 1,
      kind: 'candidate',
      message: '<本席对原问题的公开答复>',
      frontier: { summary: '<当前判断及其边界>', nextSteps: [], unresolved: [] },
    },
    points: [
      {
        id: 'p1',
        kind: numeric ? 'finding' : '<观点类型>',
        text: '<本席提出的观点>',
        addresses: ['q1'],
        basis: '<依据类型>',
        sources: [],
        conditions: [],
        ...(numeric ? { result: { value: '<从本题得出的数值>', unit: '<原题单位，如有>' } } : {}),
      },
    ],
    replies: hasPeer
      ? [
          {
            target: '<对方当前 finding 或 route 的完整 ref>',
            disposition: '<核查后的立场>',
            reason: '<维持或改变判断的理由>',
            checks: [
              {
                requirement: 'q1',
                method: '<实际使用的核查方法>',
                probe: '<具体怎么查>',
                observed: '<实际观察>',
                consequence: '<这改变哪项结论或行动>',
                ...(numeric
                  ? {
                      forResult: true,
                      witness: {
                        kind: 'CALCULATION',
                        operation: '<实际运算>',
                        operands: ['<原题中的输入值>'],
                        result: '<独立复算值>',
                      },
                    }
                  : {}),
              },
            ],
          },
        ]
      : [],
    followUps: [],
    ...(exchange ? { discussion: { status: '<依本轮交付判断>', agreedRefs: [] } } : {}),
  };
}

export function stageAnswerInstructions(exchange: boolean, hasPeer: boolean, numeric: boolean) {
  return [
    'proposal.message 是给对方和用户读的完整公开答复。直接说明你的判断、依据和分歧，用问题本身的名称或对方的原话指明你回应的内容。q1、p1、ref 等内部编号留在结构化字段。用户原题中的设备型号、变量和编号照常保留。保留必要的例子、反例和局限，详略由问题决定。',
    '返回一个 JSON 对象。尖括号表示待填写的字段。依据原题和已读材料独立填写，适用条件中保留用户原先限定的样本、资源和决定权。' +
      JSON.stringify(answerTemplate(numeric, hasPeer, exchange)),
    '缺少只有用户才能提供的关键材料时 proposal.kind 用 needs_input 并说明具体缺项。requiredInputs 中每项填 inputReplies:{supplementId,disposition,reason} 的数组。',
    'sources 引用本席实际读到的原件 ID，如 history.entries 中有正文的 id。比较两席发言时，将对方观点 ref 放在 replies[].target，在 reason 写出你核对了什么。自己推得的观点可填 basis:"推断"、sources:[]。双方观点 ref 和发言 turnId 都不能填入 sources。',
    '给每个观点填写 kind（route、finding、objection、assumption、no_gain），addresses 引用必答项。basis 选「原件」「推断」「设想」。每条都保留 conditions 数组。route 在 conditions 内写适用条件并填 alternative:{mechanism,tradeoff}，no_gain 在 conditions 内列出已核查的范围，其他观点没有附加条件时填 []。修订自己的观点用 supersedes 指向原 ref。replies 逐条回应 requiredReplies。核查对方时，从 claims 里选 seat 与你不同的当前观点，复制其 ref 到 target，填 disposition（ACCEPT、PARTIAL、RETAIN、DEFER）和 reason。',
    hasPeer
      ? '按 target 的 kind 回应。对 finding 或 route 做了核查时，在 reply 中填 checks，支持用 ACCEPT，有实质界限用 PARTIAL，查后仍待定用 DEFER。回应 assumption、no_gain 或没有 challenge 的 objection，用 disposition 和 reason 说明立场，省略 checks。提出反例用 objection 的 target 和 challenge；对带 challenge 的 objection，经核查仍维持原判断时用 RETAIN 和 checks。challenge 和每项 checks 都填 requirement、method、probe、observed、consequence。method 选 BOUNDARY、DERIVATION、SOURCE、SCENARIO。对照已读原件时，将原件 ID 放在这一条 SOURCE 检查自己的 sources 数组内（replies[].checks[].sources）。比较两席的发言用 reason 说明。'
      : '这次写你自己的判断。还没有读到对方的发言，replies 填 []。本轮两席交换公开发言后，再回应对方的意见。',
    'followUps 通常填 []。正常轮流发言、等待对方说明和已做过的核查无需另行安排。只有仍有能改变本次交付的具体试验时才列一项，target 用当前观点 id（如 p1）或可见观点完整 ref，requirement 用该观点 addresses 内的编号（如 q1）。填写 method、clue、check、impact、ifConfirmed、ifRefuted、change:{ifConfirmed,ifRefuted}。change 选 KEEP、NARROW、REVISE、WITHDRAW、ADD_ROUTE。若两个分支选不同版本，加 confirmedRef、refutedRef。沿用 focus 或 outstandingChecks 时填 focusId，probe 引用 check 或 clue。只有缺少能覆盖具体条件的路线才用 missingDirection:true。',
    ...(exchange
      ? [
          '阶段提案或评议放在最外层的 stage 对象，与 proposal、points、replies、discussion 并列。ANSWERED 引用已发表、已核查且 addresses 覆盖该项的 finding 或 route。如果该项只有假设，可填 DEFERRED、refs:[] 和 reason，说明还缺什么以及这会限制哪项判断。',
          '另填 discussion:{status:"CONTINUE"或"RESOLVED",agreedRefs:[]}，只登记确实支持的版本。stage.reservations 区分 BLOCKS_ACTION（会改变当前行动）、LIMITS_CONCLUSION（行动可做，结论有限）、LATER（留待以后），说明理由并引用已发表的完整 ref。允许首个完整轮次交付。到上限仍有争议时，写明未决项。仅评价用 REVIEW，选定用 APPLY，保留多方向用 COMPARE，设计验证用 EXPERIMENT。选型证据不足时可以条件性地移交比较或试验设计。实际执行依照原会话授权。',
          '若有 pendingStageReservations，回应前轮遗留的具体理由，在 reservation.respondsTo 填对应 id。审视 stageOffer 的已有保留时，可在 respondsTo 填其 reservationIds 中对应的编号，解释为什么维持或改变影响等级。',
        ]
      : ['本次先发表对原题的论证；discussion 和 stage 留到两份开场公开后的交换。']),
    'stageOfferPage 是同一提案的节选。按 nextOffset 用 {readDiscussion:{kind:"stage_offer",turnId,offset}} 续读；见 pendingStageReservationsPage 用 {readDiscussion:{kind:"stage_reservations",version,offset}}。翻页时可附 note 记录截至当前页的累计公开要点，包括会改变下一步的反例。下一次同席的 stageReadingNote 带原件位置，沿用前请核对。它仅作阅读笔记。请按已读范围作答。canReadMore 为 false 或仍有决定性条款未读时，评议写明未决范围；若直接提交 ASSESS，offerTurnId 用 stageOfferPage.turnId。',
    '已公开原话可读 {"readDiscussion":{"kind":"speech","turnId":"可见发言ID","view":"message","offset":0}}，按 speechPage.nextOffset 续读。若 priorRounds 有 omitted，offset 是缺段起点；结论依赖缺段时先读原话。观点按 claimPage.nextOffset 用 {"readDiscussion":{"kind":"claims","offset":12}} 翻页。',
    'seatMemory 摘自你自己的既往公开发言。ownReadPages 是本席已收到的回读区间，按 readingPage.nextOffset 用 {readDiscussion:{kind:"readings",offset}} 续查，可按原位置复读。offset 和 total 按区间计数。sharedDiscussion 倒序列出已发表的原话和当事人的回应，按 nextOffset 用 {readDiscussion:{kind:"timeline",offset}} 续读。只有对方明确针对该版本作答才能归为对方立场。history 的 excerpts 仅覆盖标明位置的原句，搜索命中的 matchOffsetBytes 可用于回读。以用户最新纠正为准。',
  ].join('\n');
}
