import { Pencil } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { ButtonLink } from "@/components/ui/button";
import { formatDay } from "@/lib/dates";
import { formatQuantity } from "@/lib/documents";
import {
  ITEM_TYPE_LABELS,
  type ItemType,
  MOVEMENT_LABELS,
  type MovementKind,
  unitCostCents,
} from "@/lib/inventory";
import { formatEntryNumber } from "@/lib/ledger-math";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { getItemDetail } from "@/server/inventory/service";
import { ArchiveItemButton } from "../item-controls";

export const metadata: Metadata = { title: "Item" };

async function ItemContent({ params, searchParams }: PageProps<"/books/[bookId]/items/[itemId]">) {
  await connection();
  const { bookId, itemId } = await params;
  const sp = await searchParams;
  const { book } = await loadBookForPage(bookId);
  const detail = await getItemDetail(getDb(), book.id, itemId);
  if (!detail) notFound();
  const { item, movements, accountNames, vendor } = detail;
  const base = `/books/${book.id}`;
  const canEdit = book.role !== "viewer";
  const inventory = item.type === "inventory";
  const last = movements.at(-1);
  const onHand = last?.quantityAfterMilli ?? 0;
  const value = last?.valueAfterCents ?? 0;
  const unit = item.unit ? ` ${item.unit}` : "";
  const qty = (milli: number) => `${formatQuantity(milli)}${unit}`;
  const account = (id: string | null) =>
    id ? (
      <Link href={`${base}/accounts/${id}`} className="hover:underline">
        {accountNames.get(id) ?? "An account"}
      </Link>
    ) : (
      <span className="text-ink-muted">Picked on each line</span>
    );
  return (
    <>
      <PageHeader
        title={item.name}
        maxWidthClass="max-w-[64rem]"
        description={
          <>
            {ITEM_TYPE_LABELS[item.type as ItemType]}
            {item.sku ? ` · ${item.sku}` : ""}
            {item.archivedAt ? (
              <span className="ml-2 rounded bg-sunken px-1.5 text-xs text-ink-muted">Archived</span>
            ) : null}
          </>
        }
        actions={
          canEdit ? (
            <>
              <ArchiveItemButton
                bookId={book.id}
                itemId={item.id}
                archived={Boolean(item.archivedAt)}
              />
              <ButtonLink href={`${base}/items/${item.id}/edit`} variant="secondary">
                <Pencil size={15} aria-hidden />
                Edit
              </ButtonLink>
            </>
          ) : null
        }
      />
      <div className="box-content flex max-w-[64rem] flex-col gap-8 px-5 pb-16 pt-6 lg:px-10">
        {sp.saved === "1" ? (
          <p role="status" className="rounded-xl bg-signal-soft px-4 py-3 text-sm">
            Saved. Pick it on an invoice or bill line to fill the line in.
          </p>
        ) : null}
        {item.description ? (
          <p className="max-w-prose whitespace-pre-line text-sm">{item.description}</p>
        ) : null}

        <dl className="grid grid-cols-2 gap-x-8 gap-y-3 text-sm sm:grid-cols-4">
          {inventory ? (
            <>
              <div>
                <dt className="text-ink-muted">On hand</dt>
                <dd className="tabular text-base font-semibold">{qty(onHand)}</dd>
              </div>
              <div>
                <dt className="text-ink-muted">Value</dt>
                <dd className="text-base font-semibold">
                  <Money cents={value} />
                </dd>
              </div>
              <div>
                <dt className="text-ink-muted">Unit cost</dt>
                <dd>
                  {onHand > 0 ? (
                    <Money cents={unitCostCents(value, onHand)!} />
                  ) : (
                    <span className="text-ink-muted">Nothing on hand</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-ink-muted">Costed by</dt>
                <dd>{book.inventoryMethod === "average" ? "Average cost" : "FIFO"}</dd>
              </div>
            </>
          ) : null}
          <div>
            <dt className="text-ink-muted">Sale price</dt>
            <dd>
              {item.salePriceCents === null ? (
                <span className="text-ink-muted">None</span>
              ) : (
                <Money cents={item.salePriceCents} />
              )}
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">Income account</dt>
            <dd>{account(item.incomeAccountId)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Cost</dt>
            <dd>
              {item.purchaseCostCents === null ? (
                <span className="text-ink-muted">None</span>
              ) : (
                <Money cents={item.purchaseCostCents} />
              )}
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">
              {inventory ? "Cost of goods sold" : "Expense account"}
            </dt>
            <dd>{account(item.expenseAccountId)}</dd>
          </div>
          {inventory ? (
            <div>
              <dt className="text-ink-muted">Inventory account</dt>
              <dd>{account(item.inventoryAccountId)}</dd>
            </div>
          ) : null}
          {vendor ? (
            <div>
              <dt className="text-ink-muted">Preferred vendor</dt>
              <dd>
                <Link
                  href={`${base}/bills?payee=${vendor.id}&status=all`}
                  className="hover:underline"
                >
                  {vendor.name}
                </Link>
              </dd>
            </div>
          ) : null}
        </dl>

        {inventory ? (
          <section aria-labelledby="movements-heading" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-baseline justify-between gap-3">
              <h2 id="movements-heading" className="text-base font-semibold">
                Stock movements
              </h2>
              {canEdit && !item.archivedAt ? (
                <Link
                  href={`${base}/items/adjust?item=${item.id}`}
                  className="text-sm font-medium text-signal-ink underline"
                >
                  Adjust this item
                </Link>
              ) : null}
            </div>
            {movements.length === 0 ? (
              <p className="max-w-prose text-sm text-ink-muted">
                No stock yet. Enter a bill with this item, or add opening stock with an inventory
                adjustment.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[46rem] text-sm">
                  <thead>
                    <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                      <th scope="col" className="py-2 pr-3 font-medium">
                        Date
                      </th>
                      <th scope="col" className="py-2 pr-3 font-medium">
                        What
                      </th>
                      <th scope="col" className="py-2 pr-3 text-right font-medium">
                        Quantity
                      </th>
                      <th scope="col" className="py-2 pr-3 text-right font-medium">
                        Cost
                      </th>
                      <th scope="col" className="py-2 pr-3 text-right font-medium">
                        On hand
                      </th>
                      <th scope="col" className="py-2 pr-3 text-right font-medium">
                        Value
                      </th>
                      <th scope="col" className="py-2 font-medium">
                        Entry
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {movements.map((m) => (
                      <tr key={m.id} className="border-b border-rule hover:bg-sunken/70">
                        <td className="tabular whitespace-nowrap py-2.5 pr-3 text-ink-muted">
                          {formatDay(m.date)}
                        </td>
                        <td className="py-2.5 pr-3">
                          {MOVEMENT_LABELS[m.kind as MovementKind]}
                          {m.document ? (
                            <>
                              {" "}
                              <Link
                                href={`${base}/${m.document.kind === "invoice" ? "invoices" : "bills"}/${m.document.id}`}
                                className="font-medium text-signal-ink underline underline-offset-2"
                              >
                                {m.document.number}
                              </Link>
                              <span className="text-ink-muted">, {m.document.payee}</span>
                            </>
                          ) : m.adjustment?.memo ? (
                            <span className="text-ink-muted">: {m.adjustment.memo}</span>
                          ) : null}
                        </td>
                        <td className="tabular py-2.5 pr-3 text-right">
                          {m.quantityMilli === 0
                            ? ""
                            : `${m.quantityMilli > 0 ? "+" : ""}${formatQuantity(m.quantityMilli)}`}
                        </td>
                        <td className="py-2.5 pr-3 text-right">
                          <Money cents={m.costCents} />
                        </td>
                        <td className="tabular py-2.5 pr-3 text-right">
                          {formatQuantity(m.quantityAfterMilli)}
                        </td>
                        <td className="py-2.5 pr-3 text-right">
                          <Money cents={m.valueAfterCents} />
                        </td>
                        <td className="py-2.5">
                          {m.entry ? (
                            <Link
                              href={`${base}/journal/${m.entry.id}`}
                              className="text-signal-ink underline underline-offset-2"
                            >
                              {formatEntryNumber(m.entry.entryNumber)}
                            </Link>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="max-w-prose text-[0.8125rem] text-ink-muted">
              Purchases come in at what the bill says. Sales and units taken out are costed{" "}
              {book.inventoryMethod === "average"
                ? "at the average cost of what was on hand"
                : "from the oldest stock first"}
              . Anything entered or changed with an earlier date recosts the sales after it, and
              their entries get a new version.
            </p>
          </section>
        ) : null}
      </div>
    </>
  );
}

export default function ItemPage(props: PageProps<"/books/[bookId]/items/[itemId]">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <ItemContent {...props} />
    </Suspense>
  );
}
