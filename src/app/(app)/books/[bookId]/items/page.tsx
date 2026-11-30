import { PackagePlus, Plus } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { ButtonLink } from "@/components/ui/button";
import { formatQuantity } from "@/lib/documents";
import { ITEM_TYPE_LABELS, type ItemType } from "@/lib/inventory";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { listItems } from "@/server/inventory/service";

export const metadata: Metadata = { title: "Items" };

async function ItemsContent({ params, searchParams }: PageProps<"/books/[bookId]/items">) {
  await connection();
  const { bookId } = await params;
  const sp = await searchParams;
  const { book } = await loadBookForPage(bookId);
  const base = `/books/${book.id}`;
  const showArchived = sp.show === "archived";
  const all = await listItems(getDb(), book.id);
  const rows = all.filter((r) => Boolean(r.archivedAt) === showArchived);
  const archivedCount = all.filter((r) => r.archivedAt).length;
  const canEdit = book.role !== "viewer";
  const stocked = all.some((r) => r.type === "inventory");
  const totalValue = rows.reduce((n, r) => n + r.valueCents, 0);
  return (
    <>
      <PageHeader
        title="Items"
        maxWidthClass="max-w-[64rem]"
        description="The products and services you buy and sell. Pick one on an invoice or bill line to fill in its description, price and account. Inventory items also count what's on hand."
        actions={
          canEdit ? (
            <>
              {stocked ? (
                <ButtonLink href={`${base}/items/adjust`} variant="secondary">
                  <PackagePlus size={15} aria-hidden />
                  Adjust inventory
                </ButtonLink>
              ) : null}
              <ButtonLink href={`${base}/items/new`} variant="primary">
                <Plus size={16} aria-hidden />
                New item
              </ButtonLink>
            </>
          ) : null
        }
      />
      <div className="box-content flex max-w-[64rem] flex-col gap-5 px-5 pb-16 pt-6 lg:px-10">
        <nav aria-label="Show" className="flex flex-wrap gap-1">
          {[
            { id: "active", label: "Active", href: `${base}/items` },
            ...(archivedCount
              ? [{ id: "archived", label: "Archived", href: `${base}/items?show=archived` }]
              : []),
          ].map((f) => {
            const current = (f.id === "archived") === showArchived;
            return (
              <Link
                key={f.id}
                href={f.href}
                aria-current={current ? "page" : undefined}
                className={`rounded-full px-3 py-1 text-sm transition-colors duration-150 ${
                  current
                    ? "bg-signal text-on-signal"
                    : "text-ink-muted hover:bg-sunken hover:text-ink"
                }`}
              >
                {f.label}
              </Link>
            );
          })}
        </nav>
        {rows.length === 0 ? (
          <p className="max-w-prose py-6 text-ink-muted">
            {showArchived
              ? "No archived items."
              : canEdit
                ? "No items yet. Add the things you sell or buy often, and invoices and bills fill themselves in. Inventory items keep count of what's on hand and what it cost."
                : "No items yet."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[44rem] text-sm">
              <thead>
                <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Item
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    SKU
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Type
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Price
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    On hand
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Value
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-b border-rule hover:bg-sunken/70">
                    <td className="py-2.5 pr-3">
                      <Link href={`${base}/items/${r.id}`} className="font-medium hover:underline">
                        {r.name}
                      </Link>
                      {r.description ? (
                        <span className="block max-w-[28rem] truncate text-[0.8125rem] text-ink-muted">
                          {r.description}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2.5 pr-3 text-ink-muted">{r.sku}</td>
                    <td className="py-2.5 pr-3 text-ink-muted">
                      {ITEM_TYPE_LABELS[r.type as ItemType]}
                    </td>
                    <td className="py-2.5 pr-3 text-right">
                      {r.salePriceCents === null ? null : <Money cents={r.salePriceCents} />}
                    </td>
                    <td className="tabular py-2.5 pr-3 text-right">
                      {r.type === "inventory"
                        ? `${formatQuantity(r.onHandMilli)}${r.unit ? ` ${r.unit}` : ""}`
                        : null}
                    </td>
                    <td className="py-2.5 text-right">
                      {r.type === "inventory" ? <Money cents={r.valueCents} /> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
              {stocked && !showArchived ? (
                <tfoot>
                  <tr className="font-semibold">
                    <td className="py-2.5 pr-3" colSpan={5}>
                      Inventory value
                    </td>
                    <td className="py-2.5 text-right">
                      <Money cents={totalValue} />
                    </td>
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        )}
        <p className="max-w-prose text-[0.8125rem] text-ink-muted">
          Inventory is costed{" "}
          {book.inventoryMethod === "average"
            ? "at the average cost, updated with each purchase"
            : "first in, first out (FIFO)"}{" "}
          (
          <Link href={`${base}/settings#inventory-heading`} className="underline">
            Book settings
          </Link>
          ). See also the{" "}
          <Link href={`${base}/reports/inventory-valuation`} className="underline">
            inventory valuation
          </Link>{" "}
          and{" "}
          <Link href={`${base}/reports/sales-by-item`} className="underline">
            sales by item
          </Link>{" "}
          reports.
        </p>
      </div>
    </>
  );
}

export default function ItemsPage(props: PageProps<"/books/[bookId]/items">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <ItemsContent {...props} />
    </Suspense>
  );
}
