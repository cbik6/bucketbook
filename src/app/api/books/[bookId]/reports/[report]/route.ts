import { bookFirstDay, linesInRange } from "@/server/ledger/queries";
import { classLabels } from "@/lib/classes";
import { isIsoDate, todayIso } from "@/lib/dates";
import { entryLabel } from "@/lib/ledger-math";
import { listAccounts } from "@/server/accounts/service";
import { reportClassFilter } from "@/server/classes/service";
import { isReportBasis } from "@/lib/account-types";
import { AGING_BUCKETS } from "@/lib/documents";
import { getCurrentUser } from "@/server/auth/session";
import { requireBookAccess } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import { UserFacingError } from "@/server/errors";
import {
  type ReportLine,
  balanceSheet,
  bucketSummary,
  budgetVsActual,
  centsCsv,
  netWorthByMonth,
  profitAndLoss,
  spendingByMonth,
  spendingByPayee,
  toCsv,
} from "@/server/reports/service";
import { agingReport } from "@/server/reports/receivables";
import { inventoryValuation, salesByItem } from "@/server/reports/inventory";
import { formatQuantity } from "@/lib/documents";

const indent = (l: ReportLine) => `${"  ".repeat(l.depth)}${l.name}`;

/** CSV export of a report, with the same parameters as its page. */
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/books/[bookId]/reports/[report]">,
) {
  const { bookId, report } = await ctx.params;
  const user = await getCurrentUser();
  if (!user) return new Response("Sign in first.", { status: 401 });
  let book;
  try {
    book = await requireBookAccess(getDb(), user.id, bookId, "viewer");
  } catch (err) {
    if (err instanceof UserFacingError) return new Response("Not found.", { status: 404 });
    throw err;
  }
  const url = new URL(request.url);
  const today = todayIso(process.env.TZ || undefined);
  const param = (k: string, fallback: string) => {
    const v = url.searchParams.get(k);
    return v && isIsoDate(v) ? v : fallback;
  };
  const from = param("from", await bookFirstDay(getDb(), book.id, today));
  const to = param("to", today);
  const db = getDb();
  const askedBasis = url.searchParams.get("basis");
  const basis = isReportBasis(askedBasis)
    ? askedBasis
    : isReportBasis(book.reportBasis)
      ? book.reportBasis
      : "accrual";
  // The class filter, when the book tracks classes; it's named in the file's first rows.
  const classes = await reportClassFilter(db, book, url.searchParams.get("class") ?? undefined);
  const classNote: (string | number)[][] = classes?.filter
    ? [["Class", classes.filter.label], []]
    : [];
  let rows: (string | number)[][];

  switch (report) {
    case "profit-loss": {
      const byClass = Boolean(classes) && url.searchParams.get("byclass") === "1";
      const monthly = !byClass && url.searchParams.get("monthly") === "1";
      const pl = await profitAndLoss(
        db,
        book.id,
        { from, to },
        {
          monthly,
          basis,
          classScope: classes?.scope,
          byClass:
            byClass && classes?.filter?.kind !== "none"
              ? {
                  filterId: classes?.filter?.kind === "class" ? classes.filter.id : null,
                  classes: classes!.rows,
                }
              : undefined,
        },
      );
      const labelOf = new Map(pl.classColumns.map((c) => [c.key, c.label]));
      const head = ["Account", "Type", ...pl.months.map((k) => labelOf.get(k) ?? k), "Total"];
      const line = (l: ReportLine) => [
        indent(l),
        l.type,
        ...pl.months.map((m) => centsCsv(l.columns?.[m] ?? 0)),
        centsCsv(l.totalCents),
      ];
      const total = (label: string, cols: Record<string, number>, cents: number) => [
        label,
        "",
        ...pl.months.map((m) => centsCsv(cols[m] ?? 0)),
        centsCsv(cents),
      ];
      rows = [
        ...classNote,
        head,
        ...pl.lines.filter((l) => l.type === "income").map(line),
        total("Total income", pl.incomeColumns, pl.incomeCents),
        ...(pl.hasCogs
          ? [
              ...pl.lines.filter((l) => l.cogs).map(line),
              total("Total cost of goods sold", pl.cogsColumns, pl.cogsCents),
              total("Gross profit", pl.grossProfitColumns, pl.grossProfitCents),
            ]
          : []),
        ...pl.lines.filter((l) => l.type === "expense" && !(pl.hasCogs && l.cogs)).map(line),
        pl.hasCogs
          ? total("Total expenses", pl.operatingExpenseColumns, pl.operatingExpenseCents)
          : total("Total expenses", pl.expenseColumns, pl.expenseCents),
        [
          "Net income",
          "",
          ...pl.months.map((m) => centsCsv(pl.netColumns[m] ?? 0)),
          centsCsv(pl.netIncomeCents),
        ],
      ];
      break;
    }
    case "balance-sheet": {
      const asOf = param("asOf", today);
      const bs = await balanceSheet(db, book.id, asOf, { basis });
      rows = [
        ["Account", "Type", `Balance ${asOf}`],
        ...bs.lines.map((l) => [indent(l), l.type, centsCsv(l.totalCents)]),
        ["Retained earnings", "equity", centsCsv(bs.retainedEarningsCents)],
        ["Net income this year", "equity", centsCsv(bs.netIncomeCents)],
        ["Total assets", "", centsCsv(bs.assetsCents)],
        ["Total liabilities", "", centsCsv(bs.liabilitiesCents)],
        ["Total equity", "", centsCsv(bs.equityCents)],
      ];
      break;
    }
    case "budget-vs-actuals": {
      const r = await budgetVsActual(db, book.id, { from, to }, { basis });
      rows = [
        ["Account", "Type", "Actual", "Budget"],
        ...r.lines.map((l) => [indent(l), l.type, centsCsv(l.totalCents), centsCsv(l.budgetCents)]),
      ];
      break;
    }
    case "buckets": {
      const parents = await bucketSummary(db, book.id, { from, to }, today);
      rows = [
        ["Account", "Bucket", "Start", "In", "Out", "End", "Goal", "Goal date"],
        ...parents.flatMap((p) =>
          p.buckets.map((b) => [
            p.name,
            b.name,
            centsCsv(b.startCents),
            centsCsv(b.inflowCents),
            centsCsv(b.outflowCents),
            centsCsv(b.endCents),
            b.goalCents ? centsCsv(b.goalCents) : "",
            b.goalDate ?? "",
          ]),
        ),
      ];
      break;
    }
    case "spending": {
      const s = await spendingByMonth(db, book.id, { from, to }, { classScope: classes?.scope });
      rows = [
        ...classNote,
        ["Category", ...s.months, "Total"],
        ...s.series.map((x) => [x.name, ...x.values.map(centsCsv), centsCsv(x.totalCents)]),
      ];
      break;
    }
    case "payees": {
      const list = await spendingByPayee(db, book.id, { from, to });
      rows = [
        ["Payee", "Entries", "Spent", "Received"],
        ...list.map((p) => [
          p.name,
          p.entryCount,
          centsCsv(p.spentCents),
          centsCsv(p.receivedCents),
        ]),
      ];
      break;
    }
    case "net-worth": {
      const n = await netWorthByMonth(db, book.id, { from, to }, { basis });
      rows = [
        ["Month", "Assets", "Liabilities", "Net worth"],
        ...n.map((m) => [
          m.month,
          centsCsv(m.assetsCents),
          centsCsv(m.liabilitiesCents),
          centsCsv(m.netWorthCents),
        ]),
      ];
      break;
    }
    case "receivables-aging":
    case "payables-aging": {
      const asOf = param("asOf", today);
      const kind = report === "receivables-aging" ? "invoice" : "bill";
      const r = await agingReport(db, book.id, kind, asOf);
      rows = [
        [kind === "invoice" ? "Customer" : "Vendor", ...AGING_BUCKETS.map((b) => b.label), "Total"],
        ...r.rows.map((row) => [
          row.payeeName,
          ...AGING_BUCKETS.map((b) => centsCsv(row.buckets[b.id])),
          centsCsv(row.totalCents),
        ]),
        ["Total", ...AGING_BUCKETS.map((b) => centsCsv(r.totals[b.id])), centsCsv(r.totalCents)],
      ];
      break;
    }
    case "open-invoices":
    case "unpaid-bills": {
      const asOf = param("asOf", today);
      const kind = report === "open-invoices" ? "invoice" : "bill";
      const r = await agingReport(db, book.id, kind, asOf);
      rows = [
        [
          "Number",
          kind === "invoice" ? "Customer" : "Vendor",
          "Date",
          "Due",
          "Days late",
          "Total",
          "Open",
        ],
        ...r.items.map((i) => [
          i.number,
          i.payeeName,
          i.issueDate,
          i.dueDate,
          Math.max(0, i.daysLate),
          centsCsv(i.totalCents),
          centsCsv(i.openCents),
        ]),
      ];
      break;
    }
    case "general-ledger": {
      const [accountRows, lines] = await Promise.all([
        listAccounts(db, book.id),
        linesInRange(db, book.id, { from, to, classScope: classes?.scope }),
      ]);
      const accountName = new Map(accountRows.map((a) => [a.id, a.name]));
      const classNames = classLabels(classes?.rows ?? []);
      rows = [
        ...classNote,
        ["Date", "Entry", "Account", "Payee", "Memo", "Class", "Debit", "Credit"],
        ...lines.map((l) => [
          l.entryDate,
          entryLabel(l.entryKind, l.entryNumber),
          accountName.get(l.accountId) ?? "",
          l.entryPayee ?? "",
          l.lineMemo || l.entryMemo || "",
          l.classId ? (classNames.get(l.classId) ?? "") : "",
          l.debitCents ? centsCsv(l.debitCents) : "",
          l.creditCents ? centsCsv(l.creditCents) : "",
        ]),
      ];
      break;
    }
    case "inventory-valuation": {
      const asOf = param("asOf", today);
      const r = await inventoryValuation(db, book.id, asOf);
      rows = [
        ["Item", "SKU", "Unit", "On hand", "Unit cost", `Value ${asOf}`],
        ...r.rows.map((x) => [
          x.name,
          x.sku ?? "",
          x.unit ?? "",
          formatQuantity(x.quantityMilli),
          x.unitCostCents === null ? "" : centsCsv(x.unitCostCents),
          centsCsv(x.valueCents),
        ]),
        ["Total inventory", "", "", "", "", centsCsv(r.totalCents)],
        ...r.accounts.map((a) => [
          `${a.name} (Balance Sheet)`,
          "",
          "",
          "",
          "",
          centsCsv(a.ledgerCents),
        ]),
      ];
      break;
    }
    case "sales-by-item": {
      const r = await salesByItem(db, book.id, { from, to });
      rows = [
        ["Item", "Type", "Unit", "Quantity", "Revenue", "Cost of goods sold", "Gross margin"],
        ...r.map((x) => [
          x.name,
          x.type,
          x.unit ?? "",
          formatQuantity(x.quantityMilli),
          centsCsv(x.revenueCents),
          centsCsv(x.cogsCents),
          centsCsv(x.grossMarginCents),
        ]),
        [
          "Total",
          "",
          "",
          "",
          centsCsv(r.reduce((n, x) => n + x.revenueCents, 0)),
          centsCsv(r.reduce((n, x) => n + x.cogsCents, 0)),
          centsCsv(r.reduce((n, x) => n + x.grossMarginCents, 0)),
        ],
      ];
      break;
    }
    default:
      return new Response("Not found.", { status: 404 });
  }

  const name =
    `${book.name}-${report}${["profit-loss", "balance-sheet", "budget-vs-actuals", "net-worth"].includes(report) ? `-${basis}` : ""}-${["balance-sheet", "receivables-aging", "payables-aging", "open-invoices", "unpaid-bills", "inventory-valuation"].includes(report) ? param("asOf", today) : `${from}-to-${to}`}`
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .slice(0, 120);
  return new Response(toCsv(rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
