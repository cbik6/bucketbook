import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/field";
import { formatDay, isIsoDate } from "@/lib/dates";
import { formatQuantity } from "@/lib/documents";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { serverToday } from "@/server/ledger/page-data";
import { inventoryValuation } from "@/server/reports/inventory";
import { CsvButton, csvHref, one } from "../report-kit";

export const metadata: Metadata = { title: "Inventory valuation" };

async function Content({
  params,
  searchParams,
}: PageProps<"/books/[bookId]/reports/inventory-valuation">) {
  await connection();
  const { bookId } = await params;
  const sp = await searchParams;
  const { book } = await loadBookForPage(bookId);
  const requested = one(sp.asOf);
  const asOf = isIsoDate(requested) ? requested : serverToday();
  const r = await inventoryValuation(getDb(), book.id, asOf);
  const base = `/books/${book.id}`;
  const tied = r.ledgerCents === r.totalCents;
  return (
    <>
      <PageHeader
        title="Inventory valuation"
        description={`As of ${formatDay(asOf, "long")}. What's on hand and what it cost, by ${
          book.inventoryMethod === "average" ? "average cost" : "FIFO"
        }.`}
        actions={<CsvButton href={csvHref(book.id, "inventory-valuation", { asOf })} />}
      />
      <div className="flex flex-col gap-5 px-5 pb-16 pt-6 lg:px-10">
        <form
          className="flex flex-wrap items-end gap-2"
          action={`${base}/reports/inventory-valuation`}
        >
          <label className="flex flex-col gap-1.5 text-[0.8125rem] font-medium text-ink">
            As of
            <input
              type="date"
              name="asOf"
              defaultValue={asOf}
              className={`${inputClass} tabular`}
            />
          </label>
          <Button type="submit">Show</Button>
        </form>
        {r.rows.length === 0 ? (
          <p className="max-w-prose py-6 text-ink-muted">
            No inventory items yet.{" "}
            <Link href={`${base}/items/new`} className="font-medium text-signal-ink underline">
              Add one
            </Link>{" "}
            to keep count of your stock.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full max-w-[52rem] text-sm">
              <thead>
                <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Item
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    SKU
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    On hand
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Unit cost
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Value
                  </th>
                </tr>
              </thead>
              <tbody>
                {r.rows.map((row) => (
                  <tr key={row.itemId} className="border-b border-rule hover:bg-sunken/70">
                    <td className="py-2 pr-3">
                      <Link href={`${base}/items/${row.itemId}`} className="hover:underline">
                        {row.name}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 text-ink-muted">{row.sku}</td>
                    <td className="tabular py-2 pr-3 text-right">
                      {formatQuantity(row.quantityMilli)}
                      {row.unit ? ` ${row.unit}` : ""}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      {row.unitCostCents === null ? null : <Money cents={row.unitCostCents} />}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Money cents={row.valueCents} />
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-b border-rule-strong font-semibold">
                  <td className="py-2.5 pr-3" colSpan={4}>
                    Total inventory
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <Money cents={r.totalCents} />
                  </td>
                </tr>
                {r.accounts.map((a) => (
                  <tr key={a.id} className="text-ink-muted">
                    <td className="py-2 pr-3" colSpan={4}>
                      <Link
                        href={`${base}/accounts/${a.id}?to=${asOf}`}
                        className="hover:underline"
                      >
                        {a.name}
                      </Link>{" "}
                      on the Balance Sheet
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Money cents={a.ledgerCents} />
                    </td>
                  </tr>
                ))}
              </tfoot>
            </table>
          </div>
        )}
        {r.rows.length > 0 && !tied ? (
          <p role="alert" className="max-w-prose rounded-xl bg-negative-soft px-4 py-3 text-sm">
            The inventory accounts differ from the stock by{" "}
            <Money cents={r.ledgerCents - r.totalCents} />. Something other than items posted to
            them; check their registers.
          </p>
        ) : null}
        <p className="max-w-prose text-[0.8125rem] text-ink-muted">
          Each item&apos;s quantity and value after its last movement on or before the date. The
          total equals the inventory accounts on the Balance Sheet for the same date, on cash or
          accrual basis.
        </p>
      </div>
    </>
  );
}

export default function Page(props: PageProps<"/books/[bookId]/reports/inventory-valuation">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
