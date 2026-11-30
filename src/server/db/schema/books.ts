import { sql } from "drizzle-orm";
import {
  boolean,
  char,
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { BOOK_ROLES, BOOK_TEMPLATES, REPORT_BASES } from "../../../lib/account-types";
import { INVENTORY_METHODS } from "../../../lib/inventory";
import { users } from "./auth";
import { inList } from "./sql-helpers";

/** A book is one entity with its own chart of accounts (Personal, an LLC, and so on). */
export const books = pgTable(
  "books",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Which starter chart of accounts it was created from. Informational only. */
    template: text("template").notNull(),
    /** Bank data before this date is ignored; opening balances are as of this date. */
    startDate: date("start_date", { mode: "string" }).notNull(),
    currencyCode: char("currency_code", { length: 3 }).notNull().default("USD"),
    /**
     * When false, accounts with sub-accounts are headings only: new entries,
     * rules and review choices must use one of the sub-accounts.
     */
    postToParents: boolean("post_to_parents").notNull().default(true),
    /**
     * How often its bank connections sync: every 24, 12, 6 or 4 hours, or 0 for
     * only when someone presses Sync now (see src/lib/bank-sync.ts).
     */
    bankSyncEveryHours: integer("bank_sync_every_hours").notNull().default(24),
    /** The first sync of the day, in the server's time zone. */
    bankSyncHour: integer("bank_sync_hour").notNull().default(6),
    /** Whether lines can be tagged with a class (Setup, Classes). Off hides it all. */
    classTracking: boolean("class_tracking").notNull().default(false),
    /** Point out income and expense lines left without a class. */
    classWarnUnclassified: boolean("class_warn_unclassified").notNull().default(false),
    /** Shows Invoices, Bills, Customers and Vendors. On for new business books. */
    invoicesEnabled: boolean("invoices_enabled").notNull().default(false),
    /** The basis reports open on: accrual (the ledger as posted) or cash. */
    reportBasis: text("report_basis").notNull().default("accrual"),
    /** Put before invoice numbers: INV- makes INV-1001. */
    invoicePrefix: text("invoice_prefix").notNull().default("INV-"),
    /** The number the next new invoice gets, unless you type your own. */
    invoiceNextNumber: integer("invoice_next_number").notNull().default(1001),
    /** The number the next bill gets when you don't type the vendor's. */
    billNextNumber: integer("bill_next_number").notNull().default(1),
    /** Payment terms for new invoices and bills, in days (0 is due on receipt). */
    defaultTermsDays: integer("default_terms_days").notNull().default(30),
    /** The sender block on printed invoices: address, email, phone. */
    senderDetails: text("sender_details"),
    /**
     * How inventory items are costed when they sell: fifo or average (moving
     * average). It can change only while the book has no stock movements.
     */
    inventoryMethod: text("inventory_method").notNull().default("fifo"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check("books_template_check", inList(t.template, BOOK_TEMPLATES)),
    check("books_currency_code_check", sql`${t.currencyCode} ~ '^[A-Z]{3}$'`),
    check("books_name_not_blank", sql`length(trim(${t.name})) > 0`),
    check("books_bank_sync_every_hours_check", sql`${t.bankSyncEveryHours} in (0, 4, 6, 12, 24)`),
    check("books_bank_sync_hour_check", sql`${t.bankSyncHour} between 0 and 23`),
    check("books_report_basis_check", inList(t.reportBasis, REPORT_BASES)),
    check("books_invoice_next_number_positive", sql`${t.invoiceNextNumber} >= 1`),
    check("books_bill_next_number_positive", sql`${t.billNextNumber} >= 1`),
    check("books_default_terms_days_check", sql`${t.defaultTermsDays} between 0 and 365`),
    check("books_invoice_prefix_length", sql`length(${t.invoicePrefix}) <= 20`),
    check("books_inventory_method_check", inList(t.inventoryMethod, INVENTORY_METHODS)),
  ],
);

/** Who can use which book. Single user today; roles are ready for sharing later. */
export const bookMembers = pgTable(
  "book_members",
  {
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.bookId, t.userId] }),
    index("book_members_user_id_idx").on(t.userId),
    check("book_members_role_check", inList(t.role, BOOK_ROLES)),
  ],
);
