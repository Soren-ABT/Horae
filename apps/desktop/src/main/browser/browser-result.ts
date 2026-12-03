import {
  BROWSER_LIMITS,
  BrowserToolResultSchema,
  type BrowserCommandEnvelope,
  type BrowserToolResult,
} from '../../../../../packages/contracts/src/browser.js';

export function truncateUtf8(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return { text: value, truncated: false };
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.toString('utf8', 0, end), truncated: true };
}

export function browserResult(
  command: BrowserCommandEnvelope['call']['arguments'],
  fields: Partial<BrowserToolResult> & Pick<BrowserToolResult, 'status'>,
): BrowserToolResult {
  const text = fields.text ?? null;
  const textBytes = text ? Buffer.byteLength(text) : 0;
  const frame = {
    command: command.command,
    tabId: null,
    url: null,
    title: null,
    text,
    truncated: false,
    screenshotPath: null,
    bytes: textBytes,
    scannedBytes: 0,
    elapsedMs: 0,
    message: null,
    ...fields,
  };
  if (
    text &&
    (textBytes > BROWSER_LIMITS.snapshotBytes ||
      Buffer.byteLength(JSON.stringify(frame)) > BROWSER_LIMITS.resultBytes)
  ) {
    const overhead = Buffer.byteLength(
      JSON.stringify({ ...frame, text: '', bytes: BROWSER_LIMITS.snapshotBytes, truncated: true }),
    );
    let bytes = 0,
      escapedBytes = overhead,
      end = 0;
    for (const character of text) {
      const width = Buffer.byteLength(character);
      const escapedWidth = Buffer.byteLength(JSON.stringify(character)) - 2;
      if (
        bytes + width > BROWSER_LIMITS.snapshotBytes ||
        escapedBytes + escapedWidth > BROWSER_LIMITS.resultBytes
      )
        break;
      bytes += width;
      escapedBytes += escapedWidth;
      end += character.length;
    }
    frame.text = text.slice(0, end);
    frame.bytes = bytes;
    frame.truncated = true;
  }
  return BrowserToolResultSchema.parse(frame);
}
