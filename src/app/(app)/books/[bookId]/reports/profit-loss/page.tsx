import { bookFirstDay } from "@/server/ledger/queries";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { monthLabel } from "@/components/charts/chart-utils";
import { ClassFilter } from "@/components/class-filter";
import { RangePicker } from "@/components/range-picker";
import { reportClassFilter } from "@/server/classes/service";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { serverToday } from "@/server/ledger/page-data";
import { profitAndLoss } from "@/server/reports/service";
import { bookUsesDocuments } from "@/server/documents/service";
import {
  BasisSwitch,
  CsvButton,
  EmptyToggle,
  LineRows,
  SectionHead,
  TotalRow,
  csvHref,
  one,
  reportBasis,
  reportRange,
  withoutEmpty,
} from "../report-kit";

export const metadata: Metadata = { title: "Profit and Loss" };

async function Content({ params, searchParams }: PageProps<"/books/[bookId]/reports/profit-loss">) {
  await connection();
  const { bookId } = await params;
  const sp = await searchParams;
  const { book } = await loadBookForPage(bookId);
  const { range, from, to } = reportRange(
    sp,
    await bookFirstDay(getDb(), book.id, serverToday()),
    serverToday(),
    "ytd",
  );
  const classes = await reportClassFilter(getDb(), book, one(sp.class));
  // Columns by month or by class (one at a time); class columns need class tracking.
  const byClass = Boolean(classes) && one(sp.byclass) === "1";
  const monthly = !byClass && one(sp.monthly) === "1";
  const filterId = classes?.filter?.kind === "class" ? classes.filter.id : null;
  const basis = reportBasis(sp, book);
  const [pl, documents] = await Promise.all([
    profitAndLoss(
      getDb(),
      book.id,
      { from, to },
      {
        monthly,
        basis,
        classScope: classes?.scope,
        // Unclassified alone has nothing to split.
        byClass:
          byClass && classes?.filter?.kind !== "none"
            ? { filterId, classes: classes!.rows }
            : undefined,
      },
    ),
    bookUsesDocuments(getDb(), book),
  ]);
  const base = `/books/${book.id}`;
  const cols = monthly
    ? pl.months.map((m) => ({ key: m, label: monthLabel(m, true) }))
    : pl.classColumns.length
      ? pl.classColumns
      : undefined;
  const colKeys = cols?.map((c) => c.key);
  const span = 2 + (cols?.length ?? 0);
  const showEmpty = one(sp.empty) === "1";
  const classValue = classes?.value || undefined;
  const rangeQ: Record<string, string> =
    range.preset === "custom" ? { from, to } : { range: range.preset };
  const keepBase = {
    ...rangeQ,
    ...(classValue ? { class: classValue } : {}),
    ...(one(sp.basis) ? { basis } : {}),
  };
  const view = (next: { monthly?: boolean; byClass?: boolean; empty?: boolean }) =>
    `${base}/reports/profit-loss?${new URLSearchParams({
      ...keepBase,
      ...((next.monthly ?? monthly) ? { monthly: "1" } : {}),
      ...((next.byClass ?? byClass) ? { byclass: "1" } : {}),
      ...((next.empty ?? showEmpty) ? { empty: "1" } : {}),
    })}`;
  const keep = {
    monthly: monthly ? "1" : undefined,
    byclass: byClass ? "1" : undefined,
    empty: showEmpty ? "1" : undefined,
    class: classValue,
    basis: one(sp.basis) ? basis : undefined,
  };
  const lines = withoutEmpty(pl.lines, showEmpty);
  const hiddenCount = pl.lines.length - withoutEmpty(pl.lines, false).length;
  const drill = classValue ? { class: classValue } : undefined;
  const title = byClass ? "Profit and Loss by class" : "Profit and Loss";
  return (
    <>
      <PageHeader
        title={title}
        description={`${range.label}.${classes?.filter ? ` ${classes.filter.label} only.` : ""} Income and expenses by account${documents ? `, ${basis} basis` : ""}.`}
        actions={
          <CsvButton
            href={csvHref(book.id, "profit-loss", {
              from,
              to,
              monthly: monthly ? "1" : undefined,
              byclass: byClass ? "1" : undefined,
              class: classValue,
              basis,
            })}
          />
        }
      />
      <div className="flex flex-col gap-5 px-5 pb-16 pt-6 lg:px-10">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <RangePicker basePath={`${base}/reports/profit-loss`} range={range} keep={keep} />
          <nav aria-label="Columns" className="flex flex-wrap gap-x-4 gap-y-1">
            {monthly || byClass ? (
              <Link
                href={view({ monthly: false, byClass: false })}
                className="text-sm font-medium text-signal-ink underline"
              >
                Totals only
              </Link>
            ) : null}
            {!monthly ? (
              <Link
                href={view({ monthly: true, byClass: false })}
                className="text-sm font-medium text-signal-ink underline"
              >
                Show monthly columns
              </Link>
            ) : null}
            {classes && !byClass ? (
              <Link
                href={view({ monthly: false, byClass: true })}
                className="text-sm font-medium text-signal-ink underline"
              >
                Columns by class
              </Link>
            ) : null}
          </nav>
        </div>
        <BasisSwitch
          basePath={`${base}/reports/profit-loss`}
          basis={basis}
          keep={{ ...rangeQ, ...keep, basis: undefined }}
          show={documents}
        />
        {classes ? (
          <ClassFilter
            basePath={`${base}/reports/profit-loss`}
            value={classes.value}
            options={classes.options}
            keep={{ ...rangeQ, ...keep }}
          />
        ) : null}
        <div>
          <EmptyToggle
            href={view({ empty: !showEmpty })}
            hidden={hiddenCount}
            showing={showEmpty}
          />
        </div>
        <div className="overflow-x-auto">
          <table className={`w-full text-sm ${cols ? "min-w-[48rem]" : "max-w-[48rem]"}`}>
            <thead>
              <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                <th scope="col" className="py-2 pr-3 font-medium">
                  Account
                </th>
                {cols?.map((c) => (
                  <th key={c.key} scope="col" className="py-2 pr-3 text-right font-medium">
                    {c.label}
                  </th>
                ))}
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              <SectionHead label="Income" span={span} />
              <LineRows
                lines={lines.filter((l) => l.type === "income")}
                base={base}
                from={from}
                to={to}
                columns={colKeys}
                query={drill}
              />
              <TotalRow
                label="Total income"
                cents={pl.incomeCents}
                columns={colKeys?.map((k) => ({ key: k, cents: pl.incomeColumns[k] ?? 0 }))}
              />
              {pl.hasCogs ? (
                <>
                  <SectionHead label="Cost of goods sold" span={span} />
                  <LineRows
                    lines={lines.filter((l) => l.cogs)}
                    base={base}
                    from={from}
                    to={to}
                    columns={colKeys}
                    query={drill}
                  />
                  <TotalRow
                    label="Total cost of goods sold"
                    cents={pl.cogsCents}
                    columns={colKeys?.map((k) => ({ key: k, cents: pl.cogsColumns[k] ?? 0 }))}
                  />
                  <TotalRow
                    label="Gross profit"
                    cents={pl.grossProfitCents}
                    columns={colKeys?.map((k) => ({
                      key: k,
                      cents: pl.grossProfitColumns[k] ?? 0,
                    }))}
                    strong
                  />
                </>
              ) : null}
              <SectionHead label="Expenses" span={span} />
              <LineRows
                lines={lines.filter((l) => l.type === "expense" && !(pl.hasCogs && l.cogs))}
                base={base}
                from={from}
                to={to}
                columns={colKeys}
                query={drill}
              />
              <TotalRow
                label="Total expenses"
                cents={pl.hasCogs ? pl.operatingExpenseCents : pl.expenseCents}
                columns={colKeys?.map((k) => ({
                  key: k,
                  cents: (pl.hasCogs ? pl.operatingExpenseColumns : pl.expenseColumns)[k] ?? 0,
                }))}
              />
              <TotalRow
                label="Net income"
                cents={pl.netIncomeCents}
                columns={colKeys?.map((k) => ({ key: k, cents: pl.netColumns[k] ?? 0 }))}
                strong
              />
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

export default function Page(props: PageProps<"/books/[bookId]/reports/profit-loss">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
