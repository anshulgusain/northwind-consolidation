import { describe, it, expect } from 'vitest';
import { Decimal } from 'decimal.js';
import { LineSchema, JournalSchema } from '../src/types.js';

const line = { entity: 'UK', code: '0030', currency: 'GBP', amount: new Decimal('100.00'), sources: ['tb_uk.csv:2'] };

describe('LineSchema', () => {
  it('accepts a valid line and keeps the code a string', () => {
    const parsed = LineSchema.parse(line);
    expect(parsed.code).toBe('0030');
    expect(parsed.amount).toBeInstanceOf(Decimal);
  });

  it('accepts null amount with a reason', () => {
    expect(() => LineSchema.parse({ ...line, amount: null, nullReason: 'rate missing' })).not.toThrow();
  });

  it('rejects null amount without a reason', () => {
    expect(() => LineSchema.parse({ ...line, amount: null })).toThrow();
  });

  it('rejects a JS number amount', () => {
    expect(() => LineSchema.parse({ ...line, amount: 100 })).toThrow();
  });

  it('rejects a numeric code', () => {
    expect(() => LineSchema.parse({ ...line, code: 30 })).toThrow();
  });

  it('rejects empty sources', () => {
    expect(() => LineSchema.parse({ ...line, sources: [] })).toThrow();
  });
});

describe('JournalSchema', () => {
  it('accepts a journal with Decimal lines', () => {
    const j = {
      id: 'JE-001', entity: 'US', date: '2024-12-31', description: 'Accrue bonus',
      sources: ['adjustments.json:JE-001'],
      lines: [
        { account: '6100', debit: new Decimal('85000.00'), credit: new Decimal(0), sources: ['adjustments.json:JE-001'] },
        { account: '2200', debit: new Decimal(0), credit: new Decimal('85000.00'), sources: ['adjustments.json:JE-001'] },
      ],
    };
    expect(() => JournalSchema.parse(j)).not.toThrow();
  });
});
