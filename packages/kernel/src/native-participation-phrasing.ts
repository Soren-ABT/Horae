const seats = ['两位助手', '两名助手', '两个助手', '两席'];
const separately = ['独立', '分别', '各自'];
const actions = ['核对', '复核', '核实', '验算', '判断', '评估', '审查', '比较', '检查'];
const marks = ['，', ','];
const result = ['结果', '结论', '建议', '均确认', '均认为', '都认为', '一致认为', '两者一致'];
const dispatch = [
  ['我'],
  ['', '已', '已经', '刚', '刚刚'],
  ['发起', '启动'],
  ['', '了'],
  ['双席讨论', '双助手讨论', '两位助手的讨论'],
  ['。', '！', '!', '）', ')'],
];
const statements = [
  [seats, separately, actions, ['后', '完毕', '完成'], marks, result],
  [['经', '经过'], seats, separately, actions, ['', '后'], marks, result],
  [
    seats,
    ['已', '已经', '均已', '都已'],
    ['', ...separately],
    actions,
    ['', '过', '完毕'],
    marks,
    result,
  ],
  [['', '（', '('], ...dispatch],
  [
    ['（', '('],
    ['用户', '你'],
    ['要求', '点名要求', '明确要求'],
    seats,
    separately,
    actions,
    marks,
    ...dispatch,
  ],
];

// Match token sequences progressively so an ordinary “我核对了” streams as soon as “核” arrives.
function matchStart(line: string, tokens: string[][]) {
  let positions = new Set([0]),
    partial = false;
  for (const options of tokens) {
    const next = new Set<number>();
    for (const pos of positions) {
      const tail = line.slice(pos);
      for (const option of options) {
        if (tail.startsWith(option)) next.add(pos + option.length);
        else if (option.startsWith(tail)) partial = true;
      }
    }
    positions = next;
    if (!positions.size) break;
  }
  return positions.size ? 'claimed' : partial ? 'possible' : 'plain';
}

export function attributionLinePrefix(raw: string): 'claimed' | 'possible' | 'plain' {
  let possible = false;
  const line = raw.trimStart();
  for (const pattern of statements) {
    const state = matchStart(line, pattern);
    if (state === 'claimed') return state;
    possible ||= state === 'possible';
  }
  return possible ? 'possible' : 'plain';
}

const instruction = new RegExp(
  '(?:^|[。！？；\\n])\\s*(?:请(?:让|安排)?|麻烦(?:让|安排)?|希望(?:让|安排)|让)' +
    `(?:${seats.join('|')})(?:${separately.join('|')})(?:${actions.join('|')})`,
  'u',
);
export const mentionsSeats = /两位助手|两名助手|两个助手|两席|双席|双助手/u;
export const documentOrQuote =
  /[“”「」『』‘’"'\x60]|转述|转达|转发|转告|代写|代拟|改写|润色|仿写|翻译|译为|译成|译作|原话|原文|摘录|抄写|模拟|举例|例句|示例|文案|对白|台词|稿件|草稿|发给|替我回|帮我回|帮我写|给同事|给客户|角色扮演|对方说|对方回复|复盘|回顾|什么意思|这句话的|写一|写个|邮件|脚本|代发|quote|draft|translate|example|rewrite/iu;
export function requestsAction(question: string) {
  return (
    !documentOrQuote.test(question) &&
    instruction.test(question) &&
    !mentionsSeats.test(question.replace(instruction, ''))
  );
}

export function claimsDialogueParticipation(answer: string) {
  if (
    documentOrQuote.test(answer) ||
    /(?:^|\n)\s*(?:>|[-*]\s)|[:：]\s*\n|上次|此前|之前|当时|历史|曾经|引述|文中|材料中/u.test(
      answer,
    )
  )
    return false;
  return answer
    .split('\n')
    .some((line) => attributionLinePrefix(line) === 'claimed' && !/^[^。！\n]*[？?]/u.test(line));
}
