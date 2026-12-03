import { z } from 'zod';

/** New user-selected domains. Persisted ModeSchema remains four-valued for legacy replay. */
export const DomainModeSchema = z.enum(['coding', 'research', 'general']);
export type DomainMode = z.infer<typeof DomainModeSchema>;
