import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { ITEM_TYPES } from "../../../lib/inventory";
import { accounts } from "./accounts";
import { books } from "./books";
import { payees } from "./payees";
import { inList } from "./sql-helpers";

/**
 * Products and services you buy or sell. Picking one on an invoice or bill
 * line fills in its description, price and account.
 *
 * inventory: stock you count. Bills add it at cost to the inventory asset
 * account, and invoices take it out to cost of goods sold at the cost the
 * book's method (FIFO or average) gives.
 * non_inventory: things you buy or sell without counting them.
 * service: work you do or pay for.
 */
export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** Your own code for it; optional, unique in the book ignoring case. */
    sku: text("sku"),
    /** Filled in as the line description on invoices and bills. */
    description: text("description"),
    type: text("type").notNull(),
    /** Each, box, hour, lb: shown next to quantities. */
    unit: text("unit"),
    salePriceCents: bigint("sale_price_cents", { mode: "number" }),
    purchaseCostCents: bigint("purchase_cost_cents", { mode: "number" }),
    /** Credited on invoices. */
    incomeAccountId: uuid("income_account_id"),
    /**
     * Debited on bills for non-inventory items and services; for inventory
     * items, the cost of goods sold account its sales post to.
     */
    expenseAccountId: uuid("expense_account_id"),
    /** Inventory items only: where their value sits until they sell. */
    inventoryAccountId: uuid("inventory_account_id"),
    preferredVendorId: uuid("preferred_vendor_id").references(() => payees.id, {
      onDelete: "set null",
    }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique("items_book_id_id_key").on(t.bookId, t.id),
    uniqueIndex("items_book_name_key").on(t.bookId, sql`lower(${t.name})`),
    uniqueIndex("items_book_sku_key")
      .on(t.bookId, sql`lower(${t.sku})`)
      .where(sql`${t.sku} is not null`),
    foreignKey({
      name: "items_income_account_fk",
      columns: [t.bookId, t.incomeAccountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    foreignKey({
      name: "items_expense_account_fk",
      columns: [t.bookId, t.expenseAccountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    foreignKey({
      name: "items_inventory_account_fk",
      columns: [t.bookId, t.inventoryAccountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    check("items_type_check", inList(t.type, ITEM_TYPES)),
    check("items_name_not_blank", sql`length(trim(${t.name})) > 0`),
    check("items_sku_not_blank", sql`${t.sku} is null or length(trim(${t.sku})) > 0`),
    check(
      "items_inventory_accounts",
      sql`(${t.type} = 'inventory') = (${t.inventoryAccountId} is not null)
        and (${t.type} <> 'inventory' or ${t.expenseAccountId} is not null)`,
    ),
    check(
      "items_prices_nonnegative",
      sql`coalesce(${t.salePriceCents}, 0) >= 0 and coalesce(${t.purchaseCostCents}, 0) >= 0`,
    ),
  ],
);
