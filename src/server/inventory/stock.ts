import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { formatDay } from "@/lib/dates";
import { formatQuantity } from "@/lib/documents";
import {
  type InventoryMethod,
  type MovementKind,
  compareMovements,
  isInventoryMethod,
  replayCosts,
} from "@/lib/inventory";
import type { ParsedLine } from "@/lib/ledger-math";
import type { DbOrTx } from "../db/client";
import {
  books,
  documentLines,
  documents,
  inventoryAdjustments,
  items,
  journalEntries,
  payees,
  stockMovements,
} from "../db/schema";
import { UserFacingError } from "../errors";
import { createEntry, reverseEntryInTx, reviseDocumentEntryInTx } from "../ledger/service";

/**
 * The stock ledger and the entries it keeps.
 *
 * Every inventory movement comes from a source: a bill line (purchase), an
 * invoice line (sale), or an inventory adjustment line (opening stock, a
 * count, shrinkage, a change in value). Whenever a source changes, its
 * movements are rebuilt, and each item it touches is replayed from its first
 * movement under the book's method (src/lib/inventory.ts). Replaying gives
 * every movement its cost; the sources whose costs changed then get their
 * journal entries brought in line:
 *
 *   bill line         its own bill entry already debits the inventory account at
 *                     the line's amount (a fixed cost; nothing to recompute)
 *   invoice line      the invoice's cost of goods sold entry (kind inventory):
 *                     Dr the item's COGS account (with the line's class)
 *                     Cr the item's inventory account, at the replayed cost
 *   adjustment line   the adjustment's entry (kind inventory): the inventory
 *                     account against the account picked (or Opening Balance
 *                     Equity for opening stock)
 *
 * A changed cost saves a new version of that entry ("Cost recomputed"), so a
 * backdated purchase or sale corrects every later sale's cost, and the old
 * figures stay in each entry's history. An entry left with nothing (its source
 * voided, or no cost left) is reversed on its own date. The database checks at
 * commit that each entry posts exactly its movements' costs (0021_inventory.sql),
 * so the inventory accounts always equal the stock ledger's value.
 *
 * Stock never goes below zero: a change that would leave an item short on any
 * date is refused, naming the date and the sale that would run out.
 */

type Actor = { userId: string };

export type Sources = { documents?: string[]; adjustments?: string[] };

async function bookMethod(tx: DbOrTx, bookId: string): Promise<InventoryMethod> {
  const [b] = await tx
    .select({ method: books.inventoryMethod })
    .from(books)
    .where(eq(books.id, bookId));
  return isInventoryMethod(b?.method) ? b.method : "fifo";
}

/** Item ids with movements from these sources, for recosting after they change. */
export async function itemsOfSources(tx: DbOrTx, sources: Sources): Promise<string[]> {
  const docs = sources.documents ?? [];
  const adjs = sources.adjustments ?? [];
  if (docs.length === 0 && adjs.length === 0) return [];
  const rows = await tx
    .selectDistinct({ itemId: stockMovements.itemId })
    .from(stockMovements)
    .where(
      docs.length && adjs.length
        ? sql`${inArray(stockMovements.documentId, docs)} or ${inArray(stockMovements.adjustmentId, adjs)}`
        : docs.length
          ? inArray(stockMovements.documentId, docs)
          : inArray(stockMovements.adjustmentId, adjs),
    );
  return rows.map((r) => r.itemId);
}

/**
 * Rebuilds the stock movements of an invoice or bill from its current lines
 * (none while it is a draft or void), then recosts every item it touches now
 * or touched before. Call it in the same transaction, after the document and
 * its entry are saved.
 */
export async function syncDocumentStock(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  documentId: string,
  previousItemIds: (string | null)[] = [],
) {
  const before = await itemsOfSources(tx, { documents: [documentId] });
  await tx.delete(stockMovements).where(eq(stockMovements.documentId, documentId));
  const [doc] = await tx.select().from(documents).where(eq(documents.id, documentId));
  if (!doc) return;
  const now: string[] = [];
  if (doc.status !== "draft" && doc.status !== "void") {
    const lines = await tx
      .select({
        id: documentLines.id,
        lineNumber: documentLines.lineNumber,
        quantityMilli: documentLines.quantityMilli,
        amountCents: documentLines.amountCents,
        accountId: documentLines.accountId,
        classId: documentLines.classId,
        itemId: items.id,
        inventoryAccountId: items.inventoryAccountId,
        cogsAccountId: items.expenseAccountId,
      })
      .from(documentLines)
      .innerJoin(items, eq(items.id, documentLines.itemId))
      .where(and(eq(documentLines.documentId, documentId), eq(items.type, "inventory")))
      .orderBy(asc(documentLines.lineNumber));
    if (lines.length > 0) {
      await tx.insert(stockMovements).values(
        lines.map((l) => {
          const sale = doc.kind === "invoice";
          return {
            bookId,
            itemId: l.itemId,
            kind: (sale ? "sale" : "purchase") as MovementKind,
            movementDate: doc.issueDate,
            quantityMilli: sale ? -l.quantityMilli : l.quantityMilli,
            // A purchase comes in at what the bill says; a sale's cost is the method's.
            costCents: sale ? 0 : l.amountCents,
            costSource: sale ? "method" : "fixed",
            documentId,
            documentLineId: l.id,
            sourceCreatedAt: doc.createdAt,
            lineNumber: l.lineNumber,
            entryId: sale ? null : doc.entryId,
            assetAccountId: sale ? l.inventoryAccountId! : l.accountId,
            offsetAccountId: sale ? l.cogsAccountId : null,
            classId: l.classId,
          };
        }),
      );
      now.push(...lines.map((l) => l.itemId));
    }
  }
  const all = [
    ...new Set([...before, ...now, ...previousItemIds.filter((v): v is string => Boolean(v))]),
  ];
  await recostItems(tx, actor, bookId, all, { documents: [documentId] });
}

type MovementRow = typeof stockMovements.$inferSelect;

/** What a movement is, for messages: "INV-1003", "opening stock", "an adjustment". */
async function describeSource(tx: DbOrTx, m: MovementRow): Promise<string> {
  if (m.documentId) {
    const [d] = await tx
      .select({ kind: documents.kind, number: documents.number })
      .from(documents)
      .where(eq(documents.id, m.documentId));
    if (d) return `${d.kind === "invoice" ? "invoice" : "bill"} ${d.number}`;
  }
  return m.kind === "opening" ? "opening stock" : "an inventory adjustment";
}

/**
 * Replays each item's movements under the book's method, stores the costs and
 * running totals, and brings the journal entries of every source whose cost
 * changed (plus `also`, the sources that just changed) in line.
 */
export async function recostItems(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  itemIds: string[],
  also: Sources = {},
) {
  const method = await bookMethod(tx, bookId);
  const touchedDocs = new Set(also.documents ?? []);
  const touchedAdjs = new Set(also.adjustments ?? []);
  for (const itemId of [...new Set(itemIds)].sort()) {
    const rows = await tx.select().from(stockMovements).where(eq(stockMovements.itemId, itemId));
    rows.sort((a, b) =>
      compareMovements(
        {
          date: a.movementDate,
          quantityMilli: a.quantityMilli,
          kind: a.kind as MovementKind,
          sourceCreatedAt: a.sourceCreatedAt.toISOString(),
          sourceId: a.documentId ?? a.adjustmentId ?? "",
          lineNumber: a.lineNumber,
        },
        {
          date: b.movementDate,
          quantityMilli: b.quantityMilli,
          kind: b.kind as MovementKind,
          sourceCreatedAt: b.sourceCreatedAt.toISOString(),
          sourceId: b.documentId ?? b.adjustmentId ?? "",
          lineNumber: b.lineNumber,
        },
      ),
    );
    const result = replayCosts(
      method,
      rows.map((r) => ({
        quantityMilli: r.quantityMilli,
        fixedCostCents: r.costSource === "fixed" ? r.costCents : null,
      })),
    );
    if (result.problem) {
      const m = rows[result.problem.index]!;
      const [item] = await tx
        .select({ name: items.name, unit: items.unit })
        .from(items)
        .where(eq(items.id, itemId));
      const name = item?.name ?? "This item";
      const unit = item?.unit ? ` ${item.unit}` : "";
      const what = await describeSource(tx, m);
      const onHand = `${formatQuantity(result.problem.onHandMilli)}${unit}`;
      throw new UserFacingError(
        result.problem.reason === "short"
          ? `That would leave ${name} short on ${formatDay(m.movementDate)}: ${what} takes ${formatQuantity(-m.quantityMilli)}${unit}, and only ${onHand} would be on hand then. Stock can't go below zero, so record the purchase or opening stock first (or date it earlier).`
          : result.problem.reason === "nothing_to_revalue"
            ? `${name} has nothing on hand on ${formatDay(m.movementDate)}, so its value can't change then.`
            : `That would take ${name}'s value below zero on ${formatDay(m.movementDate)}.`,
        "lines",
      );
    }
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i]!;
      const out = result.rows[i]!;
      if (
        r.costCents === out.costCents &&
        r.position === i + 1 &&
        r.quantityAfterMilli === out.quantityAfterMilli &&
        r.valueAfterCents === out.valueAfterCents
      ) {
        continue;
      }
      await tx
        .update(stockMovements)
        .set({
          costCents: out.costCents,
          position: i + 1,
          quantityAfterMilli: out.quantityAfterMilli,
          valueAfterCents: out.valueAfterCents,
        })
        .where(eq(stockMovements.id, r.id));
      if (r.costCents !== out.costCents && r.costSource === "method") {
        if (r.documentId) touchedDocs.add(r.documentId);
        if (r.adjustmentId) touchedAdjs.add(r.adjustmentId);
      }
    }
  }
  for (const id of [...touchedDocs].sort()) await syncSaleEntry(tx, actor, bookId, id);
  for (const id of [...touchedAdjs].sort()) await syncAdjustmentEntry(tx, actor, bookId, id);
}

/**
 * Creates, revises or reverses an entry the app keeps from the stock ledger.
 * Returns the live entry's id, or null when there is nothing to post.
 */
async function keepDerivedEntry(
  tx: DbOrTx,
  actor: Actor,
  bookId: string,
  args: {
    existingId: string | null;
    entryDate: string;
    payee: string | null;
    memo: string;
    lines: ParsedLine[];
    createdNote: string;
    reversalMemo: string;
  },
): Promise<string | null> {
  let live: { id: string; entryDate: string } | null = null;
  if (args.existingId) {
    const result = await tx.execute<{ id: string; entry_date: string; reversed: boolean }>(sql`
      select e.id, e.entry_date::text as entry_date,
             exists (select 1 from journal_entries r where r.reverses_entry_id = e.id) as reversed
      from journal_entries e where e.id = ${args.existingId}
    `);
    const row = result.rows[0];
    if (row && !row.reversed) live = { id: row.id, entryDate: row.entry_date };
  }
  if (args.lines.length === 0) {
    if (live) {
      // Reversed on its own date, so it never counted: as if it had not been posted.
      await reverseEntryInTx(
        tx,
        actor,
        bookId,
        live.id,
        { entryDate: live.entryDate, memo: args.reversalMemo.slice(0, 500) },
        { forDocument: true },
      );
    }
    return null;
  }
  if (live) {
    // The entry moves with its source's date; the old version stays in its history.
    await reviseDocumentEntryInTx(
      tx,
      actor,
      bookId,
      live.id,
      { entryDate: args.entryDate, payee: args.payee, memo: args.memo, lines: args.lines },
      { changeNote: "Cost recomputed" },
    );
    return live.id;
  }
  const entry = await createEntry(tx, {
    actor,
    bookId,
    kind: "inventory",
    entryDate: args.entryDate,
    payee: args.payee,
    memo: args.memo.slice(0, 500),
    lines: args.lines,
    changeNote: args.createdNote,
  });
  return entry.id;
}

/** Debits first, then credits: the usual reading order. */
const ordered = (lines: ParsedLine[]) => [
  ...lines.filter((l) => l.debitCents > 0),
  ...lines.filter((l) => l.creditCents > 0),
];

/** The invoice's cost of goods sold entry, from its sale movements. */
async function syncSaleEntry(tx: DbOrTx, actor: Actor, bookId: string, documentId: string) {
  const [doc] = await tx
    .select({
      id: documents.id,
      kind: documents.kind,
      number: documents.number,
      issueDate: documents.issueDate,
      status: documents.status,
      inventoryEntryId: documents.inventoryEntryId,
      payeeName: payees.name,
    })
    .from(documents)
    .innerJoin(payees, eq(payees.id, documents.payeeId))
    .where(eq(documents.id, documentId));
  if (!doc || doc.kind !== "invoice") return;
  const moves = await tx
    .select({
      costCents: stockMovements.costCents,
      assetAccountId: stockMovements.assetAccountId,
      offsetAccountId: stockMovements.offsetAccountId,
      classId: stockMovements.classId,
      description: documentLines.description,
      itemName: items.name,
    })
    .from(stockMovements)
    .innerJoin(documentLines, eq(documentLines.id, stockMovements.documentLineId))
    .innerJoin(items, eq(items.id, stockMovements.itemId))
    .where(eq(stockMovements.documentId, documentId))
    .orderBy(asc(stockMovements.lineNumber));
  const lines: ParsedLine[] = [];
  for (const m of moves) {
    if (m.costCents === 0) continue;
    const memo = (m.description || m.itemName).slice(0, 500);
    lines.push(
      {
        accountId: m.offsetAccountId!,
        debitCents: -m.costCents,
        creditCents: 0,
        memo,
        classId: m.classId,
      },
      { accountId: m.assetAccountId, debitCents: 0, creditCents: -m.costCents, memo },
    );
  }
  const entryId = await keepDerivedEntry(tx, actor, bookId, {
    existingId: doc.inventoryEntryId,
    entryDate: doc.issueDate,
    payee: doc.payeeName,
    memo: `Cost of goods sold, invoice ${doc.number}`,
    lines: ordered(lines),
    createdNote: "Cost of goods sold posted",
    reversalMemo:
      doc.status === "void"
        ? `Void of invoice ${doc.number}: cost of goods sold`
        : `Invoice ${doc.number} no longer sells inventory`,
  });
  if (entryId && entryId !== doc.inventoryEntryId) {
    await tx
      .update(documents)
      .set({ inventoryEntryId: entryId })
      .where(eq(documents.id, documentId));
  }
  await tx.update(stockMovements).set({ entryId }).where(eq(stockMovements.documentId, documentId));
}

const ADJUSTMENT_MEMO = {
  opening: "Opening stock",
  quantity: "Inventory adjustment",
  value: "Inventory value adjustment",
} as const;

/** An inventory adjustment's entry, from its movements. */
async function syncAdjustmentEntry(tx: DbOrTx, actor: Actor, bookId: string, adjustmentId: string) {
  const [adj] = await tx
    .select()
    .from(inventoryAdjustments)
    .where(eq(inventoryAdjustments.id, adjustmentId));
  if (!adj) return;
  const moves = await tx
    .select({
      costCents: stockMovements.costCents,
      assetAccountId: stockMovements.assetAccountId,
      itemName: items.name,
    })
    .from(stockMovements)
    .innerJoin(items, eq(items.id, stockMovements.itemId))
    .where(eq(stockMovements.adjustmentId, adjustmentId))
    .orderBy(asc(stockMovements.lineNumber));
  const lines: ParsedLine[] = [];
  for (const m of moves) {
    if (m.costCents === 0) continue;
    const cents = Math.abs(m.costCents);
    const memo = m.itemName.slice(0, 500);
    const asset: ParsedLine = {
      accountId: m.assetAccountId,
      debitCents: m.costCents > 0 ? cents : 0,
      creditCents: m.costCents < 0 ? cents : 0,
      memo,
    };
    const offset: ParsedLine = {
      accountId: adj.accountId,
      debitCents: m.costCents < 0 ? cents : 0,
      creditCents: m.costCents > 0 ? cents : 0,
      memo,
    };
    lines.push(asset, offset);
  }
  const label = ADJUSTMENT_MEMO[adj.kind as keyof typeof ADJUSTMENT_MEMO] ?? "Inventory adjustment";
  const entryId = await keepDerivedEntry(tx, actor, bookId, {
    existingId: adj.entryId,
    entryDate: adj.adjustmentDate,
    payee: null,
    memo: `${label}${adj.memo ? `: ${adj.memo}` : ""}`,
    lines: ordered(lines),
    createdNote: `${label} posted`,
    reversalMemo: `Void of ${label.toLowerCase()}`,
  });
  if (entryId && entryId !== adj.entryId) {
    await tx
      .update(inventoryAdjustments)
      .set({ entryId })
      .where(eq(inventoryAdjustments.id, adjustmentId));
  }
  await tx
    .update(stockMovements)
    .set({ entryId })
    .where(eq(stockMovements.adjustmentId, adjustmentId));
}

/** Whether a document moved stock (its lines have inventory items). */
export async function documentMovesStock(tx: DbOrTx, documentId: string): Promise<boolean> {
  const result = await tx.execute<{ hit: boolean }>(
    sql`select exists (select 1 from stock_movements where document_id = ${documentId}) as hit`,
  );
  return Boolean(result.rows[0]?.hit);
}

/** The journal entry of a document's cost of goods sold, if it is live, for links. */
export async function liveInventoryEntry(tx: DbOrTx, entryId: string | null) {
  if (!entryId) return null;
  const [e] = await tx
    .select({
      id: journalEntries.id,
      entryNumber: journalEntries.entryNumber,
      entryDate: journalEntries.entryDate,
    })
    .from(journalEntries)
    .where(eq(journalEntries.id, entryId));
  return e ?? null;
}
