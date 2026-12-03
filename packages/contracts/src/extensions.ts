import { z } from 'zod';
import { ProjectPathSchema } from './project.js';
import { Hash, Id, Revision } from './user-task-shared.js';

export const PLUGIN_PACKAGE_BYTES = 384 * 1024;
export const PluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
const Version = z
  .string()
  .max(96)
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u,
  );
const Name = z.string().trim().min(1).max(160);
const Description = z.string().trim().min(1).max(512);
const Path = ProjectPathSchema.refine((value) => value !== '.');
const Module = Path.refine((value) => value.endsWith('.mjs'));
const Permission = z.enum(['skills', 'hooks', 'tools', 'providers']);
const Permissions = z
  .array(Permission)
  .max(4)
  .refine((items) => new Set(items).size === items.length);
export type PluginPermission = z.infer<typeof Permission>;
export const LifecycleStageSchema = z.enum([
  'session-start',
  'prompt',
  'before-tool',
  'after-tool',
  'stop',
]);
export type LifecycleStage = z.infer<typeof LifecycleStageSchema>;

const Tool = z.strictObject({
  name: PluginIdSchema,
  description: Description,
  module: Module,
  inputSchema: z.record(z.string(), z.unknown()),
});
const Provider = z.strictObject({
  name: PluginIdSchema,
  module: Module,
  protocol: z.enum(['openai', 'anthropic', 'google']),
  models: z.array(z.string().trim().min(1).max(256)).min(1).max(32),
});

export const PluginPackageSchema = z
  .strictObject({
    format: z.literal(1),
    id: PluginIdSchema,
    version: Version,
    name: Name,
    description: Description,
    permissions: Permissions,
    skills: z
      .array(Path.refine((path) => path.endsWith('/SKILL.md') || path === 'SKILL.md'))
      .max(32)
      .default([]),
    hooks: z
      .array(z.strictObject({ name: PluginIdSchema, stage: LifecycleStageSchema, module: Module }))
      .max(32)
      .default([]),
    tools: z.array(Tool).max(32).default([]),
    providers: z.array(Provider).max(16).default([]),
    files: z.record(Path, z.string().max(131_072)),
  })
  .superRefine((value, ctx) => {
    const paths = Object.keys(value.files);
    if (
      paths.length > 128 ||
      new Set(paths.map((path) => path.toLowerCase())).size !== paths.length
    )
      ctx.addIssue({
        code: 'custom',
        path: ['files'],
        message: 'Package file paths must be unique and bounded',
      });
    const parts = {
      skills: value.skills,
      hooks: value.hooks.map(({ module }) => module),
      tools: value.tools.map(({ module }) => module),
      providers: value.providers.map(({ module }) => module),
    };
    for (const key of ['skills', 'hooks', 'tools', 'providers'] as const) {
      if (parts[key].length && !value.permissions.includes(key))
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'The contribution needs a declared permission',
        });
      if (parts[key].some((path) => !Object.hasOwn(value.files, path)))
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'A contribution refers to a missing package file',
        });
    }
    for (const key of ['hooks', 'tools', 'providers'] as const) {
      if (new Set(value[key].map(({ name }) => name)).size !== value[key].length)
        ctx.addIssue({ code: 'custom', path: [key], message: 'Contribution names must be unique' });
    }
  });
export type PluginPackage = z.infer<typeof PluginPackageSchema>;

const Https = z
  .string()
  .max(2048)
  .refine((value) => {
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password && !url.hash;
  });
export const PluginCatalogEntrySchema = z.strictObject({
  id: PluginIdSchema,
  version: Version,
  name: Name,
  description: Description,
  packageUrl: Https,
  packageHash: Hash,
});
export const PluginCatalogSchema = z.strictObject({
  format: z.literal(1),
  id: PluginIdSchema,
  name: Name,
  entries: z
    .array(PluginCatalogEntrySchema)
    .max(256)
    .refine(
      (items) =>
        new Set(items.map((entry) => entry.id + '@' + entry.version)).size === items.length,
    ),
});
export const PluginCatalogRecordSchema = z.strictObject({
  catalog: PluginCatalogSchema,
  revision: Revision,
  catalogHash: Hash,
  source: Https.nullable(),
});
export type PluginCatalogRecord = z.infer<typeof PluginCatalogRecordSchema>;

export const PluginScopeSchema = z.strictObject({
  pluginId: PluginIdSchema,
  projectId: Id.nullable(),
});
export const PluginLockSchema = z.strictObject({
  packageHash: Hash,
  version: Version,
  permissions: Permissions,
});
export const PluginInstallRecordSchema = PluginScopeSchema.extend({
  revision: Revision,
  enabled: z.boolean(),
  active: PluginLockSchema.nullable(),
  history: z.array(PluginLockSchema).max(24),
});
export type PluginInstallRecord = z.infer<typeof PluginInstallRecordSchema>;
export const PluginVersionRecordSchema = z.strictObject({
  pluginId: PluginIdSchema,
  version: Version,
  packageHash: Hash,
  name: Name,
  description: Description,
  permissions: Permissions,
  installedAt: z.iso.datetime(),
  catalog: z
    .strictObject({ id: PluginIdSchema, revision: Revision, entry: PluginCatalogEntrySchema })
    .nullable(),
});
export type PluginVersionRecord = z.infer<typeof PluginVersionRecordSchema>;

const Install = PluginScopeSchema.extend({
  expectedRevision: Revision.nullable(),
  permissions: Permissions,
});
export const PluginCatalogTargetSchema = z.strictObject({
  catalogId: PluginIdSchema,
  catalogRevision: Revision,
  pluginId: PluginIdSchema,
  version: Version,
});
export const ExtensionCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  PluginScopeSchema.extend({ action: z.literal('inspect') }),
  z.strictObject({ action: z.literal('catalogs') }),
  z.strictObject({
    action: z.literal('save-catalog'),
    catalog: PluginCatalogSchema,
    expectedRevision: Revision.nullable(),
    source: Https.nullable().default(null),
  }),
  z.strictObject({
    action: z.literal('import-catalog'),
    url: Https,
    catalogHash: Hash,
    expectedRevision: Revision.nullable(),
  }),
  Install.extend({
    action: z.literal('install'),
    package: PluginPackageSchema,
    packageHash: Hash,
    from: PluginCatalogTargetSchema.optional(),
  }),
  Install.extend({ action: z.literal('install-from-catalog'), from: PluginCatalogTargetSchema }),
  PluginScopeSchema.extend({
    action: z.enum(['enable', 'disable', 'rollback', 'remove']),
    expectedRevision: Revision,
  }),
]);
export type ExtensionCommand = z.input<typeof ExtensionCommandSchema>;
export type ExtensionReply =
  | PluginCatalogRecord
  | PluginCatalogRecord[]
  | PluginInstallRecord
  | PluginInstallRecord[]
  | {
      lock: PluginInstallRecord | null;
      versions: PluginVersionRecord[];
    };
