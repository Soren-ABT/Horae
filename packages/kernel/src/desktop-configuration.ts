import { createHash, randomUUID } from 'node:crypto';
import { canonicalJson, HoraeError } from '../../contracts/src/index.js';
import type { DesktopConfiguration } from '../../contracts/src/desktop-read.js';
import type { NavigationProject, RunPresetVersion } from '../../contracts/src/navigation.js';
import type { Store } from '../../storage/src/index.js';

const MAX_BYTES = 2 * 1024 * 1024;
// A JSON record occupies at least one byte, so this cannot reject a fitting directory.
const MAX_ITEMS = MAX_BYTES;
const projects = `FROM records INDEXED BY records_desktop_projects
  WHERE kind='navigation-project' AND COALESCE(json_extract(json,'$.deletedAt'),'')='' ORDER BY id LIMIT ?`;
const presets = `FROM records h INDEXED BY records_desktop_presets
  LEFT JOIN records v ON v.kind='run-preset-version'
    AND v.id=h.id || ':' || json_extract(h.json,'$.revision')
  WHERE h.kind='run-preset' AND COALESCE(json_extract(h.json,'$.deletedAt'),'')='' ORDER BY h.id LIMIT ?`;

/** One confirmed directory per actor. The epoch forces a full reply after actor replacement. */
export class DesktopConfigurationReader {
  private readonly epoch = randomUUID();
  private cached: { hash: string; value: DesktopConfiguration } | undefined;
  constructor(
    private readonly store: Store,
    private readonly preset: (input: { presetId: string; revision: number }) => RunPresetVersion,
  ) {}

  private measure(sql: string, remainingBytes: number): { count: number; bytes: number } {
    let count = 0,
      bytes = 0;
    const rows = this.store.db.prepare(sql).iterate(MAX_ITEMS + 1) as Iterable<{
      bytes: number | null;
    }>;
    for (const row of rows) {
      if (row.bytes === null)
        throw new HoraeError('PRESET_NOT_FOUND', 'The exact preset version was not found');
      bytes += row.bytes;
      count++;
      if (bytes > remainingBytes)
        throw new HoraeError(
          'DESKTOP_CONFIGURATION_TOO_LARGE',
          'The project and preset directory exceeds the desktop read limit.',
        );
    }
    return { count, bytes };
  }

  read(knownHash?: string): { hash: string; value: DesktopConfiguration | null } {
    const revision =
      (
        this.store.db
          .prepare("SELECT json FROM metadata WHERE key='desktop-configuration-revision'")
          .get() as { json: string } | undefined
      )?.json ?? '0';
    const hash = createHash('sha256')
      .update(canonicalJson({ epoch: this.epoch, revision }))
      .digest('hex');
    if (knownHash === hash) return { hash, value: null };
    if (this.cached?.hash === hash) return this.cached;
    const projectSize = this.measure(
      `SELECT length(CAST(json AS BLOB)) AS bytes ${projects}`,
      MAX_BYTES,
    );
    const presetSize = this.measure(
      `SELECT length(CAST(v.json AS BLOB)) AS bytes ${presets}`,
      MAX_BYTES - projectSize.bytes,
    );
    const projectRows = this.store.db
      .prepare(`SELECT json ${projects}`)
      .all(projectSize.count) as Array<{
      json: string;
    }>;
    const heads = this.store.db
      .prepare(`SELECT h.id, json_extract(h.json,'$.revision') AS revision ${presets}`)
      .all(presetSize.count) as Array<{ id: string; revision: number }>;
    const value: DesktopConfiguration = {
      projects: projectRows
        .map((row) => JSON.parse(row.json) as NavigationProject)
        .sort((a, b) => a.name.localeCompare(b.name)),
      presets: heads
        .map((head) => this.preset({ presetId: head.id, revision: head.revision }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      preferences: this.store.getRecord('navigation-preferences', 'default') ?? {
        revision: 1,
        defaultPresetId: null,
      },
    };
    if (Buffer.byteLength(canonicalJson(value)) > MAX_BYTES)
      throw new HoraeError(
        'DESKTOP_CONFIGURATION_TOO_LARGE',
        'The project and preset directory exceeds the desktop read limit.',
      );
    this.cached = { hash, value };
    return this.cached;
  }
}
