import { z } from 'zod';

export const StorageUsageSchema = z.strictObject({
  totalBytes: z.number().int().nonnegative(),
  items: z.array(
    z.strictObject({
      key: z.string().min(1).max(32),
      label: z.string().min(1).max(64),
      bytes: z.number().int().nonnegative(),
    }),
  ),
  paths: z.strictObject({ userData: z.string().min(1), dataDir: z.string().min(1) }),
});

export type StorageUsage = z.infer<typeof StorageUsageSchema>;
