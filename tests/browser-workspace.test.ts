import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BrowserPreferencesSchema,
  BrowserWorkspaceInputSchema,
  browserLinkDestination,
  normalizeSitePattern,
  siteDecision,
} from '../packages/contracts/src/browser-workspace.js';
import {
  RootTurnContexts,
  type RootTurnContextHost,
} from '../packages/kernel/src/root-turn-context.js';
import { attachmentAssociationId } from '../packages/kernel/src/attachment-state.js';
import type { Task } from '../packages/contracts/src/index.js';
import type { CollaborationSlot } from '../packages/contracts/src/collaboration.js';
import { BrowserCommandSchema } from '../packages/contracts/src/browser.js';
import { BrowserLibrary } from '../apps/desktop/src/main/browser/browser-library.js';
import { annotationImage, annotationPdf } from '../packages/documents/src/browser-annotation.js';
import { buildRequest } from '../packages/providers/src/adapter.js';
import { ConnectionConfigSchema } from '../packages/providers/src/types.js';
const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
describe('the browser workspace', () => {
  it('separates page destinations from assistant control and classifies exact loopback addresses', () => {
    const prefs = BrowserPreferencesSchema.parse({ control: false, localLinks: 'system' });
    for (const host of ['localhost', 'dev.localhost', '127.0.0.2', '[::1]'])
      expect(browserLinkDestination('http://' + host + ':3000/a', prefs)).toBe('system');
    for (const host of ['127.example.com', 'localhost.example', 'example.com'])
      expect(browserLinkDestination('https://' + host, prefs)).toBe('builtin');
    expect(() => browserLinkDestination('https://user:password@example.com', prefs)).toThrow();
    expect(
      BrowserWorkspaceInputSchema.parse({ action: 'preferences', values: { fullAddress: true } }),
    ).toEqual({ action: 'preferences', values: { fullAddress: true } });
  });
  it('uses scheme, label boundaries, port and the most specific site rule', () => {
    const rules = [
      {
        pattern: normalizeSitePattern('https://*.example.com:8443/'),
        permission: 'browse',
        decision: 'block',
      },
      { pattern: 'https://accounts.example.com:8443', permission: 'browse', decision: 'ask' },
    ] as const;
    const read = (url: string) => siteDecision([...rules], url, 'browse');
    expect(read('https://work.example.com:8443/doc')).toBe('block');
    for (const url of [
      'https://example.com:8443',
      'http://work.example.com:8443',
      'https://work.example.com',
      'https://accounts.example.com:8443',
    ])
      expect(read(url)).toBe('ask');
    for (const url of [
      'https://*.ex*ample.com',
      'https://user:pw@example.com',
      'https://example.com/path',
    ])
      expect(() => normalizeSitePattern(url)).toThrow();
  });
  it('persists work identities and never serializes the temporary persona', () => {
    const dir = mkdtempSync(join(tmpdir(), 'horae-browser-library-'));
    roots.push(dir);
    const lib = new BrowserLibrary(dir);
    const research = lib.create('Research');
    lib.updatePreferences({ profile: research.id, askSave: true });
    lib.recordVisit(research.id, 'https://example.com/', 'Title', null);
    const temp = lib.openIdentity('temporary');
    lib.recordVisit(temp.id, 'https://private.test/', 'private marker', null);
    lib.import(research.id, [
      { title: 'One', url: 'https://example.com', folder: 'A' },
      { title: 'Duplicate', url: 'https://example.com/', folder: 'A' },
    ]);
    expect(new BrowserLibrary(dir).profile(research.id).bookmarks).toHaveLength(1);
    expect(new BrowserLibrary(dir).profile('work').history).toHaveLength(0);
    expect(readFileSync(join(dir, 'workspace.json'), 'utf8')).not.toContain('private marker');
    lib.release(temp.id);
    expect(() => lib.profile(temp.id)).toThrow();
  });
  it('includes the selected annotation only for the current user message, authorized task and frozen vision binding', () => {
    const task = { id: 'client', inputVersion: 4, authorizationVersion: 2 } as Task;
    const model = {
      provider: 'openai',
      model: 'vision',
      connectionId: 'shared',
      connectionRevision: 3,
    } as CollaborationSlot['modelBinding'];
    const resources = {
      pools: [{ members: [{ capabilities: { vision: true }, slot: { modelBinding: model } }] }],
    };
    const target = { kind: 'MESSAGE' as const, messageId: 'current' };
    const pdf = annotationPdf(Buffer.from([255, 216, 255, 217]), 80, 40);
    const association = {
      taskId: task.id,
      authorizationVersion: task.authorizationVersion,
      state: 'ACTIVE',
      target,
      items: [
        {
          fileName: 'Horae-browser-selection-fixture.pdf',
          originalSize: pdf.length,
          originalHash: 'original',
          document: { mediaType: 'application/pdf' },
        },
      ],
    };
    const records = new Map<string, unknown>([
      ['task-resources/' + task.id, resources],
      ['task-attachment/' + attachmentAssociationId(task.id, target), association],
    ]);
    const context = new RootTurnContexts(
      {
        getRecord: <T>(kind: string, id: string) => records.get(kind + '/' + id) as T | undefined,
        listRecords: () => [],
      },
      {
        read: () => pdf,
        put: (data) => ({ hash: 'bounded-image', size: Buffer.byteLength(data) }),
      },
      {
        messages: () => [{ id: 'current', role: 'user', inputVersion: 4 }],
      } as unknown as RootTurnContextHost,
    );
    expect(context.annotation(task, model)).toMatchObject({ width: 80, height: 40 });
    expect(context.annotation(task, { ...model, connectionRevision: 4 })).toBeNull();
    expect(context.annotation(task, { ...model, provider: 'anthropic' })).toBeNull();
    expect(context.annotation({ ...task, inputVersion: 5 }, model)).toBeNull();
    expect(context.annotation({ ...task, authorizationVersion: 3 }, model)).toBeNull();
    association.state = 'REVOKED';
    expect(context.annotation(task, model)).toBeNull();
  });
  it('rejects unbounded or untyped batch commands', () => {
    const batch = {
      command: 'batch',
      tabId: 'tab-1234567890abcdef',
      actions: [{ command: 'snapshot' }],
    };
    expect(BrowserCommandSchema.safeParse(batch).success).toBe(true);
    expect(
      BrowserCommandSchema.safeParse({ ...batch, actions: Array(9).fill(batch.actions[0]) })
        .success,
    ).toBe(false);
    expect(
      BrowserCommandSchema.safeParse({ ...batch, actions: [{ command: 'evaluate' }] }).success,
    ).toBe(false);
  });
  it.each(['openai', 'anthropic', 'google'] as const)(
    'preserves the native %s transcript with the actual selected image',
    (provider) => {
      const jpeg = Buffer.from([255, 216, 255, 217]);
      const pdf = annotationPdf(jpeg, 90, 40);
      const image = annotationImage(pdf);
      expect(image?.data).toBe(jpeg.toString('base64'));
      expect(annotationImage(Buffer.from('ordinary PDF'))).toBeNull();
      const config = ConnectionConfigSchema.parse({
        id: 'fixture',
        label: 'Fixture',
        provider,
        model: 'model',
        revision: 1,
        capabilities: { nativeContinuation: true, streaming: true, tools: true, reasoning: false },
      });
      const raw =
        provider === 'openai'
          ? { input: [{ role: 'user', content: 'original' }] }
          : provider === 'anthropic'
            ? { messages: [{ role: 'user', content: 'original' }] }
            : { contents: [{ role: 'user', parts: [{ text: 'original' }] }] };
      const body = buildRequest(config, {
        prompt: 'original',
        maxOutputTokens: 1000,
        images: [image!],
        native: { provider, body: raw },
      });
      expect(JSON.stringify(body)).toContain(image!.data);
      expect(JSON.stringify(body)).toContain('original');
      expect(JSON.stringify(raw)).not.toContain(image!.data);
    },
  );
});
