import { and, asc, eq, gte, lte } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { type AccountType, NORMAL_BALANCE, type ReportBasis } from "@/lib/account-types";
import { goalProgress } from "@/lib/buckets";
import { type ClassColumn, type ClassLike, classColumns } from "@/lib/classes";
import type { DbOrTx } from "../db/client";
import { accounts, budgets, classes } from "../db/schema";
import { type ClassScope, classCondition } from "../ledger/queries";
import { cashAdjustments } from "./cash-basis";

/**
 * Reports read the `ledger_lines` view (current lines only). Amounts are
 * returned in each account's natural direction: income and liabilities grow
 * with credits, assets and expenses with debits. On cash basis, invoices and
 * bills count only as they are paid (see cash-basis.ts).
 */

type AccountRow = typeof accounts.$inferSelect;

const natural = (type: string, net: number) =>
  NORMAL_BALANCE[type as AccountType] === "debit" ? net : -net;

export type ReportLine = {
  id: string;
  name: string;
  code: string | null;
  type: AccountType;
  depth: number;
  parentId: string | null;
  /** This account's own amount (not its children). */
  ownCents: number;
  /** Own plus all descendants. */
  totalCents: number;
  /** Own plus descendants per column key, when columns are requested. */
  columns?: Record<string, number>;
  hasChildren: boolean;
  /**
   * Under a top-level Cost of Goods Sold account (subtype cost_of_goods_sold):
   * the Profit and Loss shows these in their own group, above Gross profit.
   */
  cogs?: boolean;
};

/**
 * Net (debits minus credits) per account, optionally within dates and a class
 * scope, and split by month or by class.
 */
async function netByAccount(
  db: DbOrTx,
  bookId: string,
  range: { from?: string; to?: string; classScope?: ClassScope },
  split: "month" | "class" | false = false,
  basis: ReportBasis = "accrual",
) {
  const filters = [sql`book_id = ${bookId}`];
  if (range.from) filters.push(sql`entry_date >= ${range.from}`);
  if (range.to) filters.push(sql`entry_date <= ${range.to}`);
  const byClass = classCondition(range.classScope);
  if (byClass) filters.push(byClass);
  const month = split === "month" ? sql`to_char(entry_date, 'YYYY-MM')` : sql`''`;
  const classId = split === "class" ? sql`class_id` : sql`null::uuid`;
  const result = await db.execute<{
    account_id: string;
    month: string;
    class_id: string | null;
    net: string;
  }>(sql`
    select account_id, ${month} as month, ${classId} as class_id, sum(net_cents)::text as net
    from ledger_lines where ${sql.join(filters, sql` and `)}
    group by 1, 2, 3
  `);
  const rows = result.rows.map((r) => ({
    accountId: r.account_id,
    month: r.month,
    classId: r.class_id,
    net: Number(r.net),
  }));
  if (basis === "accrual") return rows;
  return [...rows, ...(await cashAdjustments(db, bookId, range, split))];
}

/** Builds report lines for the given account types in chart order with rollups. */
function buildLines(
  all: AccountRow[],
  types: AccountType[],
  amounts: Map<string, number>,
  columns?: Map<string, Map<string, number>>,
): ReportLine[] {
  const relevant = all.filter((a) => types.includes(a.type as AccountType));
  const children = new Map<string | null, AccountRow[]>();
  for (const a of relevant) {
    const key = relevant.some((p) => p.id === a.parentAccountId) ? a.parentAccountId : null;
    const list = children.get(key) ?? [];
    list.push(a);
    children.set(key, list);
  }
  for (const list of children.values()) {
    list.sort((x, y) => x.sortOrder - y.sortOrder || x.name.localeCompare(y.name));
  }
  const out: ReportLine[] = [];
  const visit = (a: AccountRow, depth: number): { total: number; cols: Map<string, number> } => {
    const own = amounts.get(a.id) ?? 0;
    const line: ReportLine = {
      id: a.id,
      name: a.name,
      code: a.code,
      type: a.type as AccountType,
      depth,
      parentId: a.parentAccountId,
      ownCents: own,
      totalCents: own,
      hasChildren: (children.get(a.id) ?? []).length > 0,
    };
    const cols = new Map(columns?.get(a.id) ?? []);
    out.push(line);
    for (const c of children.get(a.id) ?? []) {
      const sub = visit(c, depth + 1);
      line.totalCents += sub.total;
      for (const [k, v] of sub.cols) cols.set(k, (cols.get(k) ?? 0) + v);
    }
    if (columns) line.columns = Object.fromEntries(cols);
    return { total: line.totalCents, cols };
  };
  for (const type of types) {
    for (const a of (children.get(null) ?? []).filter((x) => x.type === type)) visit(a, 0);
  }
  // Leave out archived accounts with nothing to show.
  return out.filter((l) => {
    const a = relevant.find((x) => x.id === l.id)!;
    return !a.archivedAt || l.totalCents !== 0;
  });
}

export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.slice(0, 7).split("-").map(Number) as [number, number];
  const [ty, tm] = to.slice(0, 7).split("-").map(Number) as [number, number];
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    if (out.length > 120) break;
  }
  return out;
}

/**
 * Profit and Loss for a range. `classScope` limits it to a class (with its
 * sub-classes) or to lines without one. `monthly` adds a column per month;
 * `byClass` instead adds a column per class (see classColumns): the class
 * columns always add up to the Total column.
 */
export async function profitAndLoss(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
  options: {
    monthly?: boolean;
    basis?: ReportBasis;
    classScope?: ClassScope;
    /** Split into class columns; the class filtered to, if any, sets which ones. */
    byClass?: { filterId: string | null; classes?: ClassLike[] };
  } = {},
) {
  const all = await db.select().from(accounts).where(eq(accounts.bookId, bookId));
  const split = options.byClass ? "class" : options.monthly ? "month" : false;
  const rows = await netByAccount(
    db,
    bookId,
    { ...range, classScope: options.classScope },
    split,
    options.basis,
  );
  const typeOf = new Map(all.map((a) => [a.id, a.type]));
  let classCols: ClassColumn[] = [];
  let classKey: (classId: string | null) => string | null = () => null;
  let classList: ClassLike[] = [];
  if (options.byClass) {
    classList =
      options.byClass.classes ??
      (await db
        .select({
          id: classes.id,
          name: classes.name,
          parentClassId: classes.parentClassId,
          sortOrder: classes.sortOrder,
          archivedAt: classes.archivedAt,
        })
        .from(classes)
        .where(eq(classes.bookId, bookId)));
    const plan = classColumns(classList, options.byClass.filterId);
    classCols = plan.columns;
    classKey = plan.key;
  }
  const amounts = new Map<string, number>();
  const columns = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const type = typeOf.get(r.accountId);
    if (type !== "income" && type !== "expense") continue;
    const v = natural(type, r.net);
    amounts.set(r.accountId, (amounts.get(r.accountId) ?? 0) + v);
    const key = split === "month" ? r.month : split === "class" ? classKey(r.classId) : null;
    if (key !== null) {
      const m = columns.get(r.accountId) ?? new Map<string, number>();
      m.set(key, (m.get(key) ?? 0) + v);
      columns.set(r.accountId, m);
    }
  }
  const lines = buildLines(all, ["income", "expense"], amounts, split ? columns : undefined);
  // Cost of goods sold: top-level expense accounts of that subtype, with everything under them.
  const subtypeOf = new Map(all.map((a) => [a.id, a.subtype]));
  let inCogs = false;
  for (const l of lines) {
    if (l.depth === 0)
      inCogs = l.type === "expense" && subtypeOf.get(l.id) === "cost_of_goods_sold";
    if (inCogs) l.cogs = true;
  }
  if (split === "class") {
    // Archived classes and Unclassified only get a column when they have amounts.
    const used = new Set(
      [...columns.values()].flatMap((m) => [...m].filter(([, v]) => v !== 0).map(([k]) => k)),
    );
    const archived = new Set(classList.filter((c) => c.archivedAt).map((c) => c.id));
    classCols = classCols.filter(
      (c) => used.has(c.key) || (c.key !== "none" && !archived.has(c.key)),
    );
  }
  const months =
    split === "month"
      ? monthsBetween(range.from, range.to)
      : split === "class"
        ? classCols.map((c) => c.key)
        : [];
  const top = (type: AccountType) => lines.filter((l) => l.type === type && l.depth === 0);
  const sum = (ls: ReportLine[]) => ls.reduce((n, l) => n + l.totalCents, 0);
  const sumCols = (ls: ReportLine[]) =>
    Object.fromEntries(months.map((m) => [m, ls.reduce((n, l) => n + (l.columns?.[m] ?? 0), 0)]));
  const income = sum(top("income"));
  const expense = sum(top("expense"));
  const incomeCols = sumCols(top("income"));
  const expenseCols = sumCols(top("expense"));
  const cogsTop = top("expense").filter((l) => l.cogs);
  const cogs = sum(cogsTop);
  const cogsCols = sumCols(cogsTop);
  // Gross profit shows once there is a cost of goods sold to subtract.
  const hasCogs =
    cogsTop.length > 0 &&
    lines.some(
      (l) => l.cogs && (l.totalCents !== 0 || Object.values(l.columns ?? {}).some((v) => v !== 0)),
    );
  return {
    lines,
    /** Column keys: months (YYYY-MM), or class ids and "none" when split by class. */
    months,
    /** The class columns' labels, in order, when split by class. */
    classColumns: classCols,
    incomeCents: income,
    expenseCents: expense,
    netIncomeCents: income - expense,
    incomeColumns: incomeCols,
    expenseColumns: expenseCols,
    netColumns: Object.fromEntries(
      months.map((m) => [m, (incomeCols[m] ?? 0) - (expenseCols[m] ?? 0)]),
    ),
    /** Whether to show Cost of goods sold as its own group, with Gross profit. */
    hasCogs,
    cogsCents: cogs,
    cogsColumns: cogsCols,
    grossProfitCents: income - cogs,
    grossProfitColumns: Object.fromEntries(
      months.map((m) => [m, (incomeCols[m] ?? 0) - (cogsCols[m] ?? 0)]),
    ),
    /** Expenses other than cost of goods sold. */
    operatingExpenseCents: expense - cogs,
    operatingExpenseColumns: Object.fromEntries(
      months.map((m) => [m, (expenseCols[m] ?? 0) - (cogsCols[m] ?? 0)]),
    ),
  };
}

/**
 * Balance Sheet as of a date. Income and expense to date are closed into two
 * equity lines: Retained earnings (before this calendar year) and Net income
 * (this year so far). Assets always equal liabilities plus equity.
 */
export async function balanceSheet(
  db: DbOrTx,
  bookId: string,
  asOf: string,
  options: { basis?: ReportBasis } = {},
) {
  const all = await db.select().from(accounts).where(eq(accounts.bookId, bookId));
  const typeOf = new Map(all.map((a) => [a.id, a.type]));
  const yearStart = `${asOf.slice(0, 4)}-01-01`;
  const rows = await netByAccount(db, bookId, { to: asOf }, false, options.basis);
  const thisYear = await netByAccount(
    db,
    bookId,
    { from: yearStart, to: asOf },
    false,
    options.basis,
  );
  const amounts = new Map<string, number>();
  let earningsAll = 0;
  for (const r of rows) {
    const type = typeOf.get(r.accountId)!;
    if (type === "income" || type === "expense") earningsAll -= r.net;
    else amounts.set(r.accountId, (amounts.get(r.accountId) ?? 0) + natural(type, r.net));
  }
  // On cash basis, Receivable and Payable hold nothing from documents; in a book that
  // has documents, they are left off when empty.
  const hasDocuments =
    options.basis === "cash" &&
    (
      await db.execute<{ hit: boolean }>(
        sql`select exists (select 1 from documents where book_id = ${bookId}) as hit`,
      )
    ).rows[0]?.hit;
  const hide = new Set(
    hasDocuments
      ? all
          .filter(
            (a) =>
              (a.systemRole === "accounts_receivable" || a.systemRole === "accounts_payable") &&
              !amounts.get(a.id),
          )
          .map((a) => a.id)
      : [],
  );
  let earningsYear = 0;
  for (const r of thisYear) {
    const type = typeOf.get(r.accountId)!;
    if (type === "income" || type === "expense") earningsYear -= r.net;
  }
  const lines = buildLines(
    all.filter((a) => !hide.has(a.id)),
    ["asset", "liability", "equity"],
    amounts,
  );
  const total = (type: AccountType) =>
    lines.filter((l) => l.type === type && l.depth === 0).reduce((n, l) => n + l.totalCents, 0);
  const assets = total("asset");
  const liabilities = total("liability");
  const retained = earningsAll - earningsYear;
  const equity = total("equity") + retained + earningsYear;
  return {
    lines,
    assetsCents: assets,
    liabilitiesCents: liabilities,
    equityAccountsCents: total("equity"),
    retainedEarningsCents: retained,
    netIncomeCents: earningsYear,
    equityCents: equity,
    /** Zero in a balanced ledger; shown if it ever isn't. */
    outOfBalanceCents: assets - liabilities - equity,
  };
}

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

export async function budgetForMonth(db: DbOrTx, bookId: string, month: string) {
  const first = `${month}-01`;
  const rows = await db
    .select({ accountId: budgets.accountId, amountCents: budgets.amountCents })
    .from(budgets)
    .where(and(eq(budgets.bookId, bookId), eq(budgets.month, first)));
  return new Map(rows.map((r) => [r.accountId, r.amountCents]));
}

export async function budgetVsActual(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
  options: { basis?: ReportBasis } = {},
) {
  const months = monthsBetween(range.from, range.to);
  const all = await db.select().from(accounts).where(eq(accounts.bookId, bookId));
  const budgetRows = await db
    .select()
    .from(budgets)
    .where(
      and(
        eq(budgets.bookId, bookId),
        gte(budgets.month, `${months[0]}-01`),
        lte(budgets.month, `${months.at(-1)}-01`),
      ),
    )
    .orderBy(asc(budgets.month));
  const budgeted = new Map<string, number>();
  for (const b of budgetRows)
    budgeted.set(b.accountId, (budgeted.get(b.accountId) ?? 0) + b.amountCents);
  const pl = await profitAndLoss(db, bookId, range, { basis: options.basis });
  const budgetLines = buildLines(all, ["income", "expense"], budgeted);
  const budgetById = new Map(budgetLines.map((l) => [l.id, l.totalCents]));
  const lines = pl.lines.map((l) => ({
    ...l,
    budgetCents: budgetById.get(l.id) ?? 0,
  }));
  const top = (type: AccountType) => lines.filter((l) => l.type === type && l.depth === 0);
  return {
    lines,
    months,
    income: {
      actual: pl.incomeCents,
      budget: top("income").reduce((n, l) => n + l.budgetCents, 0),
    },
    expense: {
      actual: pl.expenseCents,
      budget: top("expense").reduce((n, l) => n + l.budgetCents, 0),
    },
  };
}

// ---------------------------------------------------------------------------
// Buckets, trends, net worth
// ---------------------------------------------------------------------------

export async function bucketSummary(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
  today: string,
) {
  const all = await db.select().from(accounts).where(eq(accounts.bookId, bookId));
  const parents = all.filter((a) => a.bucketsEnabled);
  const buckets = all.filter((a) => a.isBucket);
  if (buckets.length === 0) return [];
  const result = await db.execute<{
    account_id: string;
    before: string;
    inflow: string;
    outflow: string;
  }>(sql`
    select account_id,
           coalesce(sum(net_cents) filter (where entry_date < ${range.from}), 0)::text as before,
           coalesce(sum(debit_cents) filter (where entry_date between ${range.from} and ${range.to}), 0)::text as inflow,
           coalesce(sum(credit_cents) filter (where entry_date between ${range.from} and ${range.to}), 0)::text as outflow
    from ledger_lines where book_id = ${bookId} and entry_date <= ${range.to}
    group by account_id
  `);
  const by = new Map(result.rows.map((r) => [r.account_id, r]));
  return parents.map((p) => ({
    id: p.id,
    name: p.name,
    buckets: buckets
      .filter((b) => b.parentAccountId === p.id)
      .sort((a, b) => Number(b.isUnassigned) - Number(a.isUnassigned) || a.sortOrder - b.sortOrder)
      .map((b) => {
        const r = by.get(b.id);
        const start = Number(r?.before ?? 0);
        const inflow = Number(r?.inflow ?? 0);
        const outflow = Number(r?.outflow ?? 0);
        const end = start + inflow - outflow;
        return {
          id: b.id,
          name: b.name,
          isUnassigned: b.isUnassigned,
          archived: Boolean(b.archivedAt),
          startCents: start,
          inflowCents: inflow,
          outflowCents: outflow,
          endCents: end,
          goalCents: b.goalCents,
          goalDate: b.goalDate,
          goal: b.goalCents ? goalProgress(end, b.goalCents, b.goalDate, today) : null,
        };
      }),
  }));
}

/** Monthly spending by top-level expense account, optionally for one class. */
export async function spendingByMonth(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
  options: { classScope?: ClassScope } = {},
) {
  const pl = await profitAndLoss(db, bookId, range, {
    monthly: true,
    classScope: options.classScope,
  });
  const tops = pl.lines.filter((l) => l.type === "expense" && l.depth === 0 && l.totalCents !== 0);
  return {
    months: pl.months,
    series: tops
      .map((l) => ({
        id: l.id,
        name: l.name,
        totalCents: l.totalCents,
        values: pl.months.map((m) => l.columns?.[m] ?? 0),
      }))
      .sort((a, b) => b.totalCents - a.totalCents),
  };
}

export type PayeeSpending = {
  /** The payee on the Payees list, or null for text that isn't one (or no payee). */
  payeeId: string | null;
  name: string;
  entryCount: number;
  /** Net of expense lines: spending, less refunds. */
  spentCents: number;
  /** Net of income lines. */
  receivedCents: number;
};

/**
 * Spending and income by payee for a range. Entries whose payee isn't on the
 * Payees list group by their payee text; entries with none group as "No payee".
 * Reversed entries and their reversals cancel, so both are left out.
 */
export async function spendingByPayee(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
): Promise<PayeeSpending[]> {
  const result = await db.execute<{
    payee_id: string | null;
    name: string | null;
    entries: number;
    spent: string;
    received: string;
  }>(sql`
    select e.payee_id,
           coalesce(p.name, min(btrim(e.payee))) as name,
           count(distinct e.id)::int as entries,
           coalesce(sum(l.net_cents) filter (where a.type = 'expense'), 0)::text as spent,
           coalesce(-sum(l.net_cents) filter (where a.type = 'income'), 0)::text as received
    from ledger_lines l
    join journal_entries e on e.id = l.entry_id
    join accounts a on a.id = l.account_id
    left join payees p on p.id = e.payee_id
    where l.book_id = ${bookId}
      and l.entry_date between ${range.from}::date and ${range.to}::date
      and a.type in ('expense', 'income')
      and e.kind <> 'reversal'
      and not exists (select 1 from journal_entries r where r.reverses_entry_id = e.id)
    group by e.payee_id, p.name,
             case when e.payee_id is null then lower(btrim(coalesce(e.payee, ''))) end
  `);
  return result.rows
    .map((r) => ({
      payeeId: r.payee_id,
      name: r.name || "No payee",
      entryCount: Number(r.entries),
      spentCents: Number(r.spent),
      receivedCents: Number(r.received),
    }))
    .filter((r) => r.spentCents !== 0 || r.receivedCents !== 0)
    .sort(
      (a, b) =>
        b.spentCents - a.spentCents ||
        b.receivedCents - a.receivedCents ||
        a.name.localeCompare(b.name),
    );
}

/** Assets minus liabilities at the end of each month. */
export async function netWorthByMonth(
  db: DbOrTx,
  bookId: string,
  range: { from: string; to: string },
  options: { basis?: ReportBasis } = {},
) {
  const months = monthsBetween(range.from, range.to);
  const result = await db.execute<{ month: string; assets: string; liabilities: string }>(sql`
    with months as (
      select to_char(m, 'YYYY-MM') as month,
             (date_trunc('month', m) + interval '1 month - 1 day')::date as month_end
      from generate_series(${`${months[0]}-01`}::date, ${`${months.at(-1)}-01`}::date, interval '1 month') m
    )
    select months.month,
           coalesce(sum(l.net_cents) filter (where a.type = 'asset'), 0)::text as assets,
           coalesce(-sum(l.net_cents) filter (where a.type = 'liability'), 0)::text as liabilities
    from months
    left join ledger_lines l on l.book_id = ${bookId} and l.entry_date <= months.month_end
    left join accounts a on a.id = l.account_id
    group by months.month
    order by months.month
  `);
  // Cash basis: take out what invoices and bills left in Receivable and Payable.
  const adjust = new Map<string, { assets: number; liabilities: number }>();
  if (options.basis === "cash") {
    const last = months.at(-1)!;
    const [y, m] = last.split("-").map(Number) as [number, number];
    const monthEnd = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    const all = await db
      .select({ id: accounts.id, type: accounts.type })
      .from(accounts)
      .where(eq(accounts.bookId, bookId));
    const typeOf = new Map(all.map((a) => [a.id, a.type]));
    const adj = await cashAdjustments(db, bookId, { to: monthEnd }, "month");
    for (const month of months) {
      let assets = 0;
      let liabilities = 0;
      for (const a of adj) {
        if (a.month > month) continue;
        const type = typeOf.get(a.accountId);
        if (type === "asset") assets += a.net;
        if (type === "liability") liabilities -= a.net;
      }
      adjust.set(month, { assets, liabilities });
    }
  }
  return result.rows.map((r) => {
    const a = adjust.get(r.month) ?? { assets: 0, liabilities: 0 };
    const assets = Number(r.assets) + a.assets;
    const liabilities = Number(r.liabilities) + a.liabilities;
    return {
      month: r.month,
      assetsCents: assets,
      liabilitiesCents: liabilities,
      netWorthCents: assets - liabilities,
    };
  });
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const cell = (v: string | number) => {
  const s = String(v);
  // Quote, and neutralize spreadsheet formulas in text cells.
  const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function toCsv(rows: (string | number)[][]): string {
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export const centsCsv = (cents: number) => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
};
