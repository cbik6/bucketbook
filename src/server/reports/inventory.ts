import { sql } from "drizzle-orm";
import { unitCostCents } from "@/lib/inventory";
import type { DbOrTx } from "../db/client";

/**
 * Inventory reports, read from the stock ledger (stock_movements). Each
 * movement stores the running quantity and value after it, in replay order,
 * so an item's stock on any date is its last movement on or before that day.
 */

export type ValuationRow = {
  itemId: string;
  name: string;
  sku: string | null;
  unit: string | null;
  archived: boolean;
  assetAccountId: string;
  quantityMilli: number;
  valueCents: number;
  /** Value divided by quantity, rounded to the cent; null with nothing on hand. */
  unitCostCents: number | null;
};

/**
 * Inventory valuation as of a date: quantity, unit cost and value per item.
 * The total equals the inventory accounts' balance on the Balance Sheet for
 * the same date, on either basis (`ledgerCents`, shown alongside), because
 * only the stock ledger posts to those accounts.
 */
export async function inventoryValuation(db: DbOrTx, bookId: string, asOf: string) {
  const result = await db.execute<{
    item_id: string;
    name: string;
    sku: string | null;
    unit: string | null;
    archived: boolean;
    asset: string;
    qty: string | null;
    value: string | null;
  }>(sql`
    select i.id as item_id, i.name, i.sku, i.unit, i.archived_at is not null as archived,
           i.inventory_account_id as asset, last.qty, last.value
    from items i
    left join lateral (
      select m.quantity_after_milli::text as qty, m.value_after_cents::text as value
      from stock_movements m
      where m.item_id = i.id and m.movement_date <= ${asOf}::date
      order by m.position desc limit 1
    ) last on true
    where i.book_id = ${bookId} and i.type = 'inventory'
    order by lower(i.name)
  `);
  const rows: ValuationRow[] = result.rows
    .map((r) => {
      const quantityMilli = Number(r.qty ?? 0);
      const valueCents = Number(r.value ?? 0);
      return {
        itemId: r.item_id,
        name: r.name,
        sku: r.sku,
        unit: r.unit,
        archived: Boolean(r.archived),
        assetAccountId: r.asset,
        quantityMilli,
        valueCents,
        unitCostCents: unitCostCents(valueCents, quantityMilli),
      };
    })
    // Archived items with nothing on hand have nothing to report.
    .filter((r) => !r.archived || r.quantityMilli !== 0);
  const accountIds = [...new Set(result.rows.map((r) => r.asset))];
  const ledger = accountIds.length
    ? await db.execute<{ account_id: string; name: string; net: string }>(sql`
        select a.id as account_id, a.name, coalesce(sum(l.net_cents), 0)::text as net
        from accounts a
        left join ledger_lines l on l.account_id = a.id and l.entry_date <= ${asOf}::date
        where a.id in (${sql.join(
          accountIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})
        group by a.id, a.name
        order by a.name
      `)
    : { rows: [] };
  const accounts = ledger.rows.map((r) => ({
    id: r.account_id,
    name: r.name,
    ledgerCents: Number(r.net),
    stockCents: rows
      .filter((x) => x.assetAccountId === r.account_id)
      .reduce((n, x) => n + x.valueCents, 0),
  }));
  return {
    rows,
    totalCents: rows.reduce((n, r) => n + r.valueCents, 0),
    /** The inventory accounts' balances on the date, to show the tie-out. */
    accounts,
    ledgerCents: accounts.reduce((n, a) => n + a.ledgerCents, 0),
  };
}

export type SalesByItemRow = {
  itemId: string;
  name: string;
  type: string;
  unit: string | null;
  quantityMilli: number;
  revenueCents: number;
  /** Cost of goods sold, for inventory items. */
  cogsCents: number;
  grossMarginCents: number;
};

/**
 * Sales by item for a period: quantity sold, revenue and, for inventory
 * items, what it cost and the gross margin. Counts invoices dated in the
 * period that aren't drafts or void (accrual, like the cost of goods sold
 * itself). Lines without an item aren't included.
 */
export async function salesByItem(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
): Promise<SalesByItemRow[]> {
  const result = await db.execute<{
    item_id: string;
    name: string;
    type: string;
    unit: string | null;
    qty: string;
    revenue: string;
    cogs: string;
  }>(sql`
    select i.id as item_id, i.name, i.type, i.unit,
           coalesce(sum(dl.quantity_milli), 0)::text as qty,
           coalesce(sum(dl.amount_cents), 0)::text as revenue,
           coalesce(-sum(m.cost_cents), 0)::text as cogs
    from document_lines dl
    join documents d on d.id = dl.document_id
    join items i on i.id = dl.item_id
    left join stock_movements m on m.document_line_id = dl.id
    where dl.book_id = ${bookId} and d.kind = 'invoice'
      and d.status not in ('draft', 'void')
      and d.issue_date between ${range.from}::date and ${range.to}::date
    group by i.id, i.name, i.type, i.unit
    order by lower(i.name)
  `);
  return result.rows.map((r) => {
    const revenueCents = Number(r.revenue);
    const cogsCents = Number(r.cogs);
    return {
      itemId: r.item_id,
      name: r.name,
      type: r.type,
      unit: r.unit,
      quantityMilli: Number(r.qty),
      revenueCents,
      cogsCents,
      grossMarginCents: revenueCents - cogsCents,
    };
  });
}
