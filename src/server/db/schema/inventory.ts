import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { MOVEMENT_KINDS } from "../../../lib/inventory";
import { items } from "./items";
import { accounts } from "./accounts";
import { users } from "./auth";
import { books } from "./books";
import { classes } from "./classes";
import { documentLines, documents } from "./documents";
import { journalEntries } from "./ledger";
import { inList } from "./sql-helpers";

/**
 * An inventory adjustment: a count, shrinkage, damage or a change in value,
 * against an account you pick, or opening stock against Opening Balance
 * Equity. Its entry (kind `inventory`) is kept by the app from its lines'
 * costs. Voiding reverses that entry on the adjustment's own date.
 */
export const INVENTORY_ADJUSTMENT_KINDS = ["quantity", "value", "opening"] as const;
export type InventoryAdjustmentKind = (typeof INVENTORY_ADJUSTMENT_KINDS)[number];

export const inventoryAdjustments = pgTable(
  "inventory_adjustments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    adjustmentDate: date("adjustment_date", { mode: "string" }).notNull(),
    /** Shrinkage, damage or another expense; Opening Balance Equity for opening stock. */
    accountId: uuid("account_id").notNull(),
    memo: text("memo"),
    /** The entry it posted; null while its value is zero. */
    entryId: uuid("entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("inventory_adjustments_book_id_id_key").on(t.bookId, t.id),
    foreignKey({
      name: "inventory_adjustments_account_fk",
      columns: [t.bookId, t.accountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    foreignKey({
      name: "inventory_adjustments_entry_fk",
      columns: [t.bookId, t.entryId],
      foreignColumns: [journalEntries.bookId, journalEntries.id],
    }),
    index("inventory_adjustments_book_date_idx").on(t.bookId, t.adjustmentDate),
    check("inventory_adjustments_kind_check", inList(t.kind, INVENTORY_ADJUSTMENT_KINDS)),
  ],
);

/**
 * One item on an adjustment. `quantity_milli` is the change (negative for
 * shrinkage); zero for a value-only change. `value_cents` is the value the
 * line adds or takes (a write-down is negative): set for opening stock, value
 * changes and units found at a cost you gave, and null when the method prices
 * it (units taken out, or found at the current cost).
 */
export const inventoryAdjustmentLines = pgTable(
  "inventory_adjustment_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id").notNull(),
    adjustmentId: uuid("adjustment_id").notNull(),
    lineNumber: integer("line_number").notNull(),
    itemId: uuid("item_id").notNull(),
    quantityMilli: bigint("quantity_milli", { mode: "number" }).notNull(),
    valueCents: bigint("value_cents", { mode: "number" }),
  },
  (t) => [
    unique("inventory_adjustment_lines_line_key").on(t.adjustmentId, t.lineNumber),
    foreignKey({
      name: "inventory_adjustment_lines_adjustment_fk",
      columns: [t.bookId, t.adjustmentId],
      foreignColumns: [inventoryAdjustments.bookId, inventoryAdjustments.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "inventory_adjustment_lines_item_fk",
      columns: [t.bookId, t.itemId],
      foreignColumns: [items.bookId, items.id],
    }),
    check(
      "inventory_adjustment_lines_something",
      sql`${t.quantityMilli} <> 0 or coalesce(${t.valueCents}, 0) <> 0`,
    ),
  ],
);

/**
 * The stock ledger: every receipt, issue and adjustment of an inventory item,
 * with what it cost. Quantities are thousandths and signed (in is positive);
 * `cost_cents` is signed the same way. Rows come from their source (a bill or
 * invoice line, or an adjustment line) and are rebuilt when it changes. Costs,
 * `position` (replay order within the item) and the running quantity and value
 * are what the costing replay last gave (src/lib/inventory.ts), and the
 * database checks they add up. `entry_id` is the journal entry that posts the
 * value: the bill's own entry, an invoice's cost of goods sold entry, or the
 * adjustment's entry, and the database checks it posts exactly these costs to
 * `asset_account_id`.
 */
export const stockMovements = pgTable(
  "stock_movements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    itemId: uuid("item_id").notNull(),
    kind: text("kind").notNull(),
    movementDate: date("movement_date", { mode: "string" }).notNull(),
    quantityMilli: bigint("quantity_milli", { mode: "number" }).notNull(),
    costCents: bigint("cost_cents", { mode: "number" }).notNull().default(0),
    /** fixed: the source sets the cost (a bill line, opening stock). method: FIFO or average does. */
    costSource: text("cost_source").notNull(),
    position: integer("position").notNull().default(0),
    quantityAfterMilli: bigint("quantity_after_milli", { mode: "number" }).notNull().default(0),
    valueAfterCents: bigint("value_after_cents", { mode: "number" }).notNull().default(0),
    documentId: uuid("document_id"),
    documentLineId: uuid("document_line_id").references(() => documentLines.id, {
      onDelete: "cascade",
    }),
    adjustmentId: uuid("adjustment_id"),
    adjustmentLineId: uuid("adjustment_line_id").references(() => inventoryAdjustmentLines.id, {
      onDelete: "cascade",
    }),
    /** When the source was first saved: breaks ties between movements on the same day. */
    sourceCreatedAt: timestamp("source_created_at", { withTimezone: true }).notNull(),
    lineNumber: integer("line_number").notNull(),
    entryId: uuid("entry_id"),
    assetAccountId: uuid("asset_account_id").notNull(),
    /** Cost of goods sold for a sale, the adjustment's account, or Opening Balance Equity. */
    offsetAccountId: uuid("offset_account_id"),
    classId: uuid("class_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "stock_movements_item_fk",
      columns: [t.bookId, t.itemId],
      foreignColumns: [items.bookId, items.id],
    }),
    foreignKey({
      name: "stock_movements_document_fk",
      columns: [t.bookId, t.documentId],
      foreignColumns: [documents.bookId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "stock_movements_adjustment_fk",
      columns: [t.bookId, t.adjustmentId],
      foreignColumns: [inventoryAdjustments.bookId, inventoryAdjustments.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "stock_movements_entry_fk",
      columns: [t.bookId, t.entryId],
      foreignColumns: [journalEntries.bookId, journalEntries.id],
    }),
    foreignKey({
      name: "stock_movements_asset_account_fk",
      columns: [t.bookId, t.assetAccountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    foreignKey({
      name: "stock_movements_offset_account_fk",
      columns: [t.bookId, t.offsetAccountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    foreignKey({
      name: "stock_movements_class_fk",
      columns: [t.bookId, t.classId],
      foreignColumns: [classes.bookId, classes.id],
    }),
    index("stock_movements_item_idx").on(t.itemId, t.position),
    index("stock_movements_entry_idx")
      .on(t.entryId)
      .where(sql`${t.entryId} is not null`),
    index("stock_movements_document_idx")
      .on(t.documentId)
      .where(sql`${t.documentId} is not null`),
    index("stock_movements_adjustment_idx")
      .on(t.adjustmentId)
      .where(sql`${t.adjustmentId} is not null`),
    check("stock_movements_kind_check", inList(t.kind, MOVEMENT_KINDS)),
    check("stock_movements_cost_source_check", inList(t.costSource, ["fixed", "method"])),
    check(
      "stock_movements_source",
      sql`case ${t.kind}
        when 'purchase' then ${t.documentLineId} is not null and ${t.documentId} is not null and ${t.quantityMilli} > 0
        when 'sale' then ${t.documentLineId} is not null and ${t.documentId} is not null and ${t.quantityMilli} < 0
        when 'opening' then ${t.adjustmentLineId} is not null and ${t.adjustmentId} is not null and ${t.quantityMilli} > 0
        else ${t.adjustmentLineId} is not null and ${t.adjustmentId} is not null end`,
    ),
    check(
      "stock_movements_cost_sign",
      sql`case when ${t.quantityMilli} > 0 then ${t.costCents} >= 0
               when ${t.quantityMilli} < 0 then ${t.costCents} <= 0
               else true end`,
    ),
    check(
      "stock_movements_running_nonnegative",
      sql`${t.quantityAfterMilli} >= 0 and ${t.valueAfterCents} >= 0
        and (${t.quantityAfterMilli} > 0 or ${t.valueAfterCents} = 0)`,
    ),
  ],
);
