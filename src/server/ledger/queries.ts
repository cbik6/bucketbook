import { type SQL, sql } from "drizzle-orm";
import type { DbOrTx } from "../db/client";
import { uuidArray } from "../db/sql";

/**
 * Read-only ledger queries. They read the `ledger_lines` view (current lines
 * only, with each entry's current date), which is also handy for querying the
 * database by hand.
 */

type Totals = { debitCents: number; creditCents: number };

/**
 * Which lines a report counts by class: lines in any of these classes (a class
 * and its sub-classes), only lines without a class ("none"), or every line.
 */
export type ClassScope = string[] | "none" | undefined;

/** The SQL condition for a class scope on the ledger_lines view (alias optional). */
export function classCondition(scope: ClassScope, alias?: string): SQL | null {
  if (!scope) return null;
  const col = sql.raw(alias ? `${alias}.class_id` : "class_id");
  if (scope === "none") return sql`${col} is null`;
  if (scope.length === 0) return sql`false`;
  return sql`${col} = any(${uuidArray(scope)})`;
}

function toNumber(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v ?? 0);
  if (!Number.isSafeInteger(n)) throw new Error(`Ledger amount out of range: ${String(v)}`);
  return n;
}

/** Debit and credit totals per account, optionally up to and including a date. */
export async function accountTotals(
  db: DbOrTx,
  bookId: string,
  options: { asOf?: string; before?: string; classScope?: ClassScope } = {},
): Promise<Map<string, Totals>> {
  const filters = [sql`book_id = ${bookId}`];
  if (options.asOf) filters.push(sql`entry_date <= ${options.asOf}`);
  if (options.before) filters.push(sql`entry_date < ${options.before}`);
  const byClass = classCondition(options.classScope);
  if (byClass) filters.push(byClass);
  const result = await db.execute<{ account_id: string; debits: string; credits: string }>(sql`
    select account_id, sum(debit_cents)::text as debits, sum(credit_cents)::text as credits
    from ledger_lines
    where ${sql.join(filters, sql` and `)}
    group by account_id
  `);
  const map = new Map<string, Totals>();
  for (const r of result.rows) {
    map.set(r.account_id, { debitCents: toNumber(r.debits), creditCents: toNumber(r.credits) });
  }
  return map;
}

/** True if any journal line (current or replaced) uses the account. */
/**
 * The book's first day with anything in it, for reports' "All dates". Falls back
 * to `fallback` (today, say) for an empty book.
 */
export async function bookFirstDay(db: DbOrTx, bookId: string, fallback: string): Promise<string> {
  const result = await db.execute<{ first: string | null }>(
    sql`select min(entry_date)::text as first from journal_entries where book_id = ${bookId}`,
  );
  const first = result.rows[0]?.first;
  return first && first < fallback ? first : fallback;
}

export async function accountHasActivity(db: DbOrTx, accountId: string): Promise<boolean> {
  const result = await db.execute<{ used: boolean }>(
    sql`select exists (select 1 from journal_lines where account_id = ${accountId}) as used`,
  );
  return Boolean(result.rows[0]?.used);
}

/** Net (debits minus credits) of the account's current lines. */
export async function accountNetCents(db: DbOrTx, accountId: string): Promise<number> {
  const result = await db.execute<{ net: string | null }>(
    sql`select coalesce(sum(net_cents), 0)::text as net from ledger_lines where account_id = ${accountId}`,
  );
  return toNumber(result.rows[0]?.net ?? 0);
}

export type RegisterRow = {
  lineId: string;
  entryId: string;
  entryNumber: number;
  entryKind: string;
  entryDate: string;
  entryPayee: string | null;
  entryMemo: string | null;
  lineMemo: string | null;
  accountId: string;
  debitCents: number;
  creditCents: number;
  classId: string | null;
  /** Running net (debits minus credits) including the opening amount. */
  runningNetCents: number;
  /** Names of the other accounts in the same entry. */
  otherAccounts: string[];
};

/**
 * Lines for one or more accounts in date order with a running total. The
 * running total starts from everything before `from`, so it always matches the
 * true balance.
 */
export async function accountRegister(
  db: DbOrTx,
  bookId: string,
  accountIds: string[],
  range: { from?: string; to?: string; classScope?: ClassScope } = {},
): Promise<{ openingNetCents: number; rows: RegisterRow[] }> {
  if (accountIds.length === 0) return { openingNetCents: 0, rows: [] };
  const ids = sql`array[${sql.join(
    accountIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]`;

  const byClass = classCondition(range.classScope);
  let openingNetCents = 0;
  if (range.from) {
    const opening = await db.execute<{ net: string }>(sql`
      select coalesce(sum(net_cents), 0)::text as net from ledger_lines
      where book_id = ${bookId} and account_id = any(${ids}) and entry_date < ${range.from}
        ${byClass ? sql`and ${byClass}` : sql``}
    `);
    openingNetCents = toNumber(opening.rows[0]?.net ?? 0);
  }

  const filters = [sql`l.book_id = ${bookId}`, sql`l.account_id = any(${ids})`];
  if (range.from) filters.push(sql`l.entry_date >= ${range.from}`);
  if (range.to) filters.push(sql`l.entry_date <= ${range.to}`);
  const lineClass = classCondition(range.classScope, "l");
  if (lineClass) filters.push(lineClass);

  const result = await db.execute<{
    line_id: string;
    entry_id: string;
    entry_number: number;
    entry_kind: string;
    entry_date: string;
    entry_payee: string | null;
    entry_memo: string | null;
    line_memo: string | null;
    account_id: string;
    debit_cents: string;
    credit_cents: string;
    class_id: string | null;
    running: string;
    others: string[] | null;
  }>(sql`
    select l.line_id, l.entry_id, l.entry_number, l.entry_kind, l.entry_date::text as entry_date,
           l.entry_payee, l.entry_memo, l.line_memo, l.account_id,
           l.debit_cents::text as debit_cents, l.credit_cents::text as credit_cents, l.class_id,
           sum(l.net_cents) over (
             order by l.entry_date, l.entry_number, l.line_number
             rows between unbounded preceding and current row
           )::text as running,
           (
             select array_agg(distinct a.name order by a.name)
             from ledger_lines o join accounts a on a.id = o.account_id
             where o.entry_id = l.entry_id and not (o.account_id = any(${ids}))
           ) as others
    from ledger_lines l
    where ${sql.join(filters, sql` and `)}
    order by l.entry_date, l.entry_number, l.line_number
  `);

  return {
    openingNetCents,
    rows: result.rows.map((r) => ({
      lineId: r.line_id,
      entryId: r.entry_id,
      entryNumber: Number(r.entry_number),
      entryKind: r.entry_kind,
      entryDate: r.entry_date,
      entryPayee: r.entry_payee,
      entryMemo: r.entry_memo,
      lineMemo: r.line_memo,
      accountId: r.account_id,
      debitCents: toNumber(r.debit_cents),
      creditCents: toNumber(r.credit_cents),
      classId: r.class_id,
      runningNetCents: openingNetCents + toNumber(r.running),
      otherAccounts: r.others ?? [],
    })),
  };
}

/** Every current line in a date range, for the general ledger. */
export async function linesInRange(
  db: DbOrTx,
  bookId: string,
  range: { from?: string; to?: string; classScope?: ClassScope },
): Promise<Omit<RegisterRow, "runningNetCents" | "otherAccounts">[]> {
  const filters = [sql`book_id = ${bookId}`];
  if (range.from) filters.push(sql`entry_date >= ${range.from}`);
  if (range.to) filters.push(sql`entry_date <= ${range.to}`);
  const byClass = classCondition(range.classScope);
  if (byClass) filters.push(byClass);
  const result = await db.execute<{
    line_id: string;
    entry_id: string;
    entry_number: number;
    entry_kind: string;
    entry_date: string;
    entry_payee: string | null;
    entry_memo: string | null;
    line_memo: string | null;
    account_id: string;
    debit_cents: string;
    credit_cents: string;
    class_id: string | null;
  }>(sql`
    select line_id, entry_id, entry_number, entry_kind, entry_date::text as entry_date,
           entry_payee, entry_memo, line_memo, account_id,
           debit_cents::text as debit_cents, credit_cents::text as credit_cents, class_id
    from ledger_lines
    where ${sql.join(filters, sql` and `)}
    order by entry_date, entry_number, line_number
  `);
  return result.rows.map((r) => ({
    lineId: r.line_id,
    entryId: r.entry_id,
    entryNumber: Number(r.entry_number),
    entryKind: r.entry_kind,
    entryDate: r.entry_date,
    entryPayee: r.entry_payee,
    entryMemo: r.entry_memo,
    lineMemo: r.line_memo,
    accountId: r.account_id,
    debitCents: toNumber(r.debit_cents),
    creditCents: toNumber(r.credit_cents),
    classId: r.class_id,
  }));
}
