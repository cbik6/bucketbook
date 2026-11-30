import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DraftLine } from "@/lib/ledger-math";
import { formatCents, parseCents } from "@/lib/money";
import type { LearnedGuess } from "@/lib/category-learner";
import { payeeKey } from "@/lib/rules";
import { type MatchItem, pairTransfers } from "@/lib/transfer-match";
import { recordAudit } from "../audit/record";
import { requireBookAccess } from "../books/service";
import type { Database, DbOrTx } from "../db/client";
import { uuidArray } from "../db/sql";
import {
  type BankTxStatus,
  accounts,
  bankRules,
  bankTransactions,
  bookCounterparts,
  bookMembers,
  books,
  journalEntries,
} from "../db/schema";
import { NotFoundError, UserFacingError } from "../errors";
import { openDocuments, paymentForEntry, postPaymentInTx, voidPayment } from "../documents/service";
import { createEntry, loadBookForPosting, reverseEntry, validateLines } from "../ledger/service";
import { allocateDepositInTx, unassignedOf } from "../buckets/service";
import {
  type PayeeRef,
  cleanPayeeName,
  learnPayeeMatch,
  payeesForBankText,
  setDefaultIfMissing,
} from "../payees/service";
import { bankText, bookLearner } from "./learner-service";
import { applyRules } from "./rules-service";

type Actor = { userId: string };

const centsText = (cents: number) => formatCents(cents, { showSymbol: false });

/** Debit/credit for the bank side: a positive bank amount is a debit. */
function bankSide(amountCents: number) {
  return amountCents > 0
    ? { debit: centsText(amountCents), credit: "" }
    : { debit: "", credit: centsText(-amountCents) };
}

/** The offset side mirrors the bank side. */
function offsetSide(amountCents: number, part: number) {
  return amountCents > 0
    ? { debit: "", credit: centsText(part) }
    : { debit: centsText(part), credit: "" };
}

type ItemRow = typeof bankTransactions.$inferSelect;

type LineSide = { lineAccountId: string; parentId: string; unassignedId: string | null };

/**
 * Where the bank line posts. A plain account takes it directly. An account
 * with buckets takes it in the chosen bucket, or Unassigned when none is
 * chosen (or the choice isn't one of its buckets).
 */
async function bankLineAccount(
  tx: DbOrTx,
  accountId: string,
  bucketId: string | null | undefined,
): Promise<LineSide> {
  const [acct] = await tx
    .select({ bucketsEnabled: accounts.bucketsEnabled })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!acct?.bucketsEnabled)
    return { lineAccountId: accountId, parentId: accountId, unassignedId: null };
  const unassigned = await unassignedOf(tx, accountId);
  if (!unassigned) throw new UserFacingError("This account's Unassigned bucket is missing.");
  if (bucketId && z.uuid().safeParse(bucketId).success) {
    const [bucket] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(
        and(
          eq(accounts.id, bucketId),
          eq(accounts.parentAccountId, accountId),
          eq(accounts.isBucket, true),
          isNull(accounts.archivedAt),
        ),
      );
    if (bucket)
      return { lineAccountId: bucket.id, parentId: accountId, unassignedId: unassigned.id };
  }
  return { lineAccountId: unassigned.id, parentId: accountId, unassignedId: unassigned.id };
}

/** A deposit into Unassigned runs the account's allocation rules. */
async function allocateIfDeposit(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  side: LineSide,
  item: ItemRow,
) {
  if (!side.unassignedId || side.lineAccountId !== side.unassignedId || item.amountCents <= 0)
    return;
  await allocateDepositInTx(tx, actor, bookId, {
    parentId: side.parentId,
    unassignedId: side.unassignedId,
    depositCents: item.amountCents,
    date: item.postedDate,
    label: item.payee ?? item.description,
  });
}

async function lockItem(tx: DbOrTx, bookId: string, itemId: string): Promise<ItemRow> {
  if (!z.uuid().safeParse(itemId).success) throw new NotFoundError("That transaction");
  const result = await tx.execute<{ id: string }>(
    sql`select id from bank_transactions where id = ${itemId} and book_id = ${bookId} for update`,
  );
  if (!result.rows[0]) throw new NotFoundError("That transaction");
  const [row] = await tx.select().from(bankTransactions).where(eq(bankTransactions.id, itemId));
  return row!;
}

function assertReviewable(item: ItemRow) {
  if (item.status === "pending") {
    throw new UserFacingError(
      "This transaction is still pending. It can be approved once it clears.",
    );
  }
  if (item.status === "posted") throw new UserFacingError("This transaction is already recorded.");
  if (item.status !== "review") {
    throw new UserFacingError("This transaction isn't waiting for review any more.");
  }
}

async function markPosted(
  tx: DbOrTx,
  actor: Actor,
  item: ItemRow,
  entryId: string,
  method: "approved" | "transfer" | "linked" | "payment",
) {
  await tx
    .update(bankTransactions)
    .set({ status: "posted", entryId, postMethod: method, duplicateOfId: null })
    .where(eq(bankTransactions.id, item.id));
  await recordAudit(tx, {
    bookId: item.bookId,
    userId: actor.userId,
    entityType: "bank_transaction",
    entityId: item.id,
    action: "approve",
    after: { entryId, method, amountCents: item.amountCents, description: item.description },
  });
}

const splitSchema = z.object({
  accountId: z.string().min(1, "Pick an account for every split line."),
  amount: z.string(),
  memo: z.string().trim().max(500).default(""),
  /** The split line's class, when the book tracks classes. */
  classId: z.string().default(""),
});

const approveSchema = z.object({
  /** One account for the whole amount... */
  accountId: z.string().optional(),
  /** ...or several split lines that add up to it. */
  splits: z.array(splitSchema).max(100).optional(),
  payee: z.string().trim().max(200).optional(),
  memo: z.string().trim().max(500).optional(),
  /** Save "this payee goes to this account" as a rule. */
  saveRule: z.boolean().optional(),
  /** For an account with buckets: which bucket the money comes from or goes to. */
  bucketId: z.string().optional(),
  /** The category line's class; "" for none. Left out, a rule's class is used. */
  classId: z.string().optional(),
});

export type ApproveInput = z.input<typeof approveSchema>;

/**
 * Approves one transaction from For review: posts a journal entry with the
 * bank line and one offset line (or several, for a split).
 */
export async function approveItem(
  db: Database,
  actor: Actor,
  bookId: string,
  itemId: string,
  raw: unknown,
) {
  const parsed = approveSchema.safeParse(raw);
  if (!parsed.success) throw new UserFacingError(parsed.error.issues[0]!.message);
  const input = parsed.data;
  return db.transaction(async (tx) => {
    await loadBookForPosting(tx, bookId);
    const item = await lockItem(tx, bookId, itemId);
    assertReviewable(item);
    const size = Math.abs(item.amountCents);

    const side = await bankLineAccount(
      tx,
      item.accountId,
      input.bucketId || item.suggestedBucketId,
    );
    const lines: DraftLine[] = [
      { accountId: side.lineAccountId, ...bankSide(item.amountCents), memo: "" },
    ];
    if (input.splits && input.splits.length > 0) {
      let total = 0;
      for (const [i, s] of input.splits.entries()) {
        let cents: number;
        try {
          cents = parseCents(s.amount);
        } catch {
          throw new UserFacingError(`Split line ${i + 1}: enter an amount.`, "splits");
        }
        if (cents <= 0) {
          throw new UserFacingError(`Split line ${i + 1}: amounts must be above zero.`, "splits");
        }
        total += cents;
        lines.push({
          accountId: s.accountId,
          ...offsetSide(item.amountCents, cents),
          memo: s.memo,
          classId: s.classId,
        });
      }
      if (total !== size) {
        throw new UserFacingError(
          `The split lines add up to ${formatCents(total)} but the transaction is ${formatCents(size)}. ${total > size ? "Remove" : "Add"} ${formatCents(Math.abs(size - total))}.`,
          "splits",
        );
      }
    } else {
      const accountId = input.accountId || item.suggestedAccountId;
      if (!accountId) throw new UserFacingError("Pick a category first.", "accountId");
      lines.push({
        accountId,
        ...offsetSide(item.amountCents, size),
        memo: "",
        classId: input.classId ?? item.suggestedClassId ?? "",
      });
    }
    if (
      lines
        .slice(1)
        .some((l) => l.accountId === item.accountId || l.accountId === side.lineAccountId)
    ) {
      throw new UserFacingError(
        "The category can't be the same account the transaction is on.",
        "accountId",
      );
    }
    const validated = await validateLines(tx, bookId, lines);
    const text = bankText(item.description, item.payee);
    const matched =
      input.payee === undefined && !item.suggestedPayee
        ? (await payeesForBankText(tx, bookId, [text])).get(text)
        : undefined;
    const payee =
      (input.payee ?? item.suggestedPayee ?? matched?.name ?? item.payee ?? item.description) ||
      null;
    const memo = (input.memo ?? item.suggestedMemo ?? "") || null;
    // A name joins the Payees list unless it's just the bank's description: the bank's
    // own payee field ("Costco") and names you choose count.
    const chosen =
      Boolean(payee) &&
      cleanPayeeName(payee ?? "").toLowerCase() !== cleanPayeeName(item.description).toLowerCase();
    const entry = await createEntry(tx, {
      actor,
      bookId,
      kind: "bank",
      entryDate: item.postedDate,
      payee,
      memo,
      lines: validated,
      changeNote: "Approved from review",
      createPayee: chosen,
    });
    await markPosted(tx, actor, item, entry.id, "approved");
    await allocateIfDeposit(tx, actor, bookId, side, item);
    if (entry.payeeId) {
      // Next time this store's text shows up, it's this payee.
      await learnPayeeMatch(tx, bookId, text, entry.payeeId);
      if (lines.length === 2) await setDefaultIfMissing(tx, entry.payeeId, lines[1]!.accountId);
    }

    let ruleCreated = false;
    if (input.saveRule && lines.length === 2 && payee) {
      ruleCreated = await saveRuleForPayee(
        tx,
        actor,
        bookId,
        item,
        lines[1]!.accountId,
        payee,
        validated[1]?.classId ?? null,
      );
    }
    return { entry, ruleCreated };
  });
}

/** Creates "payee is X: use this account" unless an equivalent rule exists. */
async function saveRuleForPayee(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  item: ItemRow,
  accountId: string,
  payee: string,
  classId: string | null,
): Promise<boolean> {
  const match = payeeKey({ payee: item.payee, description: item.description });
  const conditions = {
    text: { field: item.payee ? "payee" : "description", op: "equals", value: match },
    direction: item.amountCents < 0 ? "outflow" : "inflow",
  };
  const actions = {
    offsetAccountId: accountId,
    payee: payee !== match ? payee : null,
    transfer: false,
    ...(classId ? { classId } : {}),
  };
  const existing = await tx
    .select({ id: bankRules.id })
    .from(bankRules)
    .where(
      and(
        eq(bankRules.bookId, bookId),
        sql`${bankRules.conditions} @> ${JSON.stringify({ text: { value: match } })}::jsonb`,
      ),
    )
    .limit(1);
  if (existing.length > 0) return false;
  const next = await tx.execute<{ p: number }>(
    sql`select coalesce(max(priority), 0) + 1 as p from bank_rules where book_id = ${bookId}`,
  );
  const [rule] = await tx
    .insert(bankRules)
    .values({
      bookId,
      name: payee.slice(0, 100),
      priority: Number(next.rows[0]!.p),
      conditions,
      actions,
    })
    .returning();
  await recordAudit(tx, {
    bookId,
    userId: actor.userId,
    entityType: "bank_rule",
    entityId: rule!.id,
    action: "create",
    after: rule,
  });
  await applyRules(tx, bookId);
  return true;
}

/**
 * Approves every listed transaction that has a suggested category, each in
 * its own transaction so one problem doesn't block the rest.
 */
export type Decision =
  | { id: string; kind: "account"; accountId?: string; payee?: string; classId?: string }
  | { id: string; kind: "transfer"; partnerId: string }
  | { id: string; kind: "link"; entryId: string }
  | { id: string; kind: "payment"; documentIds: string[] };

/**
 * Approves several transactions, each in its own database transaction so one
 * problem doesn't block the rest. A transfer pair counts once even when both
 * sides are selected.
 */
export async function applyDecisions(
  db: Database,
  actor: Actor,
  bookId: string,
  decisions: Decision[],
) {
  const results = { approved: 0, skipped: [] as Array<{ id: string; reason: string }> };
  const done = new Set<string>();
  for (const d of decisions.slice(0, 500)) {
    if (done.has(d.id)) continue;
    try {
      if (d.kind === "transfer") {
        await approveTransfer(db, actor, bookId, d.id, { partnerId: d.partnerId });
        done.add(d.partnerId);
      } else if (d.kind === "link") {
        await linkToEntry(db, actor, bookId, d.id, d.entryId);
      } else if (d.kind === "payment") {
        await recordPaymentFromReview(db, actor, bookId, d.id, { documentIds: d.documentIds });
      } else {
        await approveItem(db, actor, bookId, d.id, {
          accountId: d.accountId,
          payee: d.payee,
          classId: d.classId,
        });
      }
      done.add(d.id);
      results.approved += 1;
    } catch (err) {
      if (err instanceof UserFacingError) results.skipped.push({ id: d.id, reason: err.message });
      else throw err;
    }
  }
  return results;
}

/** Approves each listed transaction with its suggested category. */
export async function bulkApprove(db: Database, actor: Actor, bookId: string, itemIds: string[]) {
  return applyDecisions(
    db,
    actor,
    bookId,
    [...new Set(itemIds)].map((id) => ({ id, kind: "account" as const })),
  );
}

const transferSchema = z.object({
  partnerId: z.string(),
  /** For a transfer between books: the account standing for the other book, in each book. */
  counterpartAccountId: z.string().optional(),
  partnerCounterpartAccountId: z.string().optional(),
  bucketId: z.string().optional(),
  memo: z.string().trim().max(500).optional(),
});

/**
 * Records a matched pair as a transfer. In one book it is a single entry
 * between the two accounts. When the other side is still pending at its bank
 * (in the same book), the entry is recorded now from this side alone, and the
 * other side links to it on its own once it clears (linkRecordedTransfers). Across books each book posts its own side against
 * the account that stands for the other book, and the two entries share a
 * transfer group so each can point at the other.
 */
export async function approveTransfer(
  db: Database,
  actor: Actor,
  bookId: string,
  itemId: string,
  raw: unknown,
) {
  const parsed = transferSchema.safeParse(raw);
  if (!parsed.success) throw new UserFacingError(parsed.error.issues[0]!.message);
  const input = parsed.data;
  if (!z.uuid().safeParse(input.partnerId).success) throw new NotFoundError("The other side");

  // Which book is the partner in? Check access before locking anything.
  const [partnerRef] = await db
    .select({ bookId: bankTransactions.bookId })
    .from(bankTransactions)
    .where(eq(bankTransactions.id, input.partnerId));
  if (!partnerRef) throw new NotFoundError("The other side");
  const otherBookId = partnerRef.bookId;
  if (otherBookId !== bookId) await requireBookAccess(db, actor.userId, otherBookId, "editor");

  return db.transaction(async (tx) => {
    // Lock books, then items, in a fixed order so two people can't deadlock.
    const bookIds = [...new Set([bookId, otherBookId])].sort();
    const locked = new Map<string, { id: string; startDate: string }>();
    for (const id of bookIds) locked.set(id, await loadBookForPosting(tx, id));
    const [firstId, secondId] = [itemId, input.partnerId].sort();
    const lockedItems = new Map<string, ItemRow>();
    for (const id of [firstId!, secondId!]) {
      const owner = id === itemId ? bookId : otherBookId;
      lockedItems.set(id, await lockItem(tx, owner, id));
    }
    const item = lockedItems.get(itemId)!;
    const partner = lockedItems.get(input.partnerId)!;
    assertReviewable(item);
    const partnerPending = partner.status === "pending" && otherBookId === bookId;
    if (!partnerPending) assertReviewable(partner);
    if (item.amountCents !== -partner.amountCents) {
      throw new UserFacingError(
        "These two transactions aren't equal and opposite, so they can't be one transfer.",
      );
    }
    if (item.accountId === partner.accountId) {
      throw new UserFacingError("Both transactions are on the same account.");
    }
    const memo = input.memo || null;

    const itemSide = await bankLineAccount(tx, item.accountId, input.bucketId);
    const partnerSide = await bankLineAccount(tx, partner.accountId, undefined);
    if (otherBookId === bookId) {
      const outflow = item.amountCents < 0 ? item : partner;
      const lines = await validateLines(tx, bookId, [
        { accountId: itemSide.lineAccountId, ...bankSide(item.amountCents), memo: "" },
        { accountId: partnerSide.lineAccountId, ...bankSide(partner.amountCents), memo: "" },
      ]);
      const entry = await createEntry(tx, {
        actor,
        bookId,
        kind: "transfer",
        entryDate: outflow.postedDate,
        memo: memo ?? "Transfer",
        lines,
        changeNote: "Matched transfer",
      });
      await markPosted(tx, actor, item, entry.id, "transfer");
      if (!partnerPending) await markPosted(tx, actor, partner, entry.id, "transfer");
      await allocateIfDeposit(tx, actor, bookId, itemSide, item);
      await allocateIfDeposit(tx, actor, bookId, partnerSide, partner);
      return { entries: [entry] };
    }

    const mine = await counterpartFor(tx, bookId, otherBookId, input.counterpartAccountId);
    const theirs = await counterpartFor(tx, otherBookId, bookId, input.partnerCounterpartAccountId);
    if (!mine || !theirs) {
      throw new UserFacingError(
        "Pick the account that stands for the other book on each side (for example Owner Contribution in a business, or Investment in the business at home).",
        "counterpart",
      );
    }
    const [bookNames] = [
      await tx
        .select({ id: books.id, name: books.name })
        .from(books)
        .where(inArray(books.id, [bookId, otherBookId])),
    ];
    const nameOf = (id: string) => bookNames.find((b) => b.id === id)?.name ?? "the other book";
    const groupId = randomUUID();
    const entries = [];
    for (const [side, book, other, counterpart, lineSide] of [
      [item, bookId, otherBookId, mine, itemSide],
      [partner, otherBookId, bookId, theirs, partnerSide],
    ] as const) {
      const lines = await validateLines(tx, book, [
        { accountId: lineSide.lineAccountId, ...bankSide(side.amountCents), memo: "" },
        {
          accountId: counterpart,
          ...offsetSide(side.amountCents, Math.abs(side.amountCents)),
          memo: "",
        },
      ]);
      const entry = await createEntry(tx, {
        actor,
        bookId: book,
        kind: "transfer",
        entryDate: side.postedDate,
        payee: nameOf(other),
        memo: memo ?? `Transfer ${side.amountCents < 0 ? "to" : "from"} ${nameOf(other)}`,
        lines,
        transferGroupId: groupId,
        changeNote: "Matched transfer between books",
      });
      await markPosted(tx, actor, side, entry.id, "transfer");
      await allocateIfDeposit(tx, actor, book, lineSide, side);
      await tx
        .insert(bookCounterparts)
        .values({ bookId: book, otherBookId: other, accountId: counterpart })
        .onConflictDoUpdate({
          target: [bookCounterparts.bookId, bookCounterparts.otherBookId],
          set: { accountId: counterpart, updatedAt: sql`now()` },
        });
      entries.push(entry);
    }
    return { entries };
  });
}

/** The chosen (or remembered) account in `bookId` that stands for `otherBookId`. */
async function counterpartFor(
  tx: DbOrTx,
  bookId: string,
  otherBookId: string,
  chosen: string | undefined,
): Promise<string | null> {
  if (chosen) {
    if (!z.uuid().safeParse(chosen).success) return null;
    const [a] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(and(eq(accounts.id, chosen), eq(accounts.bookId, bookId)));
    if (!a) throw new UserFacingError("That account isn't in the right book.", "counterpart");
    return a.id;
  }
  const [saved] = await tx
    .select({ accountId: bookCounterparts.accountId })
    .from(bookCounterparts)
    .where(and(eq(bookCounterparts.bookId, bookId), eq(bookCounterparts.otherBookId, otherBookId)));
  return saved?.accountId ?? null;
}

/**
 * Links a transaction to an entry that already records it (typed by hand, or
 * the other side of a transfer that was categorized from one account only).
 */
export async function linkToEntry(
  db: Database,
  actor: Actor,
  bookId: string,
  itemId: string,
  entryId: string,
) {
  if (!z.uuid().safeParse(entryId).success) throw new NotFoundError("That journal entry");
  return db.transaction(async (tx) => {
    await loadBookForPosting(tx, bookId);
    const item = await lockItem(tx, bookId, itemId);
    assertReviewable(item);
    const candidates = await linkCandidates(tx, bookId, [item]);
    if (!candidates.get(item.id)?.some((c) => c.entryId === entryId)) {
      throw new UserFacingError(
        "That entry doesn't record this amount on this account, or it already matches another bank transaction.",
      );
    }
    await markPosted(tx, actor, item, entryId, "linked");
  });
}

const reviewPaymentSchema = z.object({
  /** Pay these documents in full... */
  documentIds: z.array(z.string()).max(50).optional(),
  /** ...or apply these amounts (a partial payment). */
  applications: z
    .array(z.object({ documentId: z.string(), amount: z.string() }))
    .max(50)
    .optional(),
  bucketId: z.string().optional(),
});

/**
 * Records a bank deposit as money received on invoices, or a withdrawal as a
 * payment of bills. The payment's entry is the bank transaction's entry, so the
 * money is counted once: it clears Receivable (or Payable) instead of being
 * income (or an expense) a second time. What is applied has to add up to the
 * bank's amount exactly.
 */
export async function recordPaymentFromReview(
  db: Database,
  actor: Actor,
  bookId: string,
  itemId: string,
  raw: unknown,
) {
  const parsed = reviewPaymentSchema.safeParse(raw);
  if (!parsed.success) throw new UserFacingError(parsed.error.issues[0]!.message);
  const input = parsed.data;
  return db.transaction(async (tx) => {
    await loadBookForPosting(tx, bookId);
    const item = await lockItem(tx, bookId, itemId);
    assertReviewable(item);
    const kind = item.amountCents > 0 ? "received" : "made";
    const docKind = kind === "received" ? "invoice" : "bill";
    const size = Math.abs(item.amountCents);
    const open = await openDocuments(tx, bookId, docKind);
    let applications: { documentId: string; amount: string }[];
    if (input.applications?.length) {
      applications = input.applications;
    } else {
      const ids = input.documentIds ?? [];
      applications = ids.map((id) => {
        const doc = open.find((d) => d.id === id);
        if (!doc) {
          throw new UserFacingError(
            `That ${docKind} isn't open any more, or isn't ${kind === "received" ? "an invoice" : "a bill"}.`,
          );
        }
        return { documentId: id, amount: centsText(doc.balanceCents) };
      });
    }
    const docs = applications.map((a) => open.find((d) => d.id === a.documentId));
    if (applications.length === 0 || docs.some((d) => !d)) {
      throw new UserFacingError(`Pick the ${docKind}s this pays.`);
    }
    const payeeIds = new Set(docs.map((d) => d!.payeeId));
    if (payeeIds.size > 1) {
      throw new UserFacingError(
        `One payment can only pay ${docKind}s of one ${docKind === "invoice" ? "customer" : "vendor"}.`,
      );
    }
    let total = 0;
    for (const a of applications) {
      try {
        total += parseCents(a.amount);
      } catch {
        throw new UserFacingError("Enter amounts like 125 or 82.50.");
      }
    }
    if (total !== size) {
      throw new UserFacingError(
        `The ${docKind}s add up to ${formatCents(total)} but the bank shows ${formatCents(size)}. A payment has to match the bank's amount exactly.`,
      );
    }
    const side = await bankLineAccount(
      tx,
      item.accountId,
      input.bucketId || item.suggestedBucketId,
    );
    const { payment, entry } = await postPaymentInTx(tx, actor, bookId, {
      kind,
      payeeId: docs[0]!.payeeId,
      paymentDate: item.postedDate,
      accountId: item.accountId,
      moneyLineAccountId: side.lineAccountId,
      reference: null,
      memo: null,
      applications,
    });
    await markPosted(tx, actor, item, entry.id, "payment");
    await allocateIfDeposit(tx, actor, bookId, side, item);
    // Next time this bank text shows up, it's this customer or vendor.
    await learnPayeeMatch(tx, bookId, bankText(item.description, item.payee), payment.payeeId);
    return { payment, entry, numbers: docs.map((d) => d!.number) };
  });
}

export async function excludeItem(db: Database, actor: Actor, bookId: string, itemId: string) {
  return db.transaction(async (tx) => {
    const item = await lockItem(tx, bookId, itemId);
    if (item.status !== "review" && item.status !== "pending") {
      throw new UserFacingError("Only transactions waiting for review can be excluded.");
    }
    await tx
      .update(bankTransactions)
      .set({ status: "excluded" })
      .where(eq(bankTransactions.id, itemId));
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "bank_transaction",
      entityId: itemId,
      action: "exclude",
      before: { status: item.status },
      after: { description: item.description, amountCents: item.amountCents },
    });
  });
}

export async function restoreItem(db: Database, actor: Actor, bookId: string, itemId: string) {
  return db.transaction(async (tx) => {
    const item = await lockItem(tx, bookId, itemId);
    if (item.status !== "excluded") throw new UserFacingError("That transaction isn't excluded.");
    await tx
      .update(bankTransactions)
      .set({ status: "review", duplicateOfId: null })
      .where(eq(bankTransactions.id, itemId));
    await applyRules(tx, bookId, [itemId]);
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "bank_transaction",
      entityId: itemId,
      action: "restore",
      after: { description: item.description, amountCents: item.amountCents },
    });
  });
}

/** "Not a duplicate": clears the flag so it can be approved normally. */
export async function keepBoth(db: Database, actor: Actor, bookId: string, itemId: string) {
  return db.transaction(async (tx) => {
    const item = await lockItem(tx, bookId, itemId);
    if (!item.duplicateOfId) return;
    await tx
      .update(bankTransactions)
      .set({ duplicateOfId: null })
      .where(eq(bankTransactions.id, itemId));
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "bank_transaction",
      entityId: itemId,
      action: "update",
      after: { notDuplicateOf: item.duplicateOfId },
    });
  });
}

// ---------------------------------------------------------------------------
// Reading the queue
// ---------------------------------------------------------------------------

export const LINK_WINDOW_DAYS = 5;

export type LinkCandidate = {
  entryId: string;
  entryNumber: number;
  entryDate: string;
  payee: string | null;
  memo: string | null;
};

/**
 * Existing entries that already record each item: a current line on the same
 * account for the same net amount, a few days apart, not yet matched to
 * another bank transaction on that account, and not reversed.
 */
export async function linkCandidates(
  db: DbOrTx,
  bookId: string,
  items: Pick<ItemRow, "id" | "accountId" | "amountCents" | "postedDate">[],
): Promise<Map<string, LinkCandidate[]>> {
  const out = new Map<string, LinkCandidate[]>();
  if (items.length === 0) return out;
  const accountIds = [...new Set(items.map((i) => i.accountId))];
  const result = await db.execute<{
    entry_id: string;
    entry_number: number;
    entry_date: string;
    entry_payee: string | null;
    entry_memo: string | null;
    account_id: string;
    net: string;
  }>(sql`
    select l.entry_id, l.entry_number, l.entry_date::text as entry_date, l.entry_payee, l.entry_memo,
           coalesce(case when a.is_bucket then a.parent_account_id end, l.account_id) as account_id,
           sum(l.net_cents)::text as net
    from ledger_lines l
    join accounts a on a.id = l.account_id
    where l.book_id = ${bookId}
      and coalesce(case when a.is_bucket then a.parent_account_id end, l.account_id)
          = any(${uuidArray(accountIds)})
      and l.entry_kind not in ('reversal', 'opening_balance')
      and not exists (select 1 from journal_entries r where r.reverses_entry_id = l.entry_id)
      and not exists (
        select 1 from bank_transactions b
        where b.entry_id = l.entry_id
          and b.account_id = coalesce(case when a.is_bucket then a.parent_account_id end, l.account_id)
      )
    group by l.entry_id, l.entry_number, l.entry_date, l.entry_payee, l.entry_memo,
             coalesce(case when a.is_bucket then a.parent_account_id end, l.account_id)
  `);
  const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 86_400_000;
  for (const item of items) {
    const matches = result.rows
      .filter(
        (r) =>
          r.account_id === item.accountId &&
          Number(r.net) === item.amountCents &&
          Math.abs(day(r.entry_date) - day(item.postedDate)) <= LINK_WINDOW_DAYS,
      )
      .sort(
        (a, b) =>
          Math.abs(day(a.entry_date) - day(item.postedDate)) -
          Math.abs(day(b.entry_date) - day(item.postedDate)),
      )
      .slice(0, 3)
      .map((r) => ({
        entryId: r.entry_id,
        entryNumber: Number(r.entry_number),
        entryDate: r.entry_date,
        payee: r.entry_payee,
        memo: r.entry_memo,
      }));
    if (matches.length) out.set(item.id, matches);
  }
  return out;
}

/**
 * Links transactions that just arrived (or just cleared) to a transfer already
 * recorded from the other account: the usual case is a card payment, added
 * from checking while the card still showed it as pending. Only a transfer
 * entry whose other side came from that account's bank qualifies, and only
 * when exactly one does, so nothing is guessed.
 */
export async function linkRecordedTransfers(tx: DbOrTx, bookId: string, itemIds: string[]) {
  if (itemIds.length === 0) return 0;
  const items = await tx
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.bookId, bookId),
        inArray(bankTransactions.id, itemIds),
        eq(bankTransactions.status, "review"),
        isNull(bankTransactions.duplicateOfId),
      ),
    );
  if (items.length === 0) return 0;
  const candidates = await linkCandidates(tx, bookId, items);
  const entryIds = [...new Set([...candidates.values()].flat().map((c) => c.entryId))];
  if (entryIds.length === 0) return 0;
  const recorded = await tx
    .select({ entryId: bankTransactions.entryId, accountId: bankTransactions.accountId })
    .from(bankTransactions)
    .innerJoin(journalEntries, eq(journalEntries.id, bankTransactions.entryId))
    .where(
      and(
        inArray(bankTransactions.entryId, entryIds),
        eq(bankTransactions.status, "posted"),
        eq(bankTransactions.postMethod, "transfer"),
        eq(journalEntries.kind, "transfer"),
      ),
    );
  let linked = 0;
  const taken = new Set<string>();
  for (const item of items) {
    const fits = (candidates.get(item.id) ?? []).filter(
      (c) =>
        !taken.has(c.entryId) &&
        recorded.some((r) => r.entryId === c.entryId && r.accountId !== item.accountId),
    );
    if (fits.length !== 1) continue;
    taken.add(fits[0]!.entryId);
    await markPosted(tx, { userId: null as unknown as string }, item, fits[0]!.entryId, "linked");
    linked += 1;
  }
  return linked;
}

export type PaymentMatch = {
  payeeId: string;
  payeeName: string;
  documents: { id: string; number: string; dueDate: string; balanceCents: number }[];
  /** The bank text names this customer or vendor (or was learned to mean them). */
  payeeMatched: boolean;
};

/** Lowercase words of a name, for spotting it in bank text. */
const nameWords = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !["inc", "llc", "the", "and", "ltd", "corp", "co"].includes(w));

/**
 * Open invoices or bills a bank transaction could be paying: one document whose
 * balance is the bank's amount, or several of one customer's (or vendor's) that
 * add up to it. Ones whose customer or vendor the bank text names come first.
 * Nothing is chosen for you; the queue only offers these.
 */
export async function paymentMatchesFor(
  db: DbOrTx,
  bookId: string,
  items: Pick<ItemRow, "id" | "amountCents" | "postedDate" | "description" | "payee">[],
  learned: Map<string, PayeeRef> = new Map(),
): Promise<Map<string, PaymentMatch[]>> {
  const out = new Map<string, PaymentMatch[]>();
  if (items.length === 0) return out;
  const [invoices, bills] = await Promise.all([
    openDocuments(db, bookId, "invoice"),
    openDocuments(db, bookId, "bill"),
  ]);
  if (invoices.length === 0 && bills.length === 0) return out;
  for (const item of items) {
    const pool = (item.amountCents > 0 ? invoices : bills).filter(
      (d) => d.issueDate <= item.postedDate,
    );
    if (pool.length === 0) continue;
    const size = Math.abs(item.amountCents);
    const text = bankText(item.description, item.payee).toLowerCase();
    const learnedId = learned.get(bankText(item.description, item.payee))?.id;
    const named = (payeeId: string, payeeName: string) =>
      payeeId === learnedId ||
      (() => {
        const words = nameWords(payeeName);
        return words.length > 0 && words.every((w) => text.includes(w));
      })();
    const matches: PaymentMatch[] = [];
    for (const d of pool.filter((d) => d.balanceCents === size)) {
      matches.push({
        payeeId: d.payeeId,
        payeeName: d.payeeName,
        documents: [
          { id: d.id, number: d.number, dueDate: d.dueDate, balanceCents: d.balanceCents },
        ],
        payeeMatched: named(d.payeeId, d.payeeName),
      });
    }
    // All of one payee's open documents together, when that is the amount.
    const byPayee = new Map<string, typeof pool>();
    for (const d of pool) byPayee.set(d.payeeId, [...(byPayee.get(d.payeeId) ?? []), d]);
    for (const docs of byPayee.values()) {
      if (docs.length < 2 || docs.length > 20) continue;
      if (docs.reduce((n, d) => n + d.balanceCents, 0) !== size) continue;
      matches.push({
        payeeId: docs[0]!.payeeId,
        payeeName: docs[0]!.payeeName,
        documents: docs.map((d) => ({
          id: d.id,
          number: d.number,
          dueDate: d.dueDate,
          balanceCents: d.balanceCents,
        })),
        payeeMatched: named(docs[0]!.payeeId, docs[0]!.payeeName),
      });
    }
    matches.sort(
      (a, b) =>
        Number(b.payeeMatched) - Number(a.payeeMatched) ||
        a.documents.length - b.documents.length ||
        a.documents[0]!.dueDate.localeCompare(b.documents[0]!.dueDate),
    );
    if (matches.length) out.set(item.id, matches.slice(0, 4));
  }
  return out;
}

export type QueueTab = "review" | "pending" | "posted" | "excluded";

export type QueueItem = {
  id: string;
  accountId: string;
  accountName: string;
  source: string;
  postedDate: string;
  amountCents: number;
  description: string;
  payee: string | null;
  bankMemo: string | null;
  status: BankTxStatus;
  entryId: string | null;
  entryNumber: number | null;
  entryKind: string | null;
  postMethod: string | null;
  suggestedAccountId: string | null;
  suggestedBucketId: string | null;
  suggestedPayee: string | null;
  suggestedMemo: string | null;
  suggestedTransfer: boolean;
  suggestedClassId: string | null;
  suggestedRuleName: string | null;
  /** The payee this bank text was learned to mean, with its usual category. */
  payeeMatch: PayeeRef | null;
  duplicateOf: { id: string; postedDate: string; description: string; status: string } | null;
  transfer: {
    id: string;
    bookId: string;
    bookName: string;
    accountName: string;
    postedDate: string;
    /** The other side hasn't cleared at its bank yet; it links to the entry once it does. */
    pending: boolean;
    /** Saved accounts that stand for the other book, if any. */
    counterpartAccountId: string | null;
    partnerCounterpartAccountId: string | null;
  } | null;
  linkCandidates: LinkCandidate[];
  /** Open invoices (for a deposit) or bills (for a withdrawal) this could pay. */
  paymentMatches: PaymentMatch[];
  attachmentCount: number;
  /** What your history says, when no rule decides: a confident guess, and likely picks. */
  guess: LearnedGuess | null;
  likely: string[];
};

export async function queueCounts(db: DbOrTx, bookId: string): Promise<Record<QueueTab, number>> {
  const rows = await db
    .select({ status: bankTransactions.status, n: sql<number>`count(*)::int` })
    .from(bankTransactions)
    .where(eq(bankTransactions.bookId, bookId))
    .groupBy(bankTransactions.status);
  const counts: Record<QueueTab, number> = { review: 0, pending: 0, posted: 0, excluded: 0 };
  for (const r of rows) {
    if (r.status in counts) counts[r.status as QueueTab] = Number(r.n);
  }
  return counts;
}

export async function listQueue(
  db: DbOrTx,
  userId: string,
  bookId: string,
  tab: QueueTab,
  options: { accountId?: string; limit?: number } = {},
): Promise<QueueItem[]> {
  const limit = Math.min(options.limit ?? 300, 1000);
  const filters = [eq(bankTransactions.bookId, bookId), eq(bankTransactions.status, tab)];
  if (options.accountId && z.uuid().safeParse(options.accountId).success) {
    filters.push(eq(bankTransactions.accountId, options.accountId));
  }
  const rows = await db
    .select({
      item: bankTransactions,
      accountName: accounts.name,
      entryNumber: journalEntries.entryNumber,
      entryKind: journalEntries.kind,
      ruleName: bankRules.name,
      attachmentCount: sql<number>`(select count(*)::int from attachments t where t.bank_transaction_id = ${bankTransactions.id})`,
    })
    .from(bankTransactions)
    .innerJoin(accounts, eq(accounts.id, bankTransactions.accountId))
    .leftJoin(journalEntries, eq(journalEntries.id, bankTransactions.entryId))
    .leftJoin(bankRules, eq(bankRules.id, bankTransactions.suggestedRuleId))
    .where(and(...filters))
    .orderBy(
      tab === "posted" || tab === "excluded"
        ? desc(bankTransactions.postedDate)
        : asc(bankTransactions.postedDate),
      asc(bankTransactions.createdAt),
    )
    .limit(limit);

  const dupIds = rows.map((r) => r.item.duplicateOfId).filter((v): v is string => Boolean(v));
  const dups = dupIds.length
    ? await db
        .select({
          id: bankTransactions.id,
          postedDate: bankTransactions.postedDate,
          description: bankTransactions.description,
          status: bankTransactions.status,
        })
        .from(bankTransactions)
        .where(inArray(bankTransactions.id, dupIds))
    : [];
  const dupById = new Map(dups.map((d) => [d.id, d]));

  let transfers = new Map<string, MatchItem>();
  let links = new Map<string, LinkCandidate[]>();
  const partnerInfo = new Map<string, { bookName: string; accountName: string }>();
  const counterparts = new Map<string, string>();
  if (tab === "review") {
    const pool = await transferPool(db, userId);
    transfers = pairTransfers(pool.items);
    for (const [id, info] of pool.info) partnerInfo.set(id, info);
    const saved = await db
      .select()
      .from(bookCounterparts)
      .where(or(eq(bookCounterparts.bookId, bookId), eq(bookCounterparts.otherBookId, bookId)));
    for (const c of saved) counterparts.set(`${c.bookId}|${c.otherBookId}`, c.accountId);
    links = await linkCandidates(
      db,
      bookId,
      rows.map((r) => r.item),
    );
  }

  // Learn from what you've already added, on this server; only the review tab needs it.
  const learner = tab === "review" && rows.length > 0 ? await bookLearner(db, bookId) : null;
  const payeeMatches =
    tab === "review"
      ? await payeesForBankText(
          db,
          bookId,
          rows.map((r) => bankText(r.item.description, r.item.payee)),
        )
      : new Map<string, PayeeRef>();

  const paymentMatches =
    tab === "review"
      ? await paymentMatchesFor(
          db,
          bookId,
          rows.map((r) => r.item),
          payeeMatches,
        )
      : new Map<string, PaymentMatch[]>();

  return rows.map(({ item, accountName, entryNumber, entryKind, ruleName, attachmentCount }) => {
    const partner = transfers.get(item.id);
    const learned =
      learner && !item.suggestedAccountId && !item.suggestedTransfer
        ? learner.guess(
            {
              text: bankText(item.description, item.payee),
              amountCents: item.amountCents,
              bankAccountId: item.accountId,
            },
            item.accountId,
          )
        : null;
    const dup = item.duplicateOfId ? dupById.get(item.duplicateOfId) : undefined;
    return {
      id: item.id,
      accountId: item.accountId,
      accountName,
      // PDF statement rows are stored as file imports with a pdf: fingerprint.
      source: item.source === "csv" && item.externalId?.startsWith("pdf:") ? "pdf" : item.source,
      postedDate: item.postedDate,
      amountCents: item.amountCents,
      description: item.description,
      payee: item.payee,
      bankMemo: item.bankMemo,
      status: item.status as BankTxStatus,
      entryId: item.entryId,
      entryNumber: entryNumber ?? null,
      entryKind: entryKind ?? null,
      postMethod: item.postMethod,
      suggestedAccountId: item.suggestedAccountId,
      suggestedBucketId: item.suggestedBucketId,
      suggestedPayee: item.suggestedPayee,
      suggestedMemo: item.suggestedMemo,
      suggestedTransfer: item.suggestedTransfer,
      suggestedClassId: item.suggestedClassId,
      suggestedRuleName: ruleName ?? null,
      payeeMatch: payeeMatches.get(bankText(item.description, item.payee)) ?? null,
      duplicateOf: dup ? { ...dup, status: dup.status } : null,
      transfer: partner
        ? {
            id: partner.id,
            bookId: partner.bookId,
            bookName: partnerInfo.get(partner.id)?.bookName ?? "",
            accountName: partnerInfo.get(partner.id)?.accountName ?? "",
            postedDate: partner.postedDate,
            pending: Boolean(partner.pending),
            counterpartAccountId: counterparts.get(`${bookId}|${partner.bookId}`) ?? null,
            partnerCounterpartAccountId: counterparts.get(`${partner.bookId}|${bookId}`) ?? null,
          }
        : null,
      linkCandidates: links.get(item.id) ?? [],
      paymentMatches: paymentMatches.get(item.id) ?? [],
      attachmentCount: Number(attachmentCount),
      guess: learned?.guess ?? null,
      likely: learned?.likely ?? [],
    };
  });
}

/**
 * Every transaction in review across the books this user can edit, plus the
 * ones still pending at the bank (which can only be the other side), for
 * transfer matching.
 */
async function transferPool(db: DbOrTx, userId: string) {
  const rows = await db
    .select({
      id: bankTransactions.id,
      bookId: bankTransactions.bookId,
      accountId: bankTransactions.accountId,
      amountCents: bankTransactions.amountCents,
      postedDate: bankTransactions.postedDate,
      status: bankTransactions.status,
      bookName: books.name,
      accountName: accounts.name,
    })
    .from(bankTransactions)
    .innerJoin(books, eq(books.id, bankTransactions.bookId))
    .innerJoin(accounts, eq(accounts.id, bankTransactions.accountId))
    .innerJoin(bookMembers, and(eq(bookMembers.bookId, books.id), eq(bookMembers.userId, userId)))
    .where(
      and(
        inArray(bankTransactions.status, ["review", "pending"]),
        isNull(books.archivedAt),
        ne(bookMembers.role, "viewer"),
        isNull(bankTransactions.duplicateOfId),
      ),
    );
  return {
    items: rows.map((r) => ({
      id: r.id,
      bookId: r.bookId,
      accountId: r.accountId,
      amountCents: r.amountCents,
      postedDate: r.postedDate,
      pending: r.status === "pending",
    })),
    info: new Map(rows.map((r) => [r.id, { bookName: r.bookName, accountName: r.accountName }])),
  };
}

export type EntryBankContext = {
  bankTransactions: {
    id: string;
    accountName: string;
    postedDate: string;
    description: string;
    amountCents: number;
    postMethod: string | null;
  }[];
  /** The other side of a transfer between books, when this user can see that book. */
  partners: { entryId: string; entryNumber: number; bookId: string; bookName: string }[];
};

/** The bank transactions an entry records, and its partner entries in other books. */
export async function entryBankContext(
  db: DbOrTx,
  userId: string,
  bookId: string,
  entry: { id: string; transferGroupId: string | null },
): Promise<EntryBankContext> {
  const bank = await db
    .select({
      id: bankTransactions.id,
      accountName: accounts.name,
      postedDate: bankTransactions.postedDate,
      description: bankTransactions.description,
      amountCents: bankTransactions.amountCents,
      postMethod: bankTransactions.postMethod,
    })
    .from(bankTransactions)
    .innerJoin(accounts, eq(accounts.id, bankTransactions.accountId))
    .where(and(eq(bankTransactions.bookId, bookId), eq(bankTransactions.entryId, entry.id)))
    .orderBy(asc(bankTransactions.postedDate));
  const partners = entry.transferGroupId
    ? await db
        .select({
          entryId: journalEntries.id,
          entryNumber: journalEntries.entryNumber,
          bookId: books.id,
          bookName: books.name,
        })
        .from(journalEntries)
        .innerJoin(books, eq(books.id, journalEntries.bookId))
        .innerJoin(
          bookMembers,
          and(eq(bookMembers.bookId, books.id), eq(bookMembers.userId, userId)),
        )
        .where(
          and(
            eq(journalEntries.transferGroupId, entry.transferGroupId),
            ne(journalEntries.id, entry.id),
          ),
        )
    : [];
  return { bankTransactions: bank, partners };
}

/**
 * Undoes an approval made moments ago from review: reverses the entry (and the
 * other book's side of a transfer between books), which sends the bank
 * transactions back to For review. Posted entries are never deleted, so the
 * undo is an honest reversal dated on the same day.
 */
export async function undoApproval(db: Database, actor: Actor, bookId: string, entryId: string) {
  if (!z.uuid().safeParse(entryId).success) throw new NotFoundError("That journal entry");
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.id, entryId), eq(journalEntries.bookId, bookId)));
  if (!entry) throw new NotFoundError("That journal entry");
  if (entry.kind === "payment") {
    // A payment recorded from review: void it, which sends the bank transaction back.
    const payment = await paymentForEntry(db, bookId, entry.id);
    if (!payment) throw new UserFacingError("Only approvals from review can be undone here.");
    await voidPayment(db, actor, bookId, payment.id, { voidDate: entry.entryDate });
    return { books: [bookId] };
  }
  if (entry.kind !== "bank" && entry.kind !== "transfer") {
    throw new UserFacingError("Only approvals from review can be undone here.");
  }
  const targets = [{ bookId, id: entry.id, date: entry.entryDate }];
  if (entry.transferGroupId) {
    const partners = await db
      .select()
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.transferGroupId, entry.transferGroupId),
          ne(journalEntries.id, entry.id),
        ),
      );
    for (const p of partners) {
      await requireBookAccess(db, actor.userId, p.bookId, "editor");
      targets.push({ bookId: p.bookId, id: p.id, date: p.entryDate });
    }
  }
  for (const t of targets) {
    await reverseEntry(db, actor, t.bookId, t.id, {
      entryDate: t.date,
      memo: "Undo of an approval",
    });
  }
  return { books: [...new Set(targets.map((t) => t.bookId))] };
}
