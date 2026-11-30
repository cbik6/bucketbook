import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { formatDay } from "@/lib/dates";
import { formatEntryNumber } from "@/lib/ledger-math";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { listAdjustments, listItems } from "@/server/inventory/service";
import { entryFormAccounts } from "@/server/ledger/page-data";
import { createAdjustmentAction } from "../actions";
import { VoidAdjustmentButton } from "../item-controls";
import { AdjustmentForm } from "./adjustment-form";

export const metadata: Metadata = { title: "Adjust inventory" };

const KIND_LABELS: Record<string, string> = {
  quantity: "Count or loss",
  value: "Change in value",
  opening: "Opening stock",
};

async function AdjustContent({ params, searchParams }: PageProps<"/books/[bookId]/items/adjust">) {
  await connection();
  const { bookId } = await params;
  const sp = await searchParams;
  const { book } = await loadBookForPage(bookId);
  const base = `/books/${book.id}`;
  const canEdit = book.role !== "viewer";
  const [items, adjustments, groups] = await Promise.all([
    listItems(getDb(), book.id),
    listAdjustments(getDb(), book.id),
    entryFormAccounts(book.id),
  ]);
  // The difference goes to an expense (or income or equity), never a balance sheet control account.
  const offsetGroups = groups.filter((g) => ["expense", "income", "equity"].includes(g.type));
  const stocked = items
    .filter((i) => i.type === "inventory" && !i.archivedAt)
    .map((i) => ({ id: i.id, name: i.name, unit: i.unit, onHandMilli: i.onHandMilli }));
  const asked = typeof sp.item === "string" ? sp.item : undefined;
  return (
    <>
      <PageHeader
        title="Adjust inventory"
        maxWidthClass="max-w-[64rem]"
        description="Record a count, shrinkage or damage, change what stock is worth, or add the stock you already had."
      />
      <div className="box-content flex max-w-[64rem] flex-col gap-10 px-5 pb-16 pt-6 lg:px-10">
        {sp.saved === "1" ? (
          <p role="status" className="rounded-xl bg-signal-soft px-4 py-3 text-sm">
            Posted. The adjustment is below, with its journal entry.
          </p>
        ) : null}
        {!canEdit ? null : stocked.length === 0 ? (
          <p className="max-w-prose text-sm text-ink-muted">
            There are no inventory items to adjust yet.{" "}
            <Link href={`${base}/items/new`} className="font-medium text-signal-ink underline">
              Add one
            </Link>
            .
          </p>
        ) : (
          <AdjustmentForm
            action={createAdjustmentAction.bind(null, book.id)}
            items={stocked}
            groups={offsetGroups}
            initialItemId={stocked.some((s) => s.id === asked) ? asked : undefined}
            cancelHref={`${base}/items`}
          />
        )}

        <section aria-labelledby="adjustments-heading" className="flex flex-col gap-3">
          <h2 id="adjustments-heading" className="text-base font-semibold">
            Adjustments
          </h2>
          {adjustments.length === 0 ? (
            <p className="text-sm text-ink-muted">None yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[44rem] text-sm">
                <thead>
                  <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                    <th scope="col" className="py-2 pr-3 font-medium">
                      Date
                    </th>
                    <th scope="col" className="py-2 pr-3 font-medium">
                      Kind
                    </th>
                    <th scope="col" className="py-2 pr-3 font-medium">
                      Items
                    </th>
                    <th scope="col" className="py-2 pr-3 font-medium">
                      Account
                    </th>
                    <th scope="col" className="py-2 pr-3 text-right font-medium">
                      Value
                    </th>
                    <th scope="col" className="py-2 pr-3 font-medium">
                      Entry
                    </th>
                    <th scope="col" className="py-2">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {adjustments.map((a) => (
                    <tr key={a.id} className="border-b border-rule">
                      <td className="tabular whitespace-nowrap py-2.5 pr-3 text-ink-muted">
                        {formatDay(a.date)}
                      </td>
                      <td className="py-2.5 pr-3">
                        {KIND_LABELS[a.kind] ?? a.kind}
                        {a.voided ? (
                          <span className="ml-2 rounded bg-sunken px-1.5 text-xs text-ink-muted">
                            Void
                          </span>
                        ) : null}
                        {a.memo ? <span className="block text-ink-muted">{a.memo}</span> : null}
                      </td>
                      <td className="py-2.5 pr-3">{a.itemNames.join(", ")}</td>
                      <td className="py-2.5 pr-3 text-ink-muted">{a.accountName}</td>
                      <td className="py-2.5 pr-3 text-right">
                        {a.voided ? null : <Money cents={a.valueCents} />}
                      </td>
                      <td className="py-2.5 pr-3">
                        {a.entryId && a.entryNumber ? (
                          <Link
                            href={`${base}/journal/${a.entryId}`}
                            className="text-signal-ink underline underline-offset-2"
                          >
                            {formatEntryNumber(a.entryNumber)}
                          </Link>
                        ) : null}
                      </td>
                      <td className="py-2.5 text-right">
                        {canEdit && !a.voided ? (
                          <VoidAdjustmentButton bookId={book.id} adjustmentId={a.id} />
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="max-w-prose text-[0.8125rem] text-ink-muted">
            Voiding an adjustment reverses its entry on its own date, as if it never happened, and
            recosts the sales after it.
          </p>
        </section>
      </div>
    </>
  );
}

export default function AdjustPage(props: PageProps<"/books/[bookId]/items/adjust">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <AdjustContent {...props} />
    </Suspense>
  );
}
