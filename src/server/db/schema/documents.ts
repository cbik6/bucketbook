import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { accounts } from "./accounts";
import { users } from "./auth";
import { books } from "./books";
import { classes } from "./classes";
import { items } from "./items";
import { journalEntries } from "./ledger";
import { payees } from "./payees";
import { inList } from "./sql-helpers";

/**
 * invoice: you bill a customer; it posts Accounts Receivable against income.
 * bill: a vendor bills you; it posts expenses against Accounts Payable.
 * They are mirror images, so they share one table, one set of lines and one
 * payment path (see docs/decisions.md).
 */
export const DOCUMENT_KINDS = ["invoice", "bill"] as const;
export type DocumentKind = (typeof DOCUMENT_KINDS)[number];

/**
 * draft: saved, posts nothing. open: posted, nothing paid. partial: some paid.
 * paid: fully paid. void: reversed; it stays for the record.
 */
export const DOCUMENT_STATUSES = ["draft", "open", "partial", "paid", "void"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

/** received: money in on invoices. made: money out on bills. */
export const PAYMENT_KINDS = ["received", "made"] as const;
export type PaymentKind = (typeof PAYMENT_KINDS)[number];

/**
 * An invoice or a bill. Totals are integer cents. A document that isn't a
 * draft points at the journal entry it posted; editing it saves a new version
 * of that entry, and voiding it reverses the entry. `paid_cents` is the sum of
 * its payments that aren't voided, kept in step by the app and checked by the
 * database at commit.
 */
export const documents = pgTable(
  "documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** INV-1001 for invoices; for bills, the vendor's own number when you have it. */
    number: text("number").notNull(),
    /** The customer (invoices) or vendor (bills). */
    payeeId: uuid("payee_id").notNull(),
    issueDate: date("issue_date", { mode: "string" }).notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    /** Payment terms in days, as chosen; null when the due date was typed instead. */
    termsDays: integer("terms_days"),
    status: text("status").notNull().default("draft"),
    memo: text("memo"),
    totalCents: bigint("total_cents", { mode: "number" }).notNull().default(0),
    paidCents: bigint("paid_cents", { mode: "number" }).notNull().default(0),
    /** The entry this document posted. Null while it is a draft. */
    entryId: uuid("entry_id"),
    /**
     * Invoices with inventory items: the entry posting their cost of goods
     * sold (kind `inventory`), kept by the app from the stock ledger.
     */
    inventoryEntryId: uuid("inventory_entry_id"),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique("documents_book_id_id_key").on(t.bookId, t.id),
    foreignKey({
      name: "documents_payee_fk",
      columns: [t.payeeId],
      foreignColumns: [payees.id],
    }),
    foreignKey({
      name: "documents_entry_fk",
      columns: [t.bookId, t.entryId],
      foreignColumns: [journalEntries.bookId, journalEntries.id],
    }),
    foreignKey({
      name: "documents_inventory_entry_fk",
      columns: [t.bookId, t.inventoryEntryId],
      foreignColumns: [journalEntries.bookId, journalEntries.id],
    }),
    uniqueIndex("documents_entry_key")
      .on(t.entryId)
      .where(sql`${t.entryId} is not null`),
    // Invoice numbers are yours, so one per book. Bill numbers are the vendor's.
    uniqueIndex("documents_invoice_number_key")
      .on(t.bookId, sql`lower(${t.number})`)
      .where(sql`${t.kind} = 'invoice'`),
    uniqueIndex("documents_bill_number_key")
      .on(t.bookId, t.payeeId, sql`lower(${t.number})`)
      .where(sql`${t.kind} = 'bill'`),
    index("documents_book_kind_status_idx").on(t.bookId, t.kind, t.status),
    index("documents_payee_idx").on(t.payeeId),
    check("documents_kind_check", inList(t.kind, DOCUMENT_KINDS)),
    check("documents_status_check", inList(t.status, DOCUMENT_STATUSES)),
    check("documents_number_not_blank", sql`length(trim(${t.number})) > 0`),
    check("documents_due_after_issue", sql`${t.dueDate} >= ${t.issueDate}`),
    check(
      "documents_terms_days_check",
      sql`${t.termsDays} is null or ${t.termsDays} between 0 and 365`,
    ),
    check("documents_total_check", sql`${t.totalCents} > 0 or ${t.status} = 'draft'`),
    check("documents_posted_has_entry", sql`(${t.status} = 'draft') = (${t.entryId} is null)`),
    check("documents_void_marked", sql`(${t.status} = 'void') = (${t.voidedAt} is not null)`),
    check(
      "documents_paid_matches_status",
      sql`${t.paidCents} >= 0 and ${t.paidCents} <= ${t.totalCents} and case ${t.status}
        when 'paid' then ${t.paidCents} = ${t.totalCents}
        when 'partial' then ${t.paidCents} > 0 and ${t.paidCents} < ${t.totalCents}
        else ${t.paidCents} = 0 end`,
    ),
  ],
);

/**
 * One line of an invoice or bill. Quantity is stored in thousandths (1.5 hours
 * is 1500) so the amount, quantity times unit price rounded half away from zero
 * to the cent, is exact. A line can carry a class, which its journal line gets
 * too, and an item from the book's list.
 */
export const documentLines = pgTable(
  "document_lines",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id").notNull(),
    documentId: uuid("document_id").notNull(),
    lineNumber: integer("line_number").notNull(),
    description: text("description"),
    quantityMilli: bigint("quantity_milli", { mode: "number" }).notNull().default(1000),
    unitPriceCents: bigint("unit_price_cents", { mode: "number" }).notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    /** Income account on an invoice, expense (or asset) account on a bill. */
    accountId: uuid("account_id").notNull(),
    /** The line's class, when the book tracks classes. */
    classId: uuid("class_id"),
    /** The product or service on this line, if any. */
    itemId: uuid("item_id"),
  },
  (t) => [
    foreignKey({
      name: "document_lines_class_fk",
      columns: [t.bookId, t.classId],
      foreignColumns: [classes.bookId, classes.id],
    }),
    foreignKey({
      name: "document_lines_item_fk",
      columns: [t.bookId, t.itemId],
      foreignColumns: [items.bookId, items.id],
    }),
    index("document_lines_item_idx")
      .on(t.itemId)
      .where(sql`${t.itemId} is not null`),
    foreignKey({
      name: "document_lines_document_fk",
      columns: [t.bookId, t.documentId],
      foreignColumns: [documents.bookId, documents.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "document_lines_account_fk",
      columns: [t.bookId, t.accountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    unique("document_lines_document_line_key").on(t.documentId, t.lineNumber),
    check("document_lines_quantity_nonzero", sql`${t.quantityMilli} <> 0`),
    check(
      "document_lines_amount_check",
      sql`${t.amountCents} = round(${t.quantityMilli}::numeric * ${t.unitPriceCents} / 1000)`,
    ),
  ],
);

/**
 * A payment received on invoices or made on bills. It posts one entry: the
 * bank account against Accounts Receivable or Payable, applied to one or more
 * documents. A payment is never edited; voiding reverses its entry.
 */
export const payments = pgTable(
  "payments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    payeeId: uuid("payee_id")
      .notNull()
      .references(() => payees.id),
    paymentDate: date("payment_date", { mode: "string" }).notNull(),
    /** The bank, card or cash account the money moved through. */
    accountId: uuid("account_id").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    /** A check number or confirmation code. */
    reference: text("reference"),
    memo: text("memo"),
    entryId: uuid("entry_id").notNull(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("payments_book_id_id_key").on(t.bookId, t.id),
    unique("payments_entry_key").on(t.entryId),
    foreignKey({
      name: "payments_account_fk",
      columns: [t.bookId, t.accountId],
      foreignColumns: [accounts.bookId, accounts.id],
    }),
    foreignKey({
      name: "payments_entry_fk",
      columns: [t.bookId, t.entryId],
      foreignColumns: [journalEntries.bookId, journalEntries.id],
    }),
    index("payments_payee_idx").on(t.payeeId),
    check("payments_kind_check", inList(t.kind, PAYMENT_KINDS)),
    check("payments_amount_positive", sql`${t.amountCents} > 0`),
  ],
);

/** How much of a payment went to which document. */
export const paymentApplications = pgTable(
  "payment_applications",
  {
    bookId: uuid("book_id").notNull(),
    paymentId: uuid("payment_id").notNull(),
    documentId: uuid("document_id").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.paymentId, t.documentId] }),
    foreignKey({
      name: "payment_applications_payment_fk",
      columns: [t.bookId, t.paymentId],
      foreignColumns: [payments.bookId, payments.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "payment_applications_document_fk",
      columns: [t.bookId, t.documentId],
      foreignColumns: [documents.bookId, documents.id],
    }),
    index("payment_applications_document_idx").on(t.documentId),
    check("payment_applications_amount_positive", sql`${t.amountCents} > 0`),
  ],
);
