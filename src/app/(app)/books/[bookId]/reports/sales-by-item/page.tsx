import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { RangePicker } from "@/components/range-picker";
import { formatQuantity } from "@/lib/documents";
import { ITEM_TYPE_LABELS, type ItemType } from "@/lib/inventory";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { bookFirstDay } from "@/server/ledger/queries";
import { serverToday } from "@/server/ledger/page-data";
import { salesByItem } from "@/server/reports/inventory";
import { CsvButton, csvHref, reportRange } from "../report-kit";

export const metadata: Metadata = { title: "Sales by item" };

/** Margin as a share of revenue, to one decimal: "42.5%". */
const marginShare = (margin: number, revenue: number) =>
  revenue > 0 ? `${(Math.round((margin * 1000) / revenue) / 10).toFixed(1)}%` : "";

async function Content({
  params,
  searchParams,
}: PageProps<"/books/[bookId]/reports/sales-by-item">) {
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
  const rows = await salesByItem(getDb(), book.id, { from, to });
  const base = `/books/${book.id}`;
  const total = rows.reduce(
    (t, r) => ({
      revenue: t.revenue + r.revenueCents,
      cogs: t.cogs + r.cogsCents,
      margin: t.margin + r.grossMarginCents,
    }),
    { revenue: 0, cogs: 0, margin: 0 },
  );
  return (
    <>
      <PageHeader
        title="Sales by item"
        description={`${range.label}. What each item sold for, what it cost, and the margin, from invoices dated in the period.`}
        actions={<CsvButton href={csvHref(book.id, "sales-by-item", { from, to })} />}
      />
      <div className="flex flex-col gap-5 px-5 pb-16 pt-6 lg:px-10">
        <RangePicker basePath={`${base}/reports/sales-by-item`} range={range} keep={{}} />
        {rows.length === 0 ? (
          <p className="max-w-prose py-6 text-ink-muted">
            No invoices with items in this period. Pick an item on an invoice line to see it here.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[44rem] max-w-[60rem] text-sm">
              <thead>
                <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Item
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Quantity
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Revenue
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Cost of goods sold
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Gross margin
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Margin
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.itemId} className="border-b border-rule hover:bg-sunken/70">
                    <td className="py-2 pr-3">
                      <Link href={`${base}/items/${r.itemId}`} className="hover:underline">
                        {r.name}
                      </Link>
                      {r.type !== "inventory" ? (
                        <span className="ml-2 text-xs text-ink-muted">
                          {ITEM_TYPE_LABELS[r.type as ItemType]}
                        </span>
                      ) : null}
                    </td>
                    <td className="tabular py-2 pr-3 text-right">
                      {formatQuantity(r.quantityMilli)}
                      {r.unit ? ` ${r.unit}` : ""}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Money cents={r.revenueCents} />
                    </td>
                    <td className="py-2 pr-3 text-right">
                      {r.type === "inventory" ? <Money cents={r.cogsCents} /> : null}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Money cents={r.grossMarginCents} />
                    </td>
                    <td className="tabular py-2 text-right text-ink-muted">
                      {marginShare(r.grossMarginCents, r.revenueCents)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="font-semibold">
                  <td className="py-2.5 pr-3" colSpan={2}>
                    Total
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <Money cents={total.revenue} />
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <Money cents={total.cogs} />
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <Money cents={total.margin} />
                  </td>
                  <td className="tabular py-2.5 text-right text-ink-muted">
                    {marginShare(total.margin, total.revenue)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className="max-w-prose text-[0.8125rem] text-ink-muted">
          Counted when invoiced (accrual), like the cost of goods sold. Each item links to its stock
          movements, and those to their journal entries. Lines without an item aren&apos;t included;
          the{" "}
          <Link href={`${base}/reports/profit-loss`} className="underline">
            Profit and Loss
          </Link>{" "}
          has every line.
        </p>
      </div>
    </>
  );
}

export default function Page(props: PageProps<"/books/[bookId]/reports/sales-by-item">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
