import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, isAbsolute } from 'node:path';
import { Decimal } from 'decimal.js';
import { IssueInputSchema, type Issue, type IssueAction, type IssueInput } from './types.js';

export const DEFAULT_ISSUES_PATH = 'output/issues.json';

const DATA_DIR = resolve(process.cwd(), 'data');

type Counts = Record<IssueAction, number>;

/** Recursively converts Decimals to strings so money never becomes a JS number in JSON. */
function serialise(value: unknown): unknown {
  if (Decimal.isDecimal(value)) return (value as Decimal).toString();
  if (Array.isArray(value)) return value.map(serialise);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialise(v)]));
  }
  return value;
}

/** Collects every problem found during consolidation and writes issues.json. */
export class IssuesLog {
  private issues: Issue[] = [];

  add(input: IssueInput): Issue {
    const parsed = IssueInputSchema.parse(input);
    const issue: Issue = { id: `ISS-${String(this.issues.length + 1).padStart(4, '0')}`, ...parsed };
    this.issues.push(issue);
    return issue;
  }

  blocked(input: Omit<IssueInput, 'action'>): Issue {
    return this.add({ ...input, action: 'blocked' });
  }

  assumed(input: Omit<IssueInput, 'action'>): Issue {
    return this.add({ ...input, action: 'assumed' });
  }

  flagged(input: Omit<IssueInput, 'action'>): Issue {
    return this.add({ ...input, action: 'flagged' });
  }

  all(): readonly Issue[] {
    return this.issues;
  }

  byAction(action: IssueAction): Issue[] {
    return this.issues.filter((i) => i.action === action);
  }

  hasBlocked(): boolean {
    return this.issues.some((i) => i.action === 'blocked');
  }

  counts(): Counts {
    const c: Counts = { blocked: 0, assumed: 0, flagged: 0 };
    for (const i of this.issues) c[i.action]++;
    return c;
  }

  toJSON(): { counts: Counts; issues: unknown[] } {
    return { counts: this.counts(), issues: this.issues.map(serialise) as unknown[] };
  }

  write(path: string = DEFAULT_ISSUES_PATH): string {
    const target = resolve(path);
    const rel = relative(DATA_DIR, target);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new Error(`Refusing to write into data/: ${target}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(this.toJSON(), null, 2) + '\n', 'utf8');
    return target;
  }
}
