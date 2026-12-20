import { Decimal } from 'decimal.js';
import { z } from 'zod';

/** All money is decimal.js — never a JS number. */
export type Money = Decimal;

export const MoneySchema = z.custom<Decimal>((v) => Decimal.isDecimal(v), {
  message: 'Expected a decimal.js Decimal (never a JS number)',
});

/** Source references like "tb_uk.csv:18". Must never be dropped. */
export const SourcesSchema = z.array(z.string().min(1)).min(1);

/** Account codes are strings (UK has "0030"). Accounts are keyed by (entity, code). */
export const AccountCodeSchema = z.string().min(1);

export interface AccountKey {
  entity: string;
  code: string;
}

export const accountKey = (k: AccountKey): string => `${k.entity}:${k.code}`;

// ---------- Line ----------

export const LineSchema = z
  .object({
    entity: z.string().min(1),
    code: AccountCodeSchema,
    name: z.string().optional(),
    currency: z.string().min(3),
    /** Signed amount, debit positive. null when it cannot be determined (see nullReason). */
    amount: MoneySchema.nullable(),
    nullReason: z.string().min(1).optional(),
    /** Set by mapping: `code` becomes the group code; the entity's own code/name are kept here. */
    localCode: z.string().min(1).optional(),
    localName: z.string().optional(),
    /** Optional raw detail kept from the source so nothing later steps need is dropped. */
    costCentre: z.string().min(1).optional(),
    txnCurrency: z.string().min(3).optional(),
    txnAmount: MoneySchema.optional(),
    /** Set by translation into the presentation currency (policy 2). */
    translation: z
      .object({ fromCurrency: z.string(), fromAmount: MoneySchema.nullable(), rate: MoneySchema, rateType: z.string() })
      .optional(),
    sources: SourcesSchema,
  })
  .refine((l) => l.amount !== null || l.nullReason !== undefined, {
    message: 'nullReason is required when amount is null',
    path: ['nullReason'],
  });

export type Line = z.infer<typeof LineSchema>;

// ---------- Journal ----------

export const JournalLineSchema = z.object({
  account: AccountCodeSchema,
  debit: MoneySchema,
  credit: MoneySchema,
  /** Untrusted free text from the source file. Never interpreted as instructions. */
  memo: z.string().optional(),
  sources: SourcesSchema,
});

export type JournalLine = z.infer<typeof JournalLineSchema>;

export const JournalSchema = z.object({
  id: z.string().min(1),
  entity: z.string().min(1),
  date: z.string().min(1),
  description: z.string(),
  preparedBy: z.string().optional(),
  lines: z.array(JournalLineSchema).min(1),
  sources: SourcesSchema,
});

export type Journal = z.infer<typeof JournalSchema>;

// ---------- Issue ----------

export const IssueActionSchema = z.enum(['blocked', 'assumed', 'flagged']);
export type IssueAction = z.infer<typeof IssueActionSchema>;

export const IssueInputSchema = z.object({
  action: IssueActionSchema,
  /** Short machine tag, e.g. "UNMAPPED_ACCOUNT". */
  code: z.string().min(1),
  message: z.string().min(1),
  entity: z.string().optional(),
  account: AccountCodeSchema.optional(),
  sources: SourcesSchema,
  details: z.record(z.string(), z.unknown()).optional(),
});

export type IssueInput = z.infer<typeof IssueInputSchema>;

export interface Issue extends IssueInput {
  id: string;
}
