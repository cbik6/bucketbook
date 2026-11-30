import { sql } from "drizzle-orm";
import { type DocKind, spreadPayments } from "@/lib/documents";
import type { DbOrTx } from "../db/client";
import type { ClassScope } from "../ledger/queries";

/**
 * Cash basis, as adjustments to the ledger.
 *
 * Accrual reports read the ledger as posted. Cash reports read the same ledger
 * with three changes, all coming from invoices, bills and their payments:
 *
 *  1. Invoice and bill entries (and the reversals that void them) are left out.
 *  2. On payment entries (and their reversals), the Receivable and Payable
 *     lines are left out. The bank line stays: the money really moved.
 *  3. In their place, each payment is spread over the document's lines in
 *     proportion to their amounts, on the payment's date, to the lines'
 *     income or expense accounts. A voided payment takes its share back on
 *     the void date.
 *
 * So income shows when it is received, expenses when they are paid, and
 * Receivable and Payable hold nothing from documents. Every change is a
 * balanced pair (a payment's control lines are swapped for lines of the same
 * total), so the Balance Sheet still balances. A book with no invoices or
 * bills has no adjustments at all and reports the same either way.
 *
 * Inventory is the one exception, as in most cash-basis bookkeeping: stock you
 * buy stays an asset until it sells, whenever it's paid for. So a bill line
 * with an inventory item stays as posted (Dr the inventory account, Cr
 * Payable) on its date, and the payments spread to that line go to Payable
 * instead. Payable on cash basis is then what you still owe for stock. Cost of
 * goods sold and inventory adjustments (entries of kind `inventory`) aren't
 * invoices or bills, so they count on the day the stock moved, on both bases,
 * and the inventory accounts always equal the stock ledger.
 *
 * A payment's share of a line carries that line's class, so cash basis works
 * by class too. Returns net amounts (debit positive) per account (and month or
 * class, when split), to add to the ledger's.
 */
export async function cashAdjustments(
  db: DbOrTx,
  bookId: string,
  range: { from?: string; to?: string; classScope?: ClassScope },
  split: "month" | "class" | false = false,
): Promise<{ accountId: string; month: string; classId: string | null; net: number }[]> {
  const out = new Map<string, number>();
  const scope = range.classScope;
  const inScope = (classId: string | null) =>
    !scope || (scope === "none" ? classId === null : classId !== null && scope.includes(classId));
  const add = (accountId: string, date: string, classId: string | null, net: number) => {
    if (net === 0 || !inScope(classId)) return;
    if (range.from && date < range.from) return;
    if (range.to && date > range.to) return;
    const month = split === "month" ? date.slice(0, 7) : "";
    const cls = split === "class" ? (classId ?? "") : "";
    const key = `${accountId}|${month}|${cls}`;
    out.set(key, (out.get(key) ?? 0) + net);
  };

  // 1 and 2: the lines that come out.
  const filters = [sql`l.book_id = ${bookId}`];
  if (range.from) filters.push(sql`l.entry_date >= ${range.from}::date`);
  if (range.to) filters.push(sql`l.entry_date <= ${range.to}::date`);
  const removed = await db.execute<{
    account_id: string;
    entry_date: string;
    class_id: string | null;
    net: string;
  }>(sql`
    select l.account_id, l.entry_date::text as entry_date, l.class_id,
           sum(l.net_cents)::text as net
    from ledger_lines l
    join journal_entries e on e.id = l.entry_id
    left join journal_entries o on o.id = e.reverses_entry_id
    join accounts a on a.id = l.account_id
    where ${sql.join(filters, sql` and `)}
      and (
        coalesce(o.kind, e.kind) in ('invoice', 'bill')
        or (coalesce(o.kind, e.kind) = 'payment'
            and a.system_role in ('accounts_receivable', 'accounts_payable'))
      )
    group by 1, 2, 3
  `);
  for (const r of removed.rows) add(r.account_id, r.entry_date, r.class_id, -Number(r.net));

  // Inventory bought on bills stays as posted: put its lines back.
  const bought = await db.execute<{
    asset: string;
    payable: string;
    movement_date: string;
    class_id: string | null;
    cost: string;
  }>(sql`
    select m.asset_account_id as asset, ap.id as payable,
           m.movement_date::text as movement_date, m.class_id, m.cost_cents::text as cost
    from stock_movements m
    join accounts ap on ap.book_id = m.book_id and ap.system_role = 'accounts_payable'
    where m.book_id = ${bookId} and m.kind = 'purchase'
      ${range.from ? sql`and m.movement_date >= ${range.from}::date` : sql``}
      ${range.to ? sql`and m.movement_date <= ${range.to}::date` : sql``}
  `);
  for (const r of bought.rows) {
    add(r.asset, r.movement_date, r.class_id, Number(r.cost));
    add(r.payable, r.movement_date, null, -Number(r.cost));
  }

  // 3: payments spread over the lines they paid.
  const applied = await db.execute<{
    document_id: string;
    kind: DocKind;
    amount: string;
    paid_on: string;
    voided_on: string | null;
    created_at: string;
  }>(sql`
    select pa.document_id, d.kind, pa.amount_cents::text as amount,
           pe.entry_date::text as paid_on, r.entry_date::text as voided_on,
           p.created_at::text as created_at
    from payment_applications pa
    join documents d on d.id = pa.document_id
    join payments p on p.id = pa.payment_id
    join journal_entries pe on pe.id = p.entry_id
    left join journal_entries r on r.reverses_entry_id = p.entry_id
    where pa.book_id = ${bookId}
  `);
  if (applied.rows.length === 0) return collect(out);
  const docIds = [...new Set(applied.rows.map((r) => r.document_id))];
  const lines = await db.execute<{
    document_id: string;
    account_id: string;
    class_id: string | null;
    amount: string;
    payable: string | null;
  }>(sql`
    select dl.document_id, dl.account_id, dl.class_id, dl.amount_cents::text as amount,
           -- A bill's inventory line was kept as posted, so what pays it pays Payable.
           case when d.kind = 'bill' and i.type = 'inventory' then ap.id end as payable
    from document_lines dl
    join documents d on d.id = dl.document_id
    left join items i on i.id = dl.item_id
    left join accounts ap on ap.book_id = dl.book_id and ap.system_role = 'accounts_payable'
    where dl.book_id = ${bookId} and dl.document_id in (${sql.join(
      docIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    )})
    order by dl.document_id, dl.line_number
  `);
  const linesByDoc = new Map<
    string,
    { accountId: string; classId: string | null; amount: number; payable: string | null }[]
  >();
  for (const l of lines.rows) {
    const list = linesByDoc.get(l.document_id) ?? [];
    list.push({
      accountId: l.account_id,
      classId: l.class_id,
      amount: Number(l.amount),
      payable: l.payable,
    });
    linesByDoc.set(l.document_id, list);
  }
  for (const docId of docIds) {
    const docLines = linesByDoc.get(docId) ?? [];
    const rows = applied.rows.filter((r) => r.document_id === docId);
    const kind = rows[0]!.kind;
    type Ev = { date: string; amountCents: number; order: string; sign: number };
    const events: Ev[] = [];
    for (const r of rows) {
      events.push({ date: r.paid_on, amountCents: Number(r.amount), order: r.created_at, sign: 0 });
      if (r.voided_on) {
        events.push({
          date: r.voided_on,
          amountCents: -Number(r.amount),
          order: r.created_at,
          sign: 1,
        });
      }
    }
    events.sort(
      (a, b) => a.date.localeCompare(b.date) || a.sign - b.sign || a.order.localeCompare(b.order),
    );
    const weights = docLines.map((l) => l.amount);
    if (weights.reduce((n, w) => n + w, 0) <= 0) continue;
    const spread = spreadPayments(weights, events);
    spread.forEach((s) => {
      s.perLine.forEach((share, i) => {
        // Received money credits income; money paid out debits the expense.
        const line = docLines[i]!;
        if (line.payable) add(line.payable, s.date, null, share);
        else add(line.accountId, s.date, line.classId, kind === "invoice" ? -share : share);
      });
    });
  }
  return collect(out);
}

function collect(out: Map<string, number>) {
  return [...out.entries()]
    .filter(([, net]) => net !== 0)
    .map(([key, net]) => {
      const [accountId, month, cls] = key.split("|") as [string, string, string];
      return { accountId, month, classId: cls || null, net };
    });
}
