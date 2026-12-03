import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BrowserPreferencesSchema,
  normalizeSitePattern,
  siteDecision,
  type Bookmark,
  type BrowserContact,
  type BrowserDownload,
  type BrowserPreferences,
  type BrowserVisit,
  type BrowserSource,
  type SiteRule,
} from '../../../../../packages/contracts/src/browser-workspace.js';

export interface BrowserIdentity {
  id: string;
  name: string;
  history: BrowserVisit[];
  downloads: BrowserDownload[];
  bookmarks: Bookmark[];
  contacts: BrowserContact[];
  rules: SiteRule[];
  passwords: { id: string; origin: string; username: string; encrypted: string }[];
  extensions: string[];
  installedExtensions: string[];
}
function identity(id: string, name: string): BrowserIdentity {
  return {
    id,
    name,
    history: [],
    downloads: [],
    bookmarks: [],
    contacts: [],
    rules: [],
    passwords: [],
    extensions: [],
    installedExtensions: [],
  };
}
type ExternalTaskSource = { task: string; source: Exclude<BrowserSource, 'builtin'> };
interface LibraryFile {
  version: 1;
  externalTasks?: ExternalTaskSource[];
  preferences: BrowserPreferences;
  profiles: BrowserIdentity[];
}
export class BrowserLibrary {
  private data: LibraryFile;
  private readonly temporary = new Map<string, BrowserIdentity>();
  private readonly file: string;
  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    this.file = join(root, 'workspace.json');
    this.data = existsSync(this.file)
      ? (JSON.parse(readFileSync(this.file, 'utf8')) as LibraryFile)
      : {
          version: 1,
          preferences: BrowserPreferencesSchema.parse({}),
          profiles: [identity('work', '默认工作身份')],
        };
    if (this.data.version !== 1 || !Array.isArray(this.data.profiles))
      throw new Error('浏览器资料版本无法读取');
    this.data.preferences = BrowserPreferencesSchema.parse(this.data.preferences);
    for (const p of this.data.profiles) {
      p.installedExtensions ??= [...p.extensions];
      for (const d of p.downloads) if (d.state === 'progressing') d.state = 'interrupted';
    }
  }
  get preferences() {
    return this.data.preferences;
  }
  get externalTasks(): readonly ExternalTaskSource[] {
    return this.data.externalTasks ?? [];
  }
  setTaskSource(task: string, source: BrowserSource) {
    const original = this.externalTasks;
    if ((original.find((item) => item.task === task)?.source ?? 'builtin') === source) return;
    const next = original.filter((item) => item.task !== task);
    if (source !== 'builtin') next.push({ task, source });
    this.data.externalTasks = next;
    try {
      this.flush();
    } catch (error) {
      this.data.externalTasks = [...original];
      throw error;
    }
  }
  get profiles() {
    return this.data.profiles.map(({ id, name }) => ({ id, name }));
  }
  flush() {
    writeFileSync(this.file + '.new', JSON.stringify(this.data), { mode: 0o600 });
    renameSync(this.file + '.new', this.file);
  }
  profile(id: string): BrowserIdentity {
    const found = this.data.profiles.find((p) => p.id === id) ?? this.temporary.get(id);
    if (!found) throw new Error('浏览器身份已关闭');
    return found;
  }
  create(name: string) {
    const p = identity(randomUUID(), name);
    this.data.profiles.push(p);
    this.flush();
    return p;
  }
  openIdentity(existing?: string) {
    const id = existing ?? this.preferences.profile;
    if (id !== 'temporary') return this.profile(id);
    const p = identity('temp-' + randomUUID(), '临时身份');
    this.temporary.set(p.id, p);
    return p;
  }
  release(id: string) {
    this.temporary.delete(id);
  }
  save(id: string) {
    if (!this.temporary.has(id)) this.flush();
  }
  updatePreferences(patch: {
    [K in keyof BrowserPreferences]?: BrowserPreferences[K] | undefined;
  }) {
    if (patch.profile && patch.profile !== 'temporary') this.profile(patch.profile);
    this.data.preferences = BrowserPreferencesSchema.parse({ ...this.preferences, ...patch });
    this.flush();
  }
  recordVisit(id: string, url: string, title: string, taskId: string | null) {
    const p = this.profile(id);
    const top = p.history[0];
    if (top?.url === url && top.taskId === taskId && Date.now() - Date.parse(top.at) < 2000) {
      if (top.title === title) return;
      top.title = title.slice(0, 512);
    } else {
      p.history.unshift({
        id: randomUUID(),
        url,
        title: title.slice(0, 512),
        at: new Date().toISOString(),
        taskId,
      });
      p.history.length = Math.min(5000, p.history.length);
    }
    this.save(id);
  }
  updateRule(id: string, rule: SiteRule, remove = false) {
    const p = this.profile(id);
    const pattern = normalizeSitePattern(rule.pattern);
    p.rules = p.rules.filter((r) => r.pattern !== pattern || r.permission !== rule.permission);
    if (!remove) p.rules.push({ ...rule, pattern });
    this.save(id);
  }
  blocked(id: string, url: string, permission: SiteRule['permission']) {
    return siteDecision(this.profile(id).rules, url, permission) === 'block';
  }
  import(id: string, items: Bookmark[]) {
    const p = this.profile(id);
    const urls = new Set(p.bookmarks.map((b) => b.url));
    for (const item of items) {
      const url = new URL(item.url).href;
      if (urls.has(url)) continue;
      urls.add(url);
      p.bookmarks.push({ ...item, url });
    }
    this.save(id);
  }
}
