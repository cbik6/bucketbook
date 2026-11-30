import { sql } from "drizzle-orm";
import {
  AGING_BUCKETS,
  type AgingBucket,
  type DocKind,
  agingBucket,
  daysBetween,
} from "@/lib/documents";
import type { DbOrTx } from "../db/client";

/**
 * Open invoices and unpaid bills as of a date, and their aging. A document
 * counts when it was posted by then and not voided by then; what is open is its
 * total less the payments dated by then (a payment voided later still counts
 * on dates before its void). So the totals match Accounts Receivable and
 * Payable on the Balance Sheet for the same date.
 */

export type OpenItem = {
  id: string;
  number: string;
  payeeId: string;
  payeeName: string;
  issueDate: string;
  dueDate: string;
  totalCents: number;
  openCents: number;
  /** Days past due as of the date; zero or less is not yet due. */
  daysLate: number;
  bucket: AgingBucket;
};

export async function openItemsAsOf(
  db: DbOrTx,
  bookId: string,
  kind: DocKind,
  asOf: string,
): Promise<OpenItem[]> {
  const result = await db.execute<{
    id: string;
    number: string;
    payee_id: string;
    payee_name: string;
    issue_date: string;
    due_date: string;
    total: string;
    paid: string;
  }>(sql`
    select d.id, d.number, d.payee_id, p.name as payee_name,
           d.issue_date::text as issue_date, d.due_date::text as due_date,
           d.total_cents::text as total,
           coalesce((
             select sum(pa.amount_cents)
             from payment_applications pa
             join payments pay on pay.id = pa.payment_id
             join journal_entries pe on pe.id = pay.entry_id
             left join journal_entries pr on pr.reverses_entry_id = pay.entry_id
             where pa.document_id = d.id
               and pe.entry_date <= ${asOf}::date
               and (pr.id is null or pr.entry_date > ${asOf}::date)
           ), 0)::text as paid
    from documents d
    join payees p on p.id = d.payee_id
    join journal_entries e on e.id = d.entry_id
    left join journal_entries v on v.reverses_entry_id = d.entry_id
    where d.book_id = ${bookId} and d.kind = ${kind} and d.status <> 'draft'
      and e.entry_date <= ${asOf}::date
      and (v.id is null or v.entry_date > ${asOf}::date)
    order by d.due_date, d.number
  `);
  return result.rows
    .map((r) => {
      const total = Number(r.total);
      const open = total - Number(r.paid);
      return {
        id: r.id,
        number: r.number,
        payeeId: r.payee_id,
        payeeName: r.payee_name,
        issueDate: r.issue_date,
        dueDate: r.due_date,
        totalCents: total,
        openCents: open,
        daysLate: daysBetween(r.due_date, asOf),
        bucket: agingBucket(r.due_date, asOf),
      };
    })
    .filter((r) => r.openCents !== 0);
}

export type AgingRow = {
  payeeId: string;
  payeeName: string;
  buckets: Record<AgingBucket, number>;
  totalCents: number;
};

const emptyBuckets = (): Record<AgingBucket, number> =>
  Object.fromEntries(AGING_BUCKETS.map((b) => [b.id, 0])) as Record<AgingBucket, number>;

/** Aging by customer (or vendor): current, 1 to 30, 31 to 60, 61 to 90 and over 90 days late. */
export async function agingReport(db: DbOrTx, bookId: string, kind: DocKind, asOf: string) {
  const items = await openItemsAsOf(db, bookId, kind, asOf);
  const byPayee = new Map<string, AgingRow>();
  const totals = emptyBuckets();
  for (const i of items) {
    const row = byPayee.get(i.payeeId) ?? {
      payeeId: i.payeeId,
      payeeName: i.payeeName,
      buckets: emptyBuckets(),
      totalCents: 0,
    };
    row.buckets[i.bucket] += i.openCents;
    row.totalCents += i.openCents;
    totals[i.bucket] += i.openCents;
    byPayee.set(i.payeeId, row);
  }
  const rows = [...byPayee.values()].sort((a, b) => a.payeeName.localeCompare(b.payeeName));
  return {
    rows,
    items,
    totals,
    totalCents: rows.reduce((n, r) => n + r.totalCents, 0),
  };
}
