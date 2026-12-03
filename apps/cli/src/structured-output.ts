import { open } from 'node:fs/promises';
import ajv7 from 'ajv';
import ajv2020 from 'ajv/dist/2020.js';
import type { AnySchema, ValidateFunction } from 'ajv';
import { HoraeError } from '../../../packages/contracts/src/index.js';

const maxSchemaBytes = 64 * 1024;

async function readSchemaFile(path: string): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.allocUnsafe(maxSchemaBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const result = await handle.read(bytes, size, bytes.length - size);
      if (result.bytesRead === 0) break;
      size += result.bytesRead;
    }
    if (size > maxSchemaBytes)
      throw new HoraeError('OUTPUT_SCHEMA_TOO_LARGE', 'The schema exceeds 64 KiB.');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    await handle.close();
  }
}

export async function structuredOutput(
  input: string,
  mode: 'file' | 'inline' = 'file',
): Promise<{
  instruction: string;
  validate: (text: string) => Promise<unknown>;
}> {
  const source = mode === 'file' ? await readSchemaFile(input) : input;
  if (Buffer.byteLength(source) > maxSchemaBytes)
    throw new HoraeError('OUTPUT_SCHEMA_TOO_LARGE', 'The schema exceeds 64 KiB.');
  let schema: AnySchema;
  let validate: ValidateFunction;
  try {
    schema = JSON.parse(source) as AnySchema;
    const dialect = typeof schema === 'object' && schema !== null ? schema.$schema : undefined;
    const options = { strict: false, logger: false as const, ownProperties: true };
    const compiler =
      typeof dialect === 'string' && dialect.includes('2020-12')
        ? new ajv2020.default(options)
        : new ajv7.default(options);
    validate = compiler.compile(schema);
  } catch {
    throw new HoraeError(
      'OUTPUT_SCHEMA_INVALID',
      'Provide a valid draft-07 or 2020-12 JSON Schema with local references.',
    );
  }
  const instruction =
    'Deliver exactly one JSON value in the final user-facing answer. Use this schema and omit Markdown fences and commentary: ' +
    JSON.stringify(schema);
  if (Buffer.byteLength(instruction) > 8192)
    throw new HoraeError(
      'OUTPUT_SCHEMA_TOO_LARGE',
      'The compact schema and instruction exceed 8 KiB.',
    );
  return {
    instruction,
    async validate(text) {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new HoraeError('OUTPUT_SCHEMA_MISMATCH', 'The delivered answer is not JSON.');
      }
      let mismatch: string | undefined;
      try {
        // AJV's synchronous validators return a boolean; asynchronous validators resolve to the input itself.
        const checked: unknown = validate(value);
        if (checked === false) mismatch = validate.errors?.[0]?.instancePath || '/';
        else await checked;
      } catch (error) {
        if (!(error instanceof ajv7.ValidationError)) throw error;
        mismatch = error.errors[0]?.instancePath || '/';
      }
      if (mismatch !== undefined)
        throw new HoraeError(
          'OUTPUT_SCHEMA_MISMATCH',
          `The delivered answer violates the output schema at ${mismatch}.`,
        );
      return value;
    },
  };
}
