import { z } from 'zod';

const stableId = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;
const boundedId = z.string().min(1).max(128);

/** Keep the established public error message as well as the wire contracts' default Zod diagnostic. */
export const IdentifierSchema = boundedId.regex(stableId, 'Expected a stable identifier');
export const WireIdentifierSchema = boundedId.regex(stableId);
export const Sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const SESSION_TITLE_LIMIT = 512;
export const SessionTitleSchema = z.string().trim().min(1).max(SESSION_TITLE_LIMIT);
export const RevisionSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
