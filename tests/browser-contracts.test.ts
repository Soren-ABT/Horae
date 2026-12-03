import { describe, expect, it } from 'vitest';
import {
  BrowserCommandSchema,
  BrowserOriginSchema,
  BrowserToolCallSchema,
  BrowserToolResultSchema,
  BrowserUrlSchema,
  browserOriginAllowed,
  browserOriginOf,
} from '../packages/contracts/src/browser.js';

describe('browser contracts', () => {
  it('accepts only http(s) URLs without credentials', () => {
    expect(BrowserUrlSchema.parse('https://example.com/path?q=1')).toBe(
      'https://example.com/path?q=1',
    );
    expect(() => BrowserUrlSchema.parse('file:///C:/secret.txt')).toThrow();
    expect(() => BrowserUrlSchema.parse('javascript:alert(1)')).toThrow();
    expect(() => BrowserUrlSchema.parse('https://user:pass@example.com/')).toThrow();
  });

  it('normalizes an exact origin and matches it exactly', () => {
    expect(browserOriginOf('https://Example.com:443/a/b')).toBe('https://example.com');
    expect(browserOriginAllowed('https://example.com/x', ['https://example.com'])).toBe(true);
    expect(browserOriginAllowed('https://sub.example.com/x', ['https://example.com'])).toBe(false);
    expect(() => BrowserOriginSchema.parse('https://example.com/path')).toThrow();
    expect(BrowserOriginSchema.parse('https://example.com')).toBe('https://example.com');
  });

  it('requires the command-specific fields', () => {
    expect(BrowserCommandSchema.parse({ command: 'open', url: 'https://example.com' })).toEqual({
      command: 'open',
      url: 'https://example.com',
    });
    expect(() => BrowserCommandSchema.parse({ command: 'open' })).toThrow();
    expect(() =>
      BrowserCommandSchema.parse({ command: 'click', tabId: 'tab-0123456789abcdef' }),
    ).toThrow();
    expect(
      BrowserCommandSchema.parse({
        command: 'type',
        tabId: 'tab-0123456789abcdef',
        ref: 'e1',
        text: 'hello',
      }),
    ).toMatchObject({ submit: false });
  });

  it('wraps every command in one named tool', () => {
    const call = BrowserToolCallSchema.parse({
      name: 'browser.control',
      arguments: { command: 'snapshot', tabId: 'tab-0123456789abcdef' },
    });
    expect(call.name).toBe('browser.control');
    expect(call.arguments.command).toBe('snapshot');
  });

  it('bounds a result and rejects a mismatched command', () => {
    const result = BrowserToolResultSchema.parse({
      status: 'OK',
      command: 'open',
      tabId: null,
      url: 'https://example.com',
      title: 'Example',
      text: 'url=https://example.com',
      truncated: false,
      screenshotPath: null,
      bytes: 24,
      scannedBytes: 0,
      elapsedMs: 5,
      message: null,
    });
    expect(result.status).toBe('OK');
    expect(() => BrowserToolResultSchema.parse({ ...result, command: 'unknown' })).toThrow();
  });
});
