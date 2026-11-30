import Link from "next/link";
import { PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { Button } from "@/components/ui/button";
import { inputClass } from "@/components/ui/field";
import { formatDay, isIsoDate } from "@/lib/dates";
import { AGING_BUCKETS, type DocKind } from "@/lib/documents";
import type { BookWithRole } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import { serverToday } from "@/server/ledger/page-data";
import { agingReport } from "@/server/reports/receivables";
import { CsvButton, csvHref, one } from "./report-kit";

/**
 * A/R or A/P aging as of a date, by customer or vendor, then every open
 * document with its balance. Names link to that customer's documents, numbers
 * to the document, and the total ties to Receivable or Payable on the Balance
 * Sheet for the same date.
 */
export async function AgingReport({
  book,
  kind,
  sp,
}: {
  book: BookWithRole;
  kind: DocKind;
  sp: Record<string, string | string[] | undefined>;
}) {
  const requested = one(sp.asOf);
  const asOf = isIsoDate(requested) ? requested : serverToday();
  const r = await agingReport(getDb(), book.id, kind, asOf);
  const base = `/books/${book.id}`;
  const docs = kind === "invoice" ? "invoices" : "bills";
  const slug = kind === "invoice" ? "receivables" : "payables";
  const party = kind === "invoice" ? "Customer" : "Vendor";
  return (
    <>
      <PageHeader
        title={kind === "invoice" ? "A/R aging" : "A/P aging"}
        description={`As of ${formatDay(asOf, "long")}. ${
          kind === "invoice"
            ? "What customers owe, by days past the due date."
            : "What you owe vendors, by days past the due date."
        }`}
        actions={
          <>
            <CsvButton href={csvHref(book.id, `${slug}-aging`, { asOf })} label="Aging CSV" />
            <CsvButton
              href={csvHref(book.id, kind === "invoice" ? "open-invoices" : "unpaid-bills", {
                asOf,
              })}
              label={kind === "invoice" ? "Open invoices CSV" : "Unpaid bills CSV"}
            />
          </>
        }
      />
      <div className="flex flex-col gap-6 px-5 pb-16 pt-6 lg:px-10">
        <form className="flex flex-wrap items-end gap-2" action={`${base}/reports/${slug}`}>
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

        <div className="overflow-x-auto">
          <table className="w-full min-w-[44rem] max-w-[64rem] text-sm">
            <caption className="sr-only">Aging by {party.toLowerCase()}</caption>
            <thead>
              <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                <th scope="col" className="py-2 pr-3 font-medium">
                  {party}
                </th>
                {AGING_BUCKETS.map((b) => (
                  <th key={b.id} scope="col" className="py-2 pr-3 text-right font-medium">
                    {b.label}
                  </th>
                ))}
                <th scope="col" className="py-2 text-right font-medium">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {r.rows.length === 0 ? (
                <tr>
                  <td colSpan={AGING_BUCKETS.length + 2} className="py-6 text-ink-muted">
                    Nothing open on this date.
                  </td>
                </tr>
              ) : null}
              {r.rows.map((row) => (
                <tr key={row.payeeId} className="border-b border-rule hover:bg-sunken/70">
                  <td className="py-2 pr-3">
                    <Link
                      href={`${base}/${docs}?payee=${row.payeeId}&status=unpaid`}
                      className="hover:underline"
                    >
                      {row.payeeName}
                    </Link>
                  </td>
                  {AGING_BUCKETS.map((b) => (
                    <td key={b.id} className="whitespace-nowrap py-2 pr-3 text-right">
                      <Money cents={row.buckets[b.id]} blankZero />
                    </td>
                  ))}
                  <td className="whitespace-nowrap py-2 text-right font-medium">
                    <Money cents={row.totalCents} />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-b border-rule-strong font-semibold">
                <td className="py-2.5 pr-3">Total</td>
                {AGING_BUCKETS.map((b) => (
                  <td key={b.id} className="whitespace-nowrap py-2.5 pr-3 text-right">
                    <Money cents={r.totals[b.id]} />
                  </td>
                ))}
                <td className="whitespace-nowrap py-2.5 text-right">
                  <Money cents={r.totalCents} />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        <section aria-labelledby="open-heading" className="flex flex-col gap-3">
          <h2 id="open-heading" className="text-base font-semibold">
            {kind === "invoice" ? "Open invoices" : "Unpaid bills"}
          </h2>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] max-w-[64rem] text-sm">
              <thead>
                <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Number
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    {party}
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Date
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Due
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Days late
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Total
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Open
                  </th>
                </tr>
              </thead>
              <tbody>
                {r.items.map((i) => (
                  <tr key={i.id} className="border-b border-rule hover:bg-sunken/70">
                    <td className="py-2 pr-3">
                      <Link
                        href={`${base}/${docs}/${i.id}`}
                        className="font-medium hover:underline"
                      >
                        {i.number}
                      </Link>
                    </td>
                    <td className="py-2 pr-3">{i.payeeName}</td>
                    <td className="tabular whitespace-nowrap py-2 pr-3 text-ink-muted">
                      {formatDay(i.issueDate)}
                    </td>
                    <td className="tabular whitespace-nowrap py-2 pr-3 text-ink-muted">
                      {formatDay(i.dueDate)}
                    </td>
                    <td
                      className={`tabular py-2 pr-3 text-right ${i.daysLate > 0 ? "text-negative" : "text-ink-muted"}`}
                    >
                      {i.daysLate > 0 ? i.daysLate : "Not due"}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Money cents={i.totalCents} />
                    </td>
                    <td className="py-2 text-right font-medium">
                      <Money cents={i.openCents} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[0.8125rem] text-ink-muted">
            The total matches{" "}
            <Link
              href={`${base}/reports/balance-sheet?asOf=${asOf}&basis=accrual`}
              className="underline"
            >
              {kind === "invoice" ? "Accounts Receivable" : "Accounts Payable"} on the Balance Sheet
            </Link>{" "}
            for the same date, unless entries were posted to it by hand.
          </p>
        </section>
      </div>
    </>
  );
}
