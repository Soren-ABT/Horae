/** A command entered by the user. Each word is passed literally to the existing argv API. */
export interface HostCommand {
  type: 'command';
  executable: string;
  args: string[];
}

type SyntaxFailure = {
  ok: false;
  reason: 'EMPTY' | 'UNTERMINATED_QUOTE' | 'UNSUPPORTED_OPERATOR' | 'CONTROL_CHARACTER';
  offset: number;
};

export type HostCommandParseResult = { ok: true; command: HostCommand } | SyntaxFailure;

export function parseHostCommand(input: string): HostCommandParseResult {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let quoteOffset = 0;
  for (let index = 0; index < input.length; index++) {
    const character = input[index]!;
    if (character === '\0' || character === '\n' || character === '\r')
      return { ok: false, reason: 'CONTROL_CHARACTER', offset: index };
    if (character === '\\' && quote !== "'") {
      let end = index + 1;
      while (input[end] === '\\') end++;
      const count = end - index;
      inWord = true;
      if (input[end] !== '"') {
        word += '\\'.repeat(count);
        index = end - 1;
        continue;
      }
      word += '\\'.repeat(Math.floor(count / 2));
      if (count % 2 === 0) {
        quote = quote ? null : '"';
        quoteOffset = end;
      } else word += '"';
      index = end;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else word += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      quoteOffset = index;
      inWord = true;
    } else if (/\s/u.test(character)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else if ('|&;<>`'.includes(character) || (character === '$' && input[index + 1] === '(')) {
      return { ok: false, reason: 'UNSUPPORTED_OPERATOR', offset: index };
    } else {
      word += character;
      inWord = true;
    }
  }
  if (quote) return { ok: false, reason: 'UNTERMINATED_QUOTE', offset: quoteOffset };
  if (inWord) words.push(word);
  const [executable, ...args] = words;
  if (!executable) return { ok: false, reason: 'EMPTY', offset: 0 };
  return { ok: true, command: { type: 'command', executable, args } };
}
