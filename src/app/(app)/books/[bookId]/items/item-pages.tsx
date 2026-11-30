import { notFound } from "next/navigation";
import { PageHeader } from "@/components/app-shell";
import { formatCents } from "@/lib/money";
import { listAccounts } from "@/server/accounts/service";
import type { BookWithRole } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import { getItemDetail } from "@/server/inventory/service";
import { entryFormAccounts } from "@/server/ledger/page-data";
import { contactChoices } from "@/server/payees/service";
import { saveItemAction } from "./actions";
import { ItemForm, type ItemFormInitial } from "./item-form";

const centsText = (c: number | null) =>
  c === null ? "" : formatCents(c, { showSymbol: false }).replace(/,/g, "");

/** New item, or editing one. */
export async function ItemFormPage({ book, itemId }: { book: BookWithRole; itemId?: string }) {
  const detail = itemId ? await getItemDetail(getDb(), book.id, itemId) : null;
  if (itemId && !detail) notFound();
  const item = detail?.item;
  const keep = [item?.incomeAccountId, item?.expenseAccountId, item?.inventoryAccountId].filter(
    (v): v is string => Boolean(v),
  );
  const [groups, rows, parties] = await Promise.all([
    entryFormAccounts(book.id, keep),
    listAccounts(getDb(), book.id),
    contactChoices(getDb(), book.id, "vendor"),
  ]);
  // Receivable and Payable are kept by invoices and bills themselves.
  const control = new Set(
    rows
      .filter((r) => r.systemRole === "accounts_receivable" || r.systemRole === "accounts_payable")
      .map((r) => r.id),
  );
  const cleaned = groups
    .map((g) => ({ ...g, options: g.options.filter((o) => !control.has(o.id)) }))
    .filter((g) => g.options.length > 0);
  const vendors = parties
    .filter((p) => (p.flagged && !p.archived) || p.id === item?.preferredVendorId)
    .map((p) => ({ id: p.id, name: p.name }));
  const roleId = (role: string) => rows.find((r) => r.systemRole === role)?.id ?? null;
  const base = `/books/${book.id}/items`;
  const initial: ItemFormInitial = item
    ? {
        name: item.name,
        sku: item.sku ?? "",
        description: item.description ?? "",
        type: item.type as ItemFormInitial["type"],
        unit: item.unit ?? "",
        salePrice: centsText(item.salePriceCents),
        purchaseCost: centsText(item.purchaseCostCents),
        incomeAccountId: item.incomeAccountId ?? "",
        expenseAccountId: item.expenseAccountId ?? "",
        inventoryAccountId: item.inventoryAccountId ?? "",
        preferredVendorId: item.preferredVendorId ?? "",
      }
    : {
        name: "",
        sku: "",
        description: "",
        type: "inventory",
        unit: "",
        salePrice: "",
        purchaseCost: "",
        incomeAccountId: rows.find((r) => r.type === "income" && r.name === "Sales")?.id ?? "",
        expenseAccountId: roleId("cost_of_goods_sold") ?? "",
        inventoryAccountId: roleId("inventory_asset") ?? "",
        preferredVendorId: "",
      };
  return (
    <>
      <PageHeader title={item ? `Edit ${item.name}` : "New item"} maxWidthClass="max-w-[64rem]" />
      <div className="box-content max-w-[64rem] px-5 pb-16 pt-6 lg:px-10">
        <ItemForm
          action={saveItemAction.bind(null, book.id, item?.id ?? null)}
          initial={initial}
          groups={cleaned}
          vendors={vendors}
          defaults={{ cogs: roleId("cost_of_goods_sold"), inventory: roleId("inventory_asset") }}
          lockedType={Boolean(detail && detail.movements.length > 0)}
          cancelHref={item ? `${base}/${item.id}` : base}
        />
      </div>
    </>
  );
}
