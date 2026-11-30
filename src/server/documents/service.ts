import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  type DocKind,
  type DraftDocLine,
  type ParsedDocLine,
  DOC_LABELS,
  addDays,
  documentNumber,
  parseDocLines,
  statusFor,
} from "@/lib/documents";
import type { ParsedLine } from "@/lib/ledger-math";
import { formatCents, parseCents } from "@/lib/money";
import { systemAccount } from "../accounts/system";
import { recordAudit } from "../audit/record";
import { requireBankableAccount } from "../bank/accounts";
import { unassignedOf } from "../buckets/service";
import type { Database, DbOrTx } from "../db/client";
import {
  accounts,
  books,
  documentLines,
  documents,
  items,
  journalEntries,
  paymentApplications,
  payments,
  payees,
  stockMovements,
} from "../db/schema";
import { NotFoundError, UserFacingError, pgErrorInfo } from "../errors";
import { checkLineItems } from "../inventory/service";
import { documentMovesStock, syncDocumentStock } from "../inventory/stock";
import { assertReconciledChangeConfirmed } from "../reconcile/service";
import {
  checkLineClasses,
  createEntry,
  loadBookForPosting,
  parentsBlocked,
  reverseEntryInTx,
  reviseDocumentEntryInTx,
} from "../ledger/service";

/**
 * Invoices, bills and payments. Every change runs in one transaction with the
 * journal entry it posts and an audit row:
 *
 *   issue an invoice   Dr Accounts Receivable (total)   Cr each line's account
 *   enter a bill       Dr each line's account           Cr Accounts Payable (total)
 *   payment received   Dr the bank account              Cr Accounts Receivable, per invoice
 *   payment made       Dr Accounts Payable, per bill    Cr the bank account
 *
 * A bill line with an inventory item debits the item's inventory account
 * instead of an expense, and adds stock at the line's cost; an invoice line
 * with one takes stock out, and its cost of goods sold is posted in a separate
 * entry the stock ledger keeps (see ../inventory/stock.ts).
 *
 * Drafts post nothing. Editing a posted document saves a new version of its
 * entry; voiding it (or a payment) posts a reversal. Nothing is deleted.
 */

type Actor = { userId: string };

export type DocumentRow = typeof documents.$inferSelect;
export type PaymentRow = typeof payments.$inferSelect;

const DOC_FOR_PAYMENT = { received: "invoice", made: "bill" } as const;
const CONTROL_ROLE = { invoice: "accounts_receivable", bill: "accounts_payable" } as const;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date.")
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, "That isn't a real date.");

const optionalText = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `Keep the ${label} under ${max} characters.`)
    .transform((v) => v || null)
    .nullish()
    .transform((v) => v ?? null);

const docLineSchema = z.object({
  description: z.string().max(500, "Keep line descriptions under 500 characters.").default(""),
  quantity: z.string().max(30).default(""),
  unitPrice: z.string().max(30).default(""),
  accountId: z.string().default(""),
  classId: z.string().default(""),
  itemId: z.string().default(""),
});

const documentSchema = z.object({
  payeeId: z.string().min(1, "Pick who this is for."),
  number: z.string().trim().max(40, "Keep the number under 40 characters.").default(""),
  issueDate: isoDate,
  /** A number of days, or "" when the due date is typed. */
  termsDays: z.union([z.number().int().min(0).max(365), z.null()]).default(null),
  dueDate: z.string().default(""),
  memo: optionalText(1000, "memo"),
  lines: z.array(docLineSchema).max(200, "A document can have at most 200 lines."),
  /** Post it (or keep it posted). False saves a draft. */
  issue: z.boolean().default(true),
  confirmReconciled: z.boolean().default(false),
});

export type DocumentInput = z.input<typeof documentSchema>;

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new UserFacingError(issue.message, String(issue.path[0] ?? ""));
  }
  return result.data;
}

const formatDate = (iso: string) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(
    new Date(`${iso}T00:00:00Z`),
  );

// ---------------------------------------------------------------------------
// Checks shared by create and edit
// ---------------------------------------------------------------------------

async function loadParty(tx: DbOrTx, bookId: string, kind: DocKind, payeeId: string) {
  if (!z.uuid().safeParse(payeeId).success) {
    throw new UserFacingError(`Pick a ${DOC_LABELS[kind].party.toLowerCase()}.`, "payeeId");
  }
  const [p] = await tx
    .select()
    .from(payees)
    .where(and(eq(payees.id, payeeId), eq(payees.bookId, bookId)));
  if (!p)
    throw new UserFacingError(
      `That ${DOC_LABELS[kind].party.toLowerCase()} isn't in this book.`,
      "payeeId",
    );
  return p;
}

/** Marks a payee as a customer (or vendor) the first time you invoice them (or enter their bill). */
async function markParty(tx: DbOrTx, kind: DocKind, payee: typeof payees.$inferSelect) {
  if (kind === "invoice" && !payee.isCustomer) {
    await tx.update(payees).set({ isCustomer: true }).where(eq(payees.id, payee.id));
  }
  if (kind === "bill" && !payee.isVendor) {
    await tx.update(payees).set({ isVendor: true }).where(eq(payees.id, payee.id));
  }
}

/**
 * Line accounts: in this book, taking postings, not archived, not a heading
 * when the book keeps parents as headings, and never Receivable or Payable
 * themselves (the document already posts there).
 */
async function checkLineAccounts(
  tx: DbOrTx,
  bookId: string,
  lines: ParsedDocLine[],
  keep: string[] = [],
  keepClasses: (string | null)[] = [],
) {
  // A class must be in this book and not archived (unless the line already had it).
  await checkLineClasses(
    tx,
    bookId,
    lines.map((l) => ({
      accountId: l.accountId,
      debitCents: 0,
      creditCents: 0,
      memo: null,
      classId: l.classId,
    })),
    keepClasses,
  );
  const ids = [...new Set(lines.map((l) => l.accountId))];
  if (ids.some((id) => !z.uuid().safeParse(id).success)) {
    throw new UserFacingError("Pick an account from the list for every line.", "lines");
  }
  const rows = await tx
    .select({
      id: accounts.id,
      name: accounts.name,
      allowsPosting: accounts.allowsPosting,
      archivedAt: accounts.archivedAt,
      systemRole: accounts.systemRole,
    })
    .from(accounts)
    .where(and(eq(accounts.bookId, bookId), inArray(accounts.id, ids)));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const blocked = await parentsBlocked(tx, bookId, ids);
  lines.forEach((l, i) => {
    const a = byId.get(l.accountId);
    const at = `Line ${i + 1}`;
    if (!a) throw new UserFacingError(`${at}: that account isn't in this book.`, "lines");
    if (a.systemRole === "accounts_receivable" || a.systemRole === "accounts_payable") {
      throw new UserFacingError(
        `${at}: ${a.name} is where the document itself posts. Pick an income or expense account.`,
        "lines",
      );
    }
    if (a.archivedAt && !keep.includes(a.id)) {
      throw new UserFacingError(`${at}: ${a.name} is archived. Restore it first.`, "lines");
    }
    if (!a.allowsPosting) {
      throw new UserFacingError(
        `${at}: ${a.name} holds buckets. Pick one of its buckets.`,
        "lines",
      );
    }
    if (blocked.has(a.id) && !keep.includes(a.id)) {
      throw new UserFacingError(
        `${at}: ${a.name} is a parent account. Choose one of its sub-accounts.`,
        "lines",
      );
    }
  });
}

function parseLines(raw: DraftDocLine[]) {
  const { parsed, problems, totalCents } = parseDocLines(raw);
  if (problems.length > 0) {
    const p = problems[0]!;
    throw new UserFacingError(`Line ${p.index + 1}: ${p.message}`, "lines");
  }
  return { parsed, totalCents };
}

function dueDateFor(input: { issueDate: string; termsDays: number | null; dueDate: string }) {
  if (input.termsDays !== null) return addDays(input.issueDate, input.termsDays);
  const parsed = isoDate.safeParse(input.dueDate);
  if (!parsed.success) throw new UserFacingError("Pick a due date.", "dueDate");
  if (parsed.data < input.issueDate) {
    throw new UserFacingError("The due date can't be before the date.", "dueDate");
  }
  return parsed.data;
}

/** The journal lines a document posts. One line per document line, so each can carry its own detail. */
function postingLines(
  kind: DocKind,
  number: string,
  controlId: string,
  lines: ParsedDocLine[],
  totalCents: number,
): ParsedLine[] {
  const control: ParsedLine =
    kind === "invoice"
      ? { accountId: controlId, debitCents: totalCents, creditCents: 0, memo: number }
      : { accountId: controlId, debitCents: 0, creditCents: totalCents, memo: number };
  const detail = lines
    .filter((l) => l.amountCents !== 0)
    .map((l): ParsedLine => {
      // An invoice line normally credits income; a bill line debits an expense.
      // A negative line (a discount) goes the other way.
      const natural = kind === "invoice" ? -l.amountCents : l.amountCents;
      return {
        accountId: l.accountId,
        debitCents: natural > 0 ? natural : 0,
        creditCents: natural < 0 ? -natural : 0,
        memo: l.description ? l.description.slice(0, 500) : null,
        // The line's class goes on its journal line, so the document shows by class.
        classId: l.classId,
      };
    });
  return kind === "invoice" ? [control, ...detail] : [...detail, control];
}

const entryMemo = (kind: DocKind, number: string, memo: string | null) =>
  `${DOC_LABELS[kind].one} ${number}${memo ? `: ${memo}` : ""}`.slice(0, 500);

/** The next free number from the book's counter, moving the counter past it. */
async function assignNumber(tx: DbOrTx, bookId: string, kind: DocKind, payeeId: string) {
  const [book] = await tx
    .select({
      prefix: books.invoicePrefix,
      invoiceNext: books.invoiceNextNumber,
      billNext: books.billNextNumber,
    })
    .from(books)
    .where(eq(books.id, bookId));
  const prefix = kind === "invoice" ? book!.prefix : "BILL-";
  let n = kind === "invoice" ? book!.invoiceNext : book!.billNext;
  for (let tries = 0; tries < 1000; tries += 1, n += 1) {
    const number = documentNumber(prefix, n);
    if (!(await numberTaken(tx, bookId, kind, payeeId, number))) {
      await bumpCounter(tx, bookId, kind, n + 1);
      return number;
    }
  }
  throw new UserFacingError("Type a number for this one.", "number");
}

async function bumpCounter(tx: DbOrTx, bookId: string, kind: DocKind, next: number) {
  if (kind === "invoice") {
    await tx
      .update(books)
      .set({ invoiceNextNumber: sql`greatest(${books.invoiceNextNumber}, ${next})` })
      .where(eq(books.id, bookId));
  } else {
    await tx
      .update(books)
      .set({ billNextNumber: sql`greatest(${books.billNextNumber}, ${next})` })
      .where(eq(books.id, bookId));
  }
}

/** A typed number that follows the counter's pattern moves the counter past it. */
async function followTypedNumber(tx: DbOrTx, bookId: string, kind: DocKind, number: string) {
  const [book] = await tx
    .select({ prefix: books.invoicePrefix })
    .from(books)
    .where(eq(books.id, bookId));
  const prefix = kind === "invoice" ? book!.prefix : "BILL-";
  if (!number.toLowerCase().startsWith(prefix.toLowerCase())) return;
  const rest = number.slice(prefix.length);
  if (!/^\d{1,9}$/.test(rest)) return;
  await bumpCounter(tx, bookId, kind, Number(rest) + 1);
}

async function numberTaken(
  tx: DbOrTx,
  bookId: string,
  kind: DocKind,
  payeeId: string,
  number: string,
  exceptId?: string,
) {
  const result = await tx.execute<{ id: string }>(sql`
    select id from documents
    where book_id = ${bookId} and kind = ${kind} and lower(number) = lower(${number})
      ${kind === "bill" ? sql`and payee_id = ${payeeId}` : sql``}
      ${exceptId ? sql`and id <> ${exceptId}` : sql``}
    limit 1
  `);
  return result.rows.length > 0;
}

async function checkNumberFree(
  tx: DbOrTx,
  bookId: string,
  kind: DocKind,
  payeeId: string,
  number: string,
  exceptId?: string,
) {
  if (await numberTaken(tx, bookId, kind, payeeId, number, exceptId)) {
    throw new UserFacingError(
      kind === "invoice"
        ? `There's already an invoice ${number}. Pick another number.`
        : `There's already a bill ${number} from this vendor.`,
      "number",
    );
  }
}

async function loadDocumentForChange(tx: DbOrTx, bookId: string, documentId: string) {
  if (!z.uuid().safeParse(documentId).success) throw new NotFoundError("That document");
  const result = await tx.execute<{ id: string }>(
    sql`select id from documents where id = ${documentId} and book_id = ${bookId} for update`,
  );
  if (!result.rows[0]) throw new NotFoundError("That document");
  const [doc] = await tx.select().from(documents).where(eq(documents.id, documentId));
  return doc!;
}

async function replaceLines(
  tx: DbOrTx,
  bookId: string,
  documentId: string,
  lines: ParsedDocLine[],
) {
  await tx.delete(documentLines).where(eq(documentLines.documentId, documentId));
  if (lines.length === 0) return;
  await tx.insert(documentLines).values(
    lines.map((l, i) => ({
      bookId,
      documentId,
      lineNumber: i + 1,
      description: l.description,
      quantityMilli: l.quantityMilli,
      unitPriceCents: l.unitPriceCents,
      amountCents: l.amountCents,
      accountId: l.accountId,
      classId: l.classId,
      itemId: l.itemId,
    })),
  );
}

async function linesOf(tx: DbOrTx, documentId: string) {
  return tx
    .select()
    .from(documentLines)
    .where(eq(documentLines.documentId, documentId))
    .orderBy(asc(documentLines.lineNumber));
}

function rethrowNumberClash(err: unknown, kind: DocKind): never {
  const info = pgErrorInfo(err);
  if (
    info.code === "23505" &&
    (info.constraint === "documents_invoice_number_key" ||
      info.constraint === "documents_bill_number_key")
  ) {
    throw new UserFacingError(
      kind === "invoice"
        ? "That invoice number is taken. Pick another."
        : "There's already a bill with that number from this vendor.",
      "number",
    );
  }
  throw err;
}

// ---------------------------------------------------------------------------
// Invoices and bills
// ---------------------------------------------------------------------------

/** Saves a new invoice or bill: a draft, or posted right away when `issue` is set. */
export async function createDocument(
  db: Database,
  actor: Actor,
  bookId: string,
  kind: DocKind,
  raw: unknown,
): Promise<DocumentRow> {
  const input = parse(documentSchema, raw);
  const { parsed, totalCents } = parseLines(input.lines);
  return db
    .transaction(async (tx) => {
      await loadBookForPosting(tx, bookId);
      const party = await loadParty(tx, bookId, kind, input.payeeId);
      const dueDate = dueDateFor(input);
      if (parsed.length > 0) {
        await checkLineItems(tx, bookId, kind, parsed);
        await checkLineAccounts(tx, bookId, parsed);
      }
      let number = input.number;
      if (number) {
        await checkNumberFree(tx, bookId, kind, party.id, number);
        await followTypedNumber(tx, bookId, kind, number);
      } else {
        number = await assignNumber(tx, bookId, kind, party.id);
      }
      const [doc] = await tx
        .insert(documents)
        .values({
          bookId,
          kind,
          number,
          payeeId: party.id,
          issueDate: input.issueDate,
          dueDate,
          termsDays: input.termsDays,
          memo: input.memo,
          totalCents,
          status: "draft",
          createdBy: actor.userId,
        })
        .returning();
      await replaceLines(tx, bookId, doc!.id, parsed);
      await markParty(tx, kind, party);
      await recordAudit(tx, {
        bookId,
        userId: actor.userId,
        entityType: kind,
        entityId: doc!.id,
        action: "create",
        after: { ...doc, payee: party.name, lines: parsed },
      });
      if (!input.issue) return doc!;
      return postDocument(tx, actor, bookId, doc!, party.name, parsed, totalCents);
    })
    .catch((err) => rethrowNumberClash(err, kind));
}

async function postDocument(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  doc: DocumentRow,
  payeeName: string,
  lines: ParsedDocLine[],
  totalCents: number,
) {
  const kind = doc.kind as DocKind;
  if (lines.length === 0) throw new UserFacingError("Add at least one line.", "lines");
  if (totalCents <= 0) {
    throw new UserFacingError(`The total has to be more than zero to post this ${kind}.`, "lines");
  }
  const controlId = await systemAccount(tx, bookId, CONTROL_ROLE[kind]);
  const entry = await createEntry(tx, {
    actor,
    bookId,
    kind,
    entryDate: doc.issueDate,
    payee: payeeName,
    memo: entryMemo(kind, doc.number, doc.memo),
    lines: postingLines(kind, doc.number, controlId, lines, totalCents),
    changeNote: kind === "invoice" ? "Invoice issued" : "Bill entered",
  });
  const [after] = await tx
    .update(documents)
    .set({ status: "open", entryId: entry.id, totalCents })
    .where(eq(documents.id, doc.id))
    .returning();
  await recordAudit(tx, {
    bookId,
    userId: actor.userId,
    entityType: kind,
    entityId: doc.id,
    action: "approve",
    after: { number: doc.number, entryId: entry.id, totalCents },
  });
  await syncDocumentStock(tx, actor, bookId, doc.id);
  return after!;
}

/**
 * Edits an invoice or bill. A draft is simply saved (and posted when `issue`
 * is set). A posted one gets a new version of its journal entry; it must still
 * cover what has been paid, and its customer or vendor can't change once a
 * payment touches it.
 */
export async function updateDocument(
  db: Database,
  actor: Actor,
  bookId: string,
  documentId: string,
  raw: unknown,
): Promise<DocumentRow> {
  const input = parse(documentSchema, raw);
  const { parsed, totalCents } = parseLines(input.lines);
  let kind: DocKind = "invoice";
  return db
    .transaction(async (tx) => {
      await loadBookForPosting(tx, bookId);
      const before = await loadDocumentForChange(tx, bookId, documentId);
      kind = before.kind as DocKind;
      const label = DOC_LABELS[kind].one.toLowerCase();
      if (before.status === "void") {
        throw new UserFacingError(`This ${label} is void, so it can't be changed.`);
      }
      const beforeLines = await linesOf(tx, documentId);
      const party = await loadParty(tx, bookId, kind, input.payeeId);
      const dueDate = dueDateFor(input);
      if (parsed.length > 0) {
        await checkLineItems(
          tx,
          bookId,
          kind,
          parsed,
          beforeLines.map((l) => l.itemId),
        );
        await checkLineAccounts(
          tx,
          bookId,
          parsed,
          beforeLines.map((l) => l.accountId),
          beforeLines.map((l) => l.classId),
        );
      }
      const number = input.number || before.number;
      if (number.toLowerCase() !== before.number.toLowerCase() || party.id !== before.payeeId) {
        await checkNumberFree(tx, bookId, kind, party.id, number, documentId);
      }

      if (before.status !== "draft") {
        if (parsed.length === 0) throw new UserFacingError("Add at least one line.", "lines");
        if (totalCents < before.paidCents) {
          throw new UserFacingError(
            `${formatCents(before.paidCents)} has already been paid on this ${label}, so the total can't go below that. Void a payment first if it was wrong.`,
            "lines",
          );
        }
        if (totalCents <= 0) {
          throw new UserFacingError("The total has to be more than zero.", "lines");
        }
        const applied = await tx
          .select({
            date: payments.paymentDate,
          })
          .from(paymentApplications)
          .innerJoin(payments, eq(payments.id, paymentApplications.paymentId))
          .where(eq(paymentApplications.documentId, documentId));
        if (party.id !== before.payeeId && applied.length > 0) {
          throw new UserFacingError(
            `This ${label} has payments, so its ${DOC_LABELS[kind].party.toLowerCase()} can't change.`,
            "payeeId",
          );
        }
        const firstPaid = applied.map((a) => a.date).sort()[0];
        if (firstPaid && input.issueDate > firstPaid) {
          throw new UserFacingError(
            `A payment on ${formatDate(firstPaid)} is applied to this ${label}, so its date can't be later than that.`,
            "issueDate",
          );
        }
      }

      const [after] = await tx
        .update(documents)
        .set({
          number,
          payeeId: party.id,
          issueDate: input.issueDate,
          dueDate,
          termsDays: input.termsDays,
          memo: input.memo,
          totalCents,
          status: before.status === "draft" ? "draft" : statusFor(totalCents, before.paidCents),
        })
        .where(eq(documents.id, documentId))
        .returning();
      await replaceLines(tx, bookId, documentId, parsed);
      await markParty(tx, kind, party);
      if (number !== before.number) await followTypedNumber(tx, bookId, kind, number);
      await recordAudit(tx, {
        bookId,
        userId: actor.userId,
        entityType: kind,
        entityId: documentId,
        action: "update",
        before: { ...before, lines: beforeLines },
        after: { ...after, payee: party.name, lines: parsed },
      });

      if (before.status === "draft") {
        if (!input.issue) return after!;
        return postDocument(tx, actor, bookId, after!, party.name, parsed, totalCents);
      }
      const controlId = await systemAccount(tx, bookId, CONTROL_ROLE[kind]);
      await assertReconciledChangeConfirmed(tx, before.entryId!, input.confirmReconciled);
      await reviseDocumentEntryInTx(tx, actor, bookId, before.entryId!, {
        entryDate: input.issueDate,
        payee: party.name,
        memo: entryMemo(kind, number, input.memo),
        lines: postingLines(kind, number, controlId, parsed, totalCents),
      });
      await syncDocumentStock(
        tx,
        actor,
        bookId,
        documentId,
        beforeLines.map((l) => l.itemId),
      );
      return after!;
    })
    .catch((err) => rethrowNumberClash(err, kind));
}

/** Deletes a draft. Posted documents are voided instead. */
export async function deleteDraft(db: Database, actor: Actor, bookId: string, documentId: string) {
  return db.transaction(async (tx) => {
    const doc = await loadDocumentForChange(tx, bookId, documentId);
    if (doc.status !== "draft") {
      throw new UserFacingError("Only drafts can be deleted. Void it instead.");
    }
    const lines = await linesOf(tx, documentId);
    await tx.delete(documents).where(eq(documents.id, documentId));
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: doc.kind,
      entityId: documentId,
      action: "delete",
      before: { ...doc, lines },
    });
    return doc;
  });
}

/**
 * Voids an invoice or bill: reverses its entry on the date you choose. Its
 * payments have to be voided first, so money that really moved is never
 * quietly unapplied.
 */
export async function voidDocument(
  db: Database,
  actor: Actor,
  bookId: string,
  documentId: string,
  raw: { voidDate?: string; confirmReconciled?: boolean },
) {
  return db.transaction(async (tx) => {
    await loadBookForPosting(tx, bookId);
    const doc = await loadDocumentForChange(tx, bookId, documentId);
    const kind = doc.kind as DocKind;
    const label = DOC_LABELS[kind].one.toLowerCase();
    if (doc.status === "void") throw new UserFacingError(`This ${label} is already void.`);
    if (doc.status === "draft") {
      throw new UserFacingError(
        "A draft posts nothing, so there's nothing to void. Delete it instead.",
      );
    }
    if (doc.paidCents > 0) {
      throw new UserFacingError(
        `This ${label} has ${formatCents(doc.paidCents)} in payments. Void those payments first, then the ${label}.`,
      );
    }
    const date = raw.voidDate || doc.issueDate;
    const movesStock = await documentMovesStock(tx, documentId);
    if (movesStock && date !== doc.issueDate) {
      throw new UserFacingError(
        `This ${label} moved inventory, so it's voided on its own date (${formatDate(doc.issueDate)}), as if it never happened. Later sales are recosted.`,
        "voidDate",
      );
    }
    if (date < doc.issueDate) {
      throw new UserFacingError(
        `The void date can't be before the ${label}'s date (${formatDate(doc.issueDate)}).`,
        "voidDate",
      );
    }
    const reversal = await reverseEntryInTx(
      tx,
      actor,
      bookId,
      doc.entryId!,
      {
        entryDate: date,
        memo: `Void of ${label} ${doc.number}`,
        confirmReconciled: raw.confirmReconciled,
      },
      { forDocument: true },
    );
    const [after] = await tx
      .update(documents)
      .set({ status: "void", voidedAt: new Date() })
      .where(eq(documents.id, documentId))
      .returning();
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: kind,
      entityId: documentId,
      action: "reverse",
      before: { status: doc.status },
      after: { status: "void", reversalEntryId: reversal.id, voidDate: date },
    });
    if (movesStock) await syncDocumentStock(tx, actor, bookId, documentId);
    return after!;
  });
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

const paymentSchema = z.object({
  kind: z.enum(["received", "made"]),
  payeeId: z.string().min(1, "Pick who paid."),
  paymentDate: isoDate,
  accountId: z.string().min(1, "Pick the account the money went through."),
  reference: optionalText(100, "reference"),
  memo: optionalText(500, "memo"),
  applications: z
    .array(z.object({ documentId: z.string(), amount: z.string() }))
    .max(200)
    .default([]),
});

export type PaymentInput = z.input<typeof paymentSchema>;

type Application = { documentId: string; amountCents: number };

/**
 * Checks and locks the documents a payment applies to, and returns them with
 * the amounts in cents. Overpaying is refused: a payment applies exactly to
 * what is open.
 */
async function checkApplications(
  tx: DbOrTx,
  bookId: string,
  kind: "received" | "made",
  payeeId: string,
  paymentDate: string,
  raw: { documentId: string; amount: string }[],
) {
  const apps: Application[] = [];
  for (const a of raw) {
    if (!a.amount.trim()) continue;
    let cents: number;
    try {
      cents = parseCents(a.amount);
    } catch {
      throw new UserFacingError("Enter amounts like 125 or 82.50.", "applications");
    }
    if (cents === 0) continue;
    if (cents < 0) throw new UserFacingError("Amounts must be above zero.", "applications");
    if (!z.uuid().safeParse(a.documentId).success) throw new NotFoundError("That document");
    if (apps.some((x) => x.documentId === a.documentId)) {
      throw new UserFacingError("Each document can appear once in a payment.", "applications");
    }
    apps.push({ documentId: a.documentId, amountCents: cents });
  }
  if (apps.length === 0) {
    throw new UserFacingError(
      `Enter how much goes to at least one ${kind === "received" ? "invoice" : "bill"}.`,
      "applications",
    );
  }
  const docKind = DOC_FOR_PAYMENT[kind];
  const label = DOC_LABELS[docKind].one.toLowerCase();
  const out: { doc: DocumentRow; amountCents: number }[] = [];
  // Lock in a fixed order so two payments never wait on each other.
  for (const a of [...apps].sort((x, y) => x.documentId.localeCompare(y.documentId))) {
    const doc = await loadDocumentForChange(tx, bookId, a.documentId);
    if (doc.kind !== docKind) {
      throw new UserFacingError(
        kind === "received"
          ? "Money received pays invoices, not bills."
          : "Money paid out pays bills, not invoices.",
        "applications",
      );
    }
    if (doc.payeeId !== payeeId) {
      throw new UserFacingError(
        `${DOC_LABELS[docKind].one} ${doc.number} is for someone else.`,
        "applications",
      );
    }
    if (doc.status === "draft") {
      throw new UserFacingError(`${doc.number} is a draft. Post it first.`, "applications");
    }
    if (doc.status === "void") {
      throw new UserFacingError(`${doc.number} is void.`, "applications");
    }
    const open = doc.totalCents - doc.paidCents;
    if (a.amountCents > open) {
      throw new UserFacingError(
        open === 0
          ? `${doc.number} is already paid.`
          : `${doc.number} has ${formatCents(open)} left to pay, less than ${formatCents(a.amountCents)}. Bucketbook doesn't keep overpayments as credits, so apply only what's due.`,
        "applications",
      );
    }
    if (paymentDate < doc.issueDate) {
      throw new UserFacingError(
        `The payment can't be dated before ${label} ${doc.number} (${formatDate(doc.issueDate)}).`,
        "paymentDate",
      );
    }
    out.push({ doc, amountCents: a.amountCents });
  }
  // Back in the order they were entered, for the entry's lines.
  return apps.map((a) => out.find((o) => o.doc.id === a.documentId)!);
}

/**
 * Posts a payment inside a transaction that has already locked the book. The
 * money line goes to `moneyLineAccountId` (a bucket, for an account with
 * buckets). Used by Record payment and by the review queue.
 */
export async function postPaymentInTx(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  input: {
    kind: "received" | "made";
    payeeId: string;
    paymentDate: string;
    accountId: string;
    moneyLineAccountId: string;
    reference: string | null;
    memo: string | null;
    applications: { documentId: string; amount: string }[];
  },
) {
  const docKind = DOC_FOR_PAYMENT[input.kind];
  const party = await loadParty(tx, bookId, docKind, input.payeeId);
  const applied = await checkApplications(
    tx,
    bookId,
    input.kind,
    party.id,
    input.paymentDate,
    input.applications,
  );
  const total = applied.reduce((n, a) => n + a.amountCents, 0);
  const controlId = await systemAccount(tx, bookId, CONTROL_ROLE[docKind]);
  const money: ParsedLine =
    input.kind === "received"
      ? { accountId: input.moneyLineAccountId, debitCents: total, creditCents: 0, memo: null }
      : { accountId: input.moneyLineAccountId, debitCents: 0, creditCents: total, memo: null };
  const control: ParsedLine[] = applied.map((a) =>
    input.kind === "received"
      ? { accountId: controlId, debitCents: 0, creditCents: a.amountCents, memo: a.doc.number }
      : { accountId: controlId, debitCents: a.amountCents, creditCents: 0, memo: a.doc.number },
  );
  const numbers = applied.map((a) => a.doc.number).join(", ");
  const memo =
    `Payment ${input.kind === "received" ? "on" : "of"} ${numbers}${input.memo ? `: ${input.memo}` : ""}`.slice(
      0,
      500,
    );
  const entry = await createEntry(tx, {
    actor,
    bookId,
    kind: "payment",
    entryDate: input.paymentDate,
    payee: party.name,
    memo,
    lines: input.kind === "received" ? [money, ...control] : [...control, money],
    changeNote: input.kind === "received" ? "Payment received" : "Payment made",
  });
  const [payment] = await tx
    .insert(payments)
    .values({
      bookId,
      kind: input.kind,
      payeeId: party.id,
      paymentDate: input.paymentDate,
      accountId: input.accountId,
      amountCents: total,
      reference: input.reference,
      memo: input.memo,
      entryId: entry.id,
      createdBy: actor.userId,
    })
    .returning();
  await tx.insert(paymentApplications).values(
    applied.map((a) => ({
      bookId,
      paymentId: payment!.id,
      documentId: a.doc.id,
      amountCents: a.amountCents,
    })),
  );
  for (const a of applied) {
    const paid = a.doc.paidCents + a.amountCents;
    await tx
      .update(documents)
      .set({ paidCents: paid, status: statusFor(a.doc.totalCents, paid) })
      .where(eq(documents.id, a.doc.id));
  }
  await recordAudit(tx, {
    bookId,
    userId: actor.userId,
    entityType: "payment",
    entityId: payment!.id,
    action: "create",
    after: {
      ...payment,
      payee: party.name,
      applications: applied.map((a) => ({ number: a.doc.number, amountCents: a.amountCents })),
    },
  });
  return { payment: payment!, entry };
}

/** The line account for money moving through an account: itself, or its Unassigned bucket. */
async function moneyLineFor(tx: DbOrTx, accountId: string) {
  const [acct] = await tx
    .select({ bucketsEnabled: accounts.bucketsEnabled })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct?.bucketsEnabled) return accountId;
  const unassigned = await unassignedOf(tx, accountId);
  if (!unassigned) throw new UserFacingError("This account's Unassigned bucket is missing.");
  return unassigned.id;
}

/** Records a payment typed on an invoice or bill page (not from the bank). */
export async function recordPayment(db: Database, actor: Actor, bookId: string, raw: unknown) {
  const input = parse(paymentSchema, raw);
  return db.transaction(async (tx) => {
    await loadBookForPosting(tx, bookId);
    if (!z.uuid().safeParse(input.accountId).success) {
      throw new UserFacingError("Pick the account the money went through.", "accountId");
    }
    await requireBankableAccount(tx, bookId, input.accountId);
    return postPaymentInTx(tx, actor, bookId, {
      ...input,
      moneyLineAccountId: await moneyLineFor(tx, input.accountId),
    });
  });
}

/**
 * Voids a payment: reverses its entry (on the payment's own date unless you
 * pick another) and puts the amounts back on its documents. A payment that
 * came from the bank goes back to For review.
 */
export async function voidPayment(
  db: Database,
  actor: Actor,
  bookId: string,
  paymentId: string,
  raw: { voidDate?: string; confirmReconciled?: boolean } = {},
) {
  return db.transaction(async (tx) => {
    await loadBookForPosting(tx, bookId);
    return voidPaymentInTx(tx, actor, bookId, paymentId, raw);
  });
}

export async function voidPaymentInTx(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  paymentId: string,
  raw: { voidDate?: string; confirmReconciled?: boolean },
) {
  if (!z.uuid().safeParse(paymentId).success) throw new NotFoundError("That payment");
  const locked = await tx.execute<{ id: string }>(
    sql`select id from payments where id = ${paymentId} and book_id = ${bookId} for update`,
  );
  if (!locked.rows[0]) throw new NotFoundError("That payment");
  const [payment] = await tx.select().from(payments).where(eq(payments.id, paymentId));
  if (payment!.voidedAt) throw new UserFacingError("This payment is already void.");
  const date = raw.voidDate || payment!.paymentDate;
  if (date < payment!.paymentDate) {
    throw new UserFacingError("The void date can't be before the payment.", "voidDate");
  }
  const apps = await tx
    .select()
    .from(paymentApplications)
    .where(eq(paymentApplications.paymentId, paymentId))
    .orderBy(asc(paymentApplications.documentId));
  const docs: DocumentRow[] = [];
  for (const a of apps) docs.push(await loadDocumentForChange(tx, bookId, a.documentId));
  const reversal = await reverseEntryInTx(
    tx,
    actor,
    bookId,
    payment!.entryId,
    {
      entryDate: date,
      memo: "Void of a payment",
      confirmReconciled: raw.confirmReconciled,
    },
    { forDocument: true },
  );
  await tx.update(payments).set({ voidedAt: new Date() }).where(eq(payments.id, paymentId));
  for (const a of apps) {
    const doc = docs.find((d) => d.id === a.documentId)!;
    const paid = doc.paidCents - a.amountCents;
    await tx
      .update(documents)
      .set({ paidCents: paid, status: statusFor(doc.totalCents, paid) })
      .where(eq(documents.id, doc.id));
  }
  await recordAudit(tx, {
    bookId,
    userId: actor.userId,
    entityType: "payment",
    entityId: paymentId,
    action: "reverse",
    after: {
      reversalEntryId: reversal.id,
      voidDate: date,
      returnedToReview: reversal.returnedToReview,
    },
  });
  return { reversal, returnedToReview: reversal.returnedToReview };
}

/** The payment an entry records, if it records one. */
export async function paymentForEntry(db: DbOrTx, bookId: string, entryId: string) {
  const [row] = await db
    .select()
    .from(payments)
    .where(and(eq(payments.bookId, bookId), eq(payments.entryId, entryId)));
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type DocumentListItem = {
  id: string;
  kind: DocKind;
  number: string;
  payeeId: string;
  payeeName: string;
  issueDate: string;
  dueDate: string;
  status: DocumentRow["status"];
  totalCents: number;
  paidCents: number;
  balanceCents: number;
  memo: string | null;
  entryId: string | null;
};

export type DocumentFilter = "all" | "draft" | "unpaid" | "overdue" | "paid" | "void";

export async function listDocuments(
  db: DbOrTx,
  bookId: string,
  kind: DocKind,
  options: { filter?: DocumentFilter; payeeId?: string; today?: string } = {},
): Promise<DocumentListItem[]> {
  const filter = options.filter ?? "all";
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const conditions = [eq(documents.bookId, bookId), eq(documents.kind, kind)];
  if (filter === "draft") conditions.push(eq(documents.status, "draft"));
  if (filter === "unpaid") conditions.push(inArray(documents.status, ["open", "partial"]));
  if (filter === "overdue") {
    conditions.push(inArray(documents.status, ["open", "partial"]));
    conditions.push(sql`${documents.dueDate} < ${today}::date`);
  }
  if (filter === "paid") conditions.push(eq(documents.status, "paid"));
  if (filter === "void") conditions.push(eq(documents.status, "void"));
  if (options.payeeId && z.uuid().safeParse(options.payeeId).success) {
    conditions.push(eq(documents.payeeId, options.payeeId));
  }
  const rows = await db
    .select({ doc: documents, payeeName: payees.name })
    .from(documents)
    .innerJoin(payees, eq(payees.id, documents.payeeId))
    .where(and(...conditions))
    .orderBy(desc(documents.issueDate), desc(documents.createdAt));
  return rows.map(({ doc, payeeName }) => ({
    id: doc.id,
    kind: doc.kind as DocKind,
    number: doc.number,
    payeeId: doc.payeeId,
    payeeName,
    issueDate: doc.issueDate,
    dueDate: doc.dueDate,
    status: doc.status,
    totalCents: doc.totalCents,
    paidCents: doc.paidCents,
    balanceCents:
      doc.status === "void" || doc.status === "draft" ? 0 : doc.totalCents - doc.paidCents,
    memo: doc.memo,
    entryId: doc.entryId,
  }));
}

export type DocumentDetail = {
  doc: DocumentRow;
  payee: typeof payees.$inferSelect;
  lines: (typeof documentLines.$inferSelect & {
    accountName: string;
    itemName: string | null;
    itemType: string | null;
    /** What the line's stock cost (a sale's cost of goods sold), when it moved stock. */
    stockCostCents: number | null;
  })[];
  entryNumber: number | null;
  /** The cost of goods sold entry of an invoice with inventory items. */
  inventoryEntry: { id: string; entryNumber: number; reversed: boolean } | null;
  voidEntry: { id: string; entryNumber: number; entryDate: string } | null;
  payments: {
    id: string;
    paymentDate: string;
    accountName: string;
    amountCents: number;
    appliedCents: number;
    reference: string | null;
    entryId: string;
    entryNumber: number;
    voided: boolean;
    fromBank: boolean;
    otherDocuments: string[];
  }[];
};

export async function getDocument(
  db: DbOrTx,
  bookId: string,
  documentId: string,
): Promise<DocumentDetail | null> {
  if (!z.uuid().safeParse(documentId).success) return null;
  const [doc] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.id, documentId), eq(documents.bookId, bookId)));
  if (!doc) return null;
  const [payee] = await db.select().from(payees).where(eq(payees.id, doc.payeeId));
  const lines = await db
    .select({
      line: documentLines,
      accountName: accounts.name,
      itemName: items.name,
      itemType: items.type,
      stockCostCents: stockMovements.costCents,
    })
    .from(documentLines)
    .innerJoin(accounts, eq(accounts.id, documentLines.accountId))
    .leftJoin(items, eq(items.id, documentLines.itemId))
    .leftJoin(stockMovements, eq(stockMovements.documentLineId, documentLines.id))
    .where(eq(documentLines.documentId, documentId))
    .orderBy(asc(documentLines.lineNumber));
  const inventoryEntry = doc.inventoryEntryId
    ? (
        await db.execute<{ id: string; entry_number: number; reversed: boolean }>(sql`
          select e.id, e.entry_number,
                 exists (select 1 from journal_entries r where r.reverses_entry_id = e.id) as reversed
          from journal_entries e where e.id = ${doc.inventoryEntryId}
        `)
      ).rows[0]
    : undefined;
  const [entry] = doc.entryId
    ? await db
        .select({ entryNumber: journalEntries.entryNumber })
        .from(journalEntries)
        .where(eq(journalEntries.id, doc.entryId))
    : [];
  const [voidEntry] = doc.entryId
    ? await db
        .select({
          id: journalEntries.id,
          entryNumber: journalEntries.entryNumber,
          entryDate: journalEntries.entryDate,
        })
        .from(journalEntries)
        .where(eq(journalEntries.reversesEntryId, doc.entryId))
    : [];
  const pays = await db.execute<{
    id: string;
    payment_date: string;
    account_name: string;
    amount_cents: string;
    applied_cents: string;
    reference: string | null;
    entry_id: string;
    entry_number: number;
    voided: boolean;
    from_bank: boolean;
    others: string[] | null;
  }>(sql`
    select p.id, p.payment_date::text as payment_date, a.name as account_name,
           p.amount_cents::text as amount_cents, pa.amount_cents::text as applied_cents,
           p.reference, p.entry_id, e.entry_number, p.voided_at is not null as voided,
           exists (select 1 from bank_transactions b where b.entry_id = p.entry_id) as from_bank,
           (select array_agg(d2.number order by d2.number) from payment_applications pa2
              join documents d2 on d2.id = pa2.document_id
             where pa2.payment_id = p.id and pa2.document_id <> ${documentId}) as others
    from payment_applications pa
    join payments p on p.id = pa.payment_id
    join accounts a on a.id = p.account_id
    join journal_entries e on e.id = p.entry_id
    where pa.document_id = ${documentId}
    order by p.payment_date, p.created_at
  `);
  return {
    doc,
    payee: payee!,
    lines: lines.map((l) => ({
      ...l.line,
      accountName: l.accountName,
      itemName: l.itemName,
      itemType: l.itemType,
      stockCostCents: l.stockCostCents,
    })),
    entryNumber: entry?.entryNumber ?? null,
    inventoryEntry: inventoryEntry
      ? {
          id: inventoryEntry.id,
          entryNumber: Number(inventoryEntry.entry_number),
          reversed: Boolean(inventoryEntry.reversed),
        }
      : null,
    voidEntry: voidEntry ?? null,
    payments: pays.rows.map((p) => ({
      id: p.id,
      paymentDate: p.payment_date,
      accountName: p.account_name,
      amountCents: Number(p.amount_cents),
      appliedCents: Number(p.applied_cents),
      reference: p.reference,
      entryId: p.entry_id,
      entryNumber: Number(p.entry_number),
      voided: Boolean(p.voided),
      fromBank: Boolean(p.from_bank),
      otherDocuments: p.others ?? [],
    })),
  };
}

export type OpenDocument = {
  id: string;
  kind: DocKind;
  number: string;
  payeeId: string;
  payeeName: string;
  issueDate: string;
  dueDate: string;
  totalCents: number;
  balanceCents: number;
};

/** Open and partly paid documents, oldest due first, optionally for one payee. */
export async function openDocuments(
  db: DbOrTx,
  bookId: string,
  kind: DocKind,
  payeeId?: string,
): Promise<OpenDocument[]> {
  const conditions = [
    eq(documents.bookId, bookId),
    eq(documents.kind, kind),
    inArray(documents.status, ["open", "partial"]),
  ];
  if (payeeId) conditions.push(eq(documents.payeeId, payeeId));
  const rows = await db
    .select({ doc: documents, payeeName: payees.name })
    .from(documents)
    .innerJoin(payees, eq(payees.id, documents.payeeId))
    .where(and(...conditions))
    .orderBy(asc(documents.dueDate), asc(documents.number));
  return rows.map(({ doc, payeeName }) => ({
    id: doc.id,
    kind: doc.kind as DocKind,
    number: doc.number,
    payeeId: doc.payeeId,
    payeeName,
    issueDate: doc.issueDate,
    dueDate: doc.dueDate,
    totalCents: doc.totalCents,
    balanceCents: doc.totalCents - doc.paidCents,
  }));
}

/** Whether reports should offer cash and accrual: the book uses invoices and bills, or has some. */
export async function bookUsesDocuments(
  db: DbOrTx,
  book: { id: string; invoicesEnabled: boolean },
): Promise<boolean> {
  if (book.invoicesEnabled) return true;
  const result = await db.execute<{ hit: boolean }>(
    sql`select exists (select 1 from documents where book_id = ${book.id}) as hit`,
  );
  return Boolean(result.rows[0]?.hit);
}

/** The document an entry posted (or the documents a payment entry pays), for the entry page. */
export async function documentsForEntry(db: DbOrTx, bookId: string, entryId: string) {
  if (!z.uuid().safeParse(entryId).success) return [];
  const result = await db.execute<{ id: string; kind: DocKind; number: string }>(sql`
    select d.id, d.kind, d.number from documents d
    where d.book_id = ${bookId} and d.entry_id = ${entryId}
    union
    select d.id, d.kind, d.number from documents d
    join payment_applications pa on pa.document_id = d.id
    join payments p on p.id = pa.payment_id
    where p.book_id = ${bookId} and p.entry_id = ${entryId}
    union
    select d.id, d.kind, d.number from documents d
    join journal_entries r on r.reverses_entry_id = d.entry_id
    where d.book_id = ${bookId} and r.id = ${entryId}
    order by 3
  `);
  return result.rows;
}
