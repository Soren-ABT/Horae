import { z } from 'zod';

const decimal = '[+-]?(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)(?:[eE][+-]?[0-9]{1,2})?';
export const DialogueNumberSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(new RegExp('^' + decimal + '(?:/' + decimal + ')?$'));
const Calculation = z
  .strictObject({
    kind: z.literal('CALCULATION'),
    operation: z.enum(['SUM', 'MEAN', 'PRODUCT', 'DIFFERENCE', 'QUOTIENT']),
    operands: z.array(DialogueNumberSchema).min(1).max(16),
    result: DialogueNumberSchema,
  })
  .refine((c) => !['DIFFERENCE', 'QUOTIENT'].includes(c.operation) || c.operands.length === 2);
export const DialogueCheckWitnessSchema = z.discriminatedUnion('kind', [
  Calculation,
  z.strictObject({
    kind: z.literal('QUOTE'),
    sourceId: z.string().trim().min(1).max(512),
    text: z
      .string()
      .min(1)
      .max(1024)
      .refine((s) => !!s.trim()),
  }),
]);
export type DialogueCalculation = z.infer<typeof Calculation>;
