import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { type DocKind, type ParsedDocLine, lineAmount, parseQuantity } from "@/lib/documents";
import {
  INVENTORY_METHODS,
  ITEM_TYPES,
  type InventoryMethod,
  type ItemType,
  METHOD_LABELS,
} from "@/lib/inventory";
import { parseCents } from "@/lib/money";
import { systemAccount } from "../accounts/system";
import { recordAudit } from "../audit/record";
import { requireBookAccess } from "../books/service";
import type { Database, DbOrTx } from "../db/client";
import {
  accounts,
  books,
  documents,
  inventoryAdjustmentLines,
  inventoryAdjustments,
  items,
  journalEntries,
  payees,
  stockMovements,
} from "../db/schema";
import { NotFoundError, UserFacingError, pgErrorInfo } from "../errors";
import { inventoryAccountIds, loadBookForPosting, parentsBlocked } from "../ledger/service";
import { itemsOfSources, recostItems } from "./stock";

/**
 * Items (products and services) and inventory adjustments. How stock is
 * costed and posted is in stock.ts; this file keeps the lists and the forms
 * that feed it.
 */

type Actor = { userId: string };

export type ItemRow = typeof items.$inferSelect;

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

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0]!;
    throw new UserFacingError(issue.message, String(issue.path[0] ?? ""));
  }
  return result.data;
}

const optionalCents = (label: string) =>
  z
    .string()
    .max(30)
    .default("")
    .transform((v, ctx) => {
      if (!v.trim()) return null;
      try {
        const cents = parseCents(v);
        if (cents < 0) throw new Error();
        return cents;
      } catch {
        ctx.addIssue({ code: "custom", message: `Enter the ${label} like 12 or 4.50.` });
        return z.NEVER;
      }
    });

const optionalId = z
  .string()
  .default("")
  .transform((v) => v || null);

const itemSchema = z.object({
  name: z
    .string()
    .transform((v) => v.replace(/\s+/g, " ").trim())
    .pipe(
      z.string().min(1, "Enter the item's name.").max(200, "Keep the name under 200 characters."),
    ),
  sku: optionalText(50, "SKU"),
  description: optionalText(500, "description"),
  type: z.enum(ITEM_TYPES, { message: "Pick what kind of item this is." }),
  unit: optionalText(20, "unit"),
  salePrice: optionalCents("sale price"),
  purchaseCost: optionalCents("cost"),
  incomeAccountId: optionalId,
  expenseAccountId: optionalId,
  inventoryAccountId: optionalId,
  preferredVendorId: optionalId,
});

export type ItemInput = z.input<typeof itemSchema>;

async function checkAccount(
  tx: DbOrTx,
  bookId: string,
  id: string | null,
  field: string,
  rule: { types: string[]; label: string },
  keep: string | null,
) {
  if (!id) return;
  if (!z.uuid().safeParse(id).success) {
    throw new UserFacingError("Pick an account from the list.", field);
  }
  const [a] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.bookId, bookId)));
  if (!a) throw new UserFacingError("That account isn't in this book.", field);
  if (!rule.types.includes(a.type)) {
    throw new UserFacingError(`Pick ${rule.label}.`, field);
  }
  if (a.archivedAt && id !== keep) {
    throw new UserFacingError(`${a.name} is archived. Restore it first.`, field);
  }
  if (!a.allowsPosting) {
    throw new UserFacingError(`${a.name} holds buckets. Pick one of its buckets.`, field);
  }
  if (a.systemRole === "accounts_receivable" || a.systemRole === "accounts_payable") {
    throw new UserFacingError(`${a.name} is kept by invoices and bills. Pick another.`, field);
  }
  if (id !== keep && (await parentsBlocked(tx, bookId, [id])).has(id)) {
    throw new UserFacingError(
      `${a.name} is a parent account. Choose one of its sub-accounts.`,
      field,
    );
  }
}

function rethrowItemClash(err: unknown): never {
  const info = pgErrorInfo(err);
  if (info.code === "23505" && info.constraint === "items_book_name_key") {
    throw new UserFacingError("There's already an item with that name.", "name");
  }
  if (info.code === "23505" && info.constraint === "items_book_sku_key") {
    throw new UserFacingError("Another item already has that SKU.", "sku");
  }
  throw err;
}

async function hasMovements(tx: DbOrTx, itemId: string) {
  const result = await tx.execute<{ hit: boolean }>(
    sql`select exists (select 1 from stock_movements where item_id = ${itemId}) as hit`,
  );
  return Boolean(result.rows[0]?.hit);
}

/** Adds or edits an item. Editors and owners. */
export async function saveItem(
  db: Database,
  actor: Actor,
  bookId: string,
  itemId: string | null,
  raw: unknown,
): Promise<ItemRow> {
  const input = parse(itemSchema, raw);
  return db
    .transaction(async (tx) => {
      await requireBookAccess(tx, actor.userId, bookId, "editor");
      await loadBookForPosting(tx, bookId);
      const before = itemId ? await loadItem(tx, bookId, itemId) : null;
      const inventory = input.type === "inventory";
      let { expenseAccountId, inventoryAccountId } = input;
      if (inventory) {
        // Inventory items need somewhere to keep their value and to send it when sold.
        expenseAccountId ??= await systemAccount(tx, bookId, "cost_of_goods_sold");
        inventoryAccountId ??= await systemAccount(tx, bookId, "inventory_asset");
      } else {
        inventoryAccountId = null;
      }
      if (before && (await hasMovements(tx, before.id))) {
        if (before.type !== input.type) {
          throw new UserFacingError(
            "This item has stock movements, so it stays an inventory item. Add a new item instead.",
            "type",
          );
        }
        if (before.inventoryAccountId !== inventoryAccountId) {
          throw new UserFacingError(
            "This item has stock movements, so its inventory account can't change: its value is already there.",
            "inventoryAccountId",
          );
        }
      }
      await checkAccount(
        tx,
        bookId,
        input.incomeAccountId,
        "incomeAccountId",
        { types: ["income"], label: "an income account" },
        before?.incomeAccountId ?? null,
      );
      await checkAccount(
        tx,
        bookId,
        expenseAccountId,
        "expenseAccountId",
        inventory
          ? { types: ["expense"], label: "an expense account, usually Cost of Goods Sold" }
          : { types: ["expense", "asset", "liability", "equity"], label: "an account" },
        before?.expenseAccountId ?? null,
      );
      if (!inventory && expenseAccountId) {
        const inv = await inventoryAccountIds(tx, bookId, [expenseAccountId]);
        if (inv.has(expenseAccountId)) {
          throw new UserFacingError(
            "That account holds inventory. Make this an inventory item, or pick an expense account.",
            "expenseAccountId",
          );
        }
      }
      await checkAccount(
        tx,
        bookId,
        inventoryAccountId,
        "inventoryAccountId",
        { types: ["asset"], label: "an asset account, usually Inventory Asset" },
        before?.inventoryAccountId ?? null,
      );
      if (inventoryAccountId && inventoryAccountId !== before?.inventoryAccountId) {
        // An account that already has other postings would no longer tie to the stock ledger.
        const [a] = await tx
          .select({ name: accounts.name, role: accounts.systemRole, subtype: accounts.subtype })
          .from(accounts)
          .where(eq(accounts.id, inventoryAccountId));
        if (["checking", "savings", "cash", "investment"].includes(a!.subtype)) {
          throw new UserFacingError(
            `${a!.name} is a bank or cash account. Pick Inventory Asset or another current asset.`,
            "inventoryAccountId",
          );
        }
        if (a!.role !== "inventory_asset") {
          const used = await tx.execute<{ hit: boolean }>(sql`
            select exists (
              select 1 from journal_lines l
              where l.account_id = ${inventoryAccountId} and l.is_current
                and not exists (select 1 from stock_movements m where m.entry_id = l.entry_id)
            ) as hit
          `);
          if (used.rows[0]?.hit) {
            throw new UserFacingError(
              `${a!.name} already has entries that aren't inventory, so its balance wouldn't match the stock. Pick Inventory Asset or a new account.`,
              "inventoryAccountId",
            );
          }
        }
      }
      if (input.preferredVendorId) {
        const [p] = z.uuid().safeParse(input.preferredVendorId).success
          ? await tx
              .select({ id: payees.id })
              .from(payees)
              .where(and(eq(payees.id, input.preferredVendorId), eq(payees.bookId, bookId)))
          : [];
        if (!p) throw new UserFacingError("That vendor isn't in this book.", "preferredVendorId");
      }
      const values = {
        name: input.name,
        sku: input.sku,
        description: input.description,
        type: input.type,
        unit: input.unit,
        salePriceCents: input.salePrice,
        purchaseCostCents: input.purchaseCost,
        incomeAccountId: input.incomeAccountId,
        expenseAccountId,
        inventoryAccountId,
        preferredVendorId: input.preferredVendorId,
      };
      if (before) {
        const [after] = await tx
          .update(items)
          .set(values)
          .where(eq(items.id, before.id))
          .returning();
        await recordAudit(tx, {
          bookId,
          userId: actor.userId,
          entityType: "item",
          entityId: before.id,
          action: "update",
          before,
          after,
        });
        return after!;
      }
      const [row] = await tx
        .insert(items)
        .values({ bookId, ...values })
        .returning();
      await recordAudit(tx, {
        bookId,
        userId: actor.userId,
        entityType: "item",
        entityId: row!.id,
        action: "create",
        after: row,
      });
      return row!;
    })
    .catch(rethrowItemClash);
}

async function loadItem(tx: DbOrTx, bookId: string, itemId: string) {
  if (!z.uuid().safeParse(itemId).success) throw new NotFoundError("That item");
  const [row] = await tx
    .select()
    .from(items)
    .where(and(eq(items.id, itemId), eq(items.bookId, bookId)));
  if (!row) throw new NotFoundError("That item");
  return row;
}

/** Archives an item (hidden from pickers; its history stays) or brings it back. */
export async function setItemArchived(
  db: Database,
  actor: Actor,
  bookId: string,
  itemId: string,
  archived: boolean,
) {
  return db.transaction(async (tx) => {
    await requireBookAccess(tx, actor.userId, bookId, "editor");
    const before = await loadItem(tx, bookId, itemId);
    const [after] = await tx
      .update(items)
      .set({ archivedAt: archived ? new Date() : null })
      .where(eq(items.id, itemId))
      .returning();
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "item",
      entityId: itemId,
      action: archived ? "archive" : "unarchive",
      before: { archivedAt: before.archivedAt },
      after: { archivedAt: after!.archivedAt },
    });
    return after!;
  });
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export type ItemListRow = ItemRow & {
  onHandMilli: number;
  valueCents: number;
  movementCount: number;
  vendorName: string | null;
};

/** The Items page: every item with what is on hand now (after all its movements). */
export async function listItems(db: DbOrTx, bookId: string): Promise<ItemListRow[]> {
  const rows = await db
    .select()
    .from(items)
    .where(eq(items.bookId, bookId))
    .orderBy(asc(sql`lower(${items.name})`));
  const totals = await db.execute<{
    item_id: string;
    qty: string;
    value: string;
    n: number;
  }>(sql`
    select distinct on (item_id) item_id, quantity_after_milli::text as qty,
           value_after_cents::text as value,
           (count(*) over (partition by item_id))::int as n
    from stock_movements where book_id = ${bookId}
    order by item_id, position desc
  `);
  const vendors = await db
    .select({ id: payees.id, name: payees.name })
    .from(payees)
    .where(eq(payees.bookId, bookId));
  const vendorName = new Map(vendors.map((v) => [v.id, v.name]));
  const by = new Map(totals.rows.map((t) => [t.item_id, t]));
  return rows.map((r) => {
    const t = by.get(r.id);
    return {
      ...r,
      onHandMilli: Number(t?.qty ?? 0),
      valueCents: Number(t?.value ?? 0),
      movementCount: Number(t?.n ?? 0),
      vendorName: r.preferredVendorId ? (vendorName.get(r.preferredVendorId) ?? null) : null,
    };
  });
}

export type ItemChoice = {
  id: string;
  name: string;
  sku: string | null;
  type: ItemType;
  description: string | null;
  unit: string | null;
  salePriceCents: number | null;
  purchaseCostCents: number | null;
  incomeAccountId: string | null;
  expenseAccountId: string | null;
  inventoryAccountId: string | null;
  archived: boolean;
};

/** Every item, archived ones marked, for the line pickers on invoices and bills. */
export async function itemChoices(db: DbOrTx, bookId: string): Promise<ItemChoice[]> {
  const rows = await db
    .select()
    .from(items)
    .where(eq(items.bookId, bookId))
    .orderBy(asc(sql`lower(${items.name})`));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    sku: r.sku,
    type: r.type as ItemType,
    description: r.description,
    unit: r.unit,
    salePriceCents: r.salePriceCents,
    purchaseCostCents: r.purchaseCostCents,
    incomeAccountId: r.incomeAccountId,
    expenseAccountId: r.expenseAccountId,
    inventoryAccountId: r.inventoryAccountId,
    archived: Boolean(r.archivedAt),
  }));
}

export type MovementView = {
  id: string;
  kind: string;
  date: string;
  quantityMilli: number;
  costCents: number;
  quantityAfterMilli: number;
  valueAfterCents: number;
  costSource: string;
  /** The invoice or bill, when it came from one. */
  document: { id: string; kind: DocKind; number: string; payee: string } | null;
  adjustment: { id: string; kind: string; memo: string | null } | null;
  entry: { id: string; entryNumber: number } | null;
};

/** One item and its stock ledger, oldest first, with running quantity and value. */
export async function getItemDetail(db: DbOrTx, bookId: string, itemId: string) {
  if (!z.uuid().safeParse(itemId).success) return null;
  const [item] = await db
    .select()
    .from(items)
    .where(and(eq(items.id, itemId), eq(items.bookId, bookId)));
  if (!item) return null;
  const rows = await db
    .select({
      m: stockMovements,
      docKind: documents.kind,
      docNumber: documents.number,
      payee: payees.name,
      adjKind: inventoryAdjustments.kind,
      adjMemo: inventoryAdjustments.memo,
      entryNumber: journalEntries.entryNumber,
    })
    .from(stockMovements)
    .leftJoin(documents, eq(documents.id, stockMovements.documentId))
    .leftJoin(payees, eq(payees.id, documents.payeeId))
    .leftJoin(inventoryAdjustments, eq(inventoryAdjustments.id, stockMovements.adjustmentId))
    .leftJoin(journalEntries, eq(journalEntries.id, stockMovements.entryId))
    .where(eq(stockMovements.itemId, itemId))
    .orderBy(asc(stockMovements.position));
  const movements: MovementView[] = rows.map((r) => ({
    id: r.m.id,
    kind: r.m.kind,
    date: r.m.movementDate,
    quantityMilli: r.m.quantityMilli,
    costCents: r.m.costCents,
    quantityAfterMilli: r.m.quantityAfterMilli,
    valueAfterCents: r.m.valueAfterCents,
    costSource: r.m.costSource,
    document: r.m.documentId
      ? {
          id: r.m.documentId,
          kind: r.docKind as DocKind,
          number: r.docNumber ?? "",
          payee: r.payee ?? "",
        }
      : null,
    adjustment: r.m.adjustmentId
      ? { id: r.m.adjustmentId, kind: r.adjKind ?? "", memo: r.adjMemo }
      : null,
    entry: r.m.entryId ? { id: r.m.entryId, entryNumber: r.entryNumber ?? 0 } : null,
  }));
  const accountIds = [item.incomeAccountId, item.expenseAccountId, item.inventoryAccountId].filter(
    (v): v is string => Boolean(v),
  );
  const names = accountIds.length
    ? await db
        .select({ id: accounts.id, name: accounts.name })
        .from(accounts)
        .where(inArray(accounts.id, accountIds))
    : [];
  const vendor = item.preferredVendorId
    ? (
        await db
          .select({ id: payees.id, name: payees.name })
          .from(payees)
          .where(eq(payees.id, item.preferredVendorId))
      )[0]
    : undefined;
  return {
    item,
    movements,
    accountNames: new Map(names.map((n) => [n.id, n.name])),
    vendor: vendor ?? null,
  };
}

// ---------------------------------------------------------------------------
// Lines on invoices and bills
// ---------------------------------------------------------------------------

/**
 * Checks the items on a document's lines, and points each bill line with an
 * inventory item at that item's inventory account (its value goes there, not
 * to an expense). Lines without an inventory item can't post to an inventory
 * account, so the account always equals the stock ledger. Inventory lines need
 * a quantity above zero; returns go through an inventory adjustment.
 */
export async function checkLineItems(
  tx: DbOrTx,
  bookId: string,
  kind: DocKind,
  lines: ParsedDocLine[],
  keepItems: (string | null)[] = [],
) {
  const ids = [...new Set(lines.map((l) => l.itemId).filter((v): v is string => Boolean(v)))];
  if (ids.some((id) => !z.uuid().safeParse(id).success)) {
    throw new UserFacingError("Pick an item from the list.", "lines");
  }
  const rows = ids.length
    ? await tx
        .select()
        .from(items)
        .where(and(eq(items.bookId, bookId), inArray(items.id, ids)))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const keep = new Set(keepItems.filter(Boolean));
  lines.forEach((l, i) => {
    if (!l.itemId) return;
    const item = byId.get(l.itemId);
    const at = `Line ${i + 1}`;
    if (!item) throw new UserFacingError(`${at}: that item isn't in this book.`, "lines");
    if (item.archivedAt && !keep.has(item.id)) {
      throw new UserFacingError(`${at}: ${item.name} is archived. Restore it first.`, "lines");
    }
    if (item.type !== "inventory") return;
    if (l.quantityMilli <= 0) {
      throw new UserFacingError(
        `${at}: ${item.name} is an inventory item, so its quantity has to be above zero. Record returns and write-offs as an inventory adjustment.`,
        "lines",
      );
    }
    if (kind === "bill") l.accountId = item.inventoryAccountId!;
  });
  const inventory = await inventoryAccountIds(
    tx,
    bookId,
    lines.map((l) => l.accountId),
  );
  lines.forEach((l, i) => {
    const item = l.itemId ? byId.get(l.itemId) : undefined;
    const stockLine = kind === "bill" && item?.type === "inventory";
    if (inventory.has(l.accountId) && !stockLine) {
      throw new UserFacingError(
        kind === "bill"
          ? `Line ${i + 1}: that account holds inventory. Pick the inventory item so the stock is counted, or pick another account.`
          : `Line ${i + 1}: that account holds inventory. Pick an income account; the cost of the item comes out of inventory by itself.`,
        "lines",
      );
    }
  });
}

// ---------------------------------------------------------------------------
// Inventory adjustments
// ---------------------------------------------------------------------------

const adjustmentLineSchema = z.object({
  itemId: z.string().default(""),
  /** Quantity change (signed) for counts; quantity on hand for opening stock. */
  quantity: z.string().max(30).default(""),
  /** Cost per unit: opening stock, or units found (optional, else the current cost). */
  unitCost: z.string().max(30).default(""),
  /** Change in value, for value adjustments (a write-down is negative). */
  value: z.string().max(30).default(""),
});

const adjustmentSchema = z.object({
  kind: z.enum(["quantity", "value", "opening"], { message: "Pick the kind of adjustment." }),
  adjustmentDate: isoDate,
  accountId: z.string().default(""),
  memo: optionalText(500, "memo"),
  lines: z.array(adjustmentLineSchema).max(200, "An adjustment can have at most 200 items."),
});

export type AdjustmentInput = z.input<typeof adjustmentSchema>;

type AdjLine = { itemId: string; quantityMilli: number; valueCents: number | null };

function parseAdjustmentLines(
  kind: "quantity" | "value" | "opening",
  raw: z.infer<typeof adjustmentLineSchema>[],
): AdjLine[] {
  const out: AdjLine[] = [];
  raw.forEach((l, i) => {
    const at = `Line ${i + 1}`;
    if (!l.itemId && !l.quantity.trim() && !l.value.trim() && !l.unitCost.trim()) return;
    if (!l.itemId) throw new UserFacingError(`${at}: pick an item.`, "lines");
    if (kind === "value") {
      let v: number;
      try {
        v = parseCents(l.value);
      } catch {
        throw new UserFacingError(`${at}: enter the change in value, like -25 or 40.`, "lines");
      }
      if (v === 0) throw new UserFacingError(`${at}: the change can't be zero.`, "lines");
      out.push({ itemId: l.itemId, quantityMilli: 0, valueCents: v });
      return;
    }
    let q: number;
    try {
      q = parseQuantity(l.quantity);
      if (!l.quantity.trim()) throw new Error("Enter a quantity.");
    } catch (err) {
      throw new UserFacingError(`${at}: ${(err as Error).message}`, "lines");
    }
    let unit: number | null = null;
    if (l.unitCost.trim()) {
      try {
        unit = parseCents(l.unitCost);
        if (unit < 0) throw new Error();
      } catch {
        throw new UserFacingError(`${at}: enter the cost per unit, like 12 or 4.50.`, "lines");
      }
    }
    if (kind === "opening") {
      if (q <= 0) throw new UserFacingError(`${at}: opening stock has to be above zero.`, "lines");
      if (unit === null) {
        throw new UserFacingError(`${at}: enter what each unit cost.`, "lines");
      }
      out.push({ itemId: l.itemId, quantityMilli: q, valueCents: lineAmount(q, unit) });
      return;
    }
    // Units taken out are costed by the method; units found at the cost given, or the current cost.
    out.push({
      itemId: l.itemId,
      quantityMilli: q,
      valueCents: q > 0 && unit !== null ? lineAmount(q, unit) : null,
    });
  });
  if (out.length === 0) throw new UserFacingError("Add at least one item.", "lines");
  return out;
}

/**
 * Records an inventory adjustment and posts it: a count, shrinkage or damage
 * (quantity), a change in value, or opening stock. Units taken out are costed
 * by the book's method; the offset goes to the account picked, or to Opening
 * Balance Equity for opening stock.
 */
export async function createAdjustment(db: Database, actor: Actor, bookId: string, raw: unknown) {
  const input = parse(adjustmentSchema, raw);
  const lines = parseAdjustmentLines(input.kind, input.lines);
  return db.transaction(async (tx) => {
    await requireBookAccess(tx, actor.userId, bookId, "editor");
    await loadBookForPosting(tx, bookId);
    let accountId = input.accountId;
    if (input.kind === "opening") {
      accountId = await systemAccount(tx, bookId, "opening_balance_equity");
    } else {
      if (!accountId) throw new UserFacingError("Pick the account it goes to.", "accountId");
      await checkAccount(
        tx,
        bookId,
        accountId,
        "accountId",
        { types: ["expense", "income", "equity"], label: "an expense account, like Shrinkage" },
        null,
      );
      if ((await inventoryAccountIds(tx, bookId, [accountId])).has(accountId)) {
        throw new UserFacingError("Pick the account the difference goes to.", "accountId");
      }
    }
    const ids = [...new Set(lines.map((l) => l.itemId))];
    if (ids.some((id) => !z.uuid().safeParse(id).success)) {
      throw new UserFacingError("Pick an item from the list.", "lines");
    }
    const found = await tx
      .select()
      .from(items)
      .where(and(eq(items.bookId, bookId), inArray(items.id, ids)));
    const byId = new Map(found.map((r) => [r.id, r]));
    lines.forEach((l, i) => {
      const item = byId.get(l.itemId);
      if (!item) throw new UserFacingError(`Line ${i + 1}: that item isn't in this book.`, "lines");
      if (item.type !== "inventory") {
        throw new UserFacingError(
          `Line ${i + 1}: ${item.name} isn't an inventory item, so it has no stock to adjust.`,
          "lines",
        );
      }
      if (item.archivedAt) {
        throw new UserFacingError(
          `Line ${i + 1}: ${item.name} is archived. Restore it first.`,
          "lines",
        );
      }
    });
    const [adj] = await tx
      .insert(inventoryAdjustments)
      .values({
        bookId,
        kind: input.kind,
        adjustmentDate: input.adjustmentDate,
        accountId,
        memo: input.memo,
        createdBy: actor.userId,
      })
      .returning();
    const saved = await tx
      .insert(inventoryAdjustmentLines)
      .values(
        lines.map((l, i) => ({
          bookId,
          adjustmentId: adj!.id,
          lineNumber: i + 1,
          itemId: l.itemId,
          quantityMilli: l.quantityMilli,
          valueCents: l.valueCents,
        })),
      )
      .returning();
    await tx.insert(stockMovements).values(
      saved.map((l) => ({
        bookId,
        itemId: l.itemId,
        kind: input.kind === "opening" ? "opening" : "adjustment",
        movementDate: input.adjustmentDate,
        quantityMilli: l.quantityMilli,
        costCents: l.valueCents ?? 0,
        costSource: l.valueCents === null ? "method" : "fixed",
        adjustmentId: adj!.id,
        adjustmentLineId: l.id,
        sourceCreatedAt: adj!.createdAt,
        lineNumber: l.lineNumber,
        assetAccountId: byId.get(l.itemId)!.inventoryAccountId!,
        offsetAccountId: accountId,
      })),
    );
    await recostItems(tx, actor, bookId, ids, { adjustments: [adj!.id] });
    const [after] = await tx
      .select()
      .from(inventoryAdjustments)
      .where(eq(inventoryAdjustments.id, adj!.id));
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "inventory_adjustment",
      entityId: adj!.id,
      action: "create",
      after: { ...after, lines },
    });
    return after!;
  });
}

/**
 * Voids an adjustment: its stock movements come out and its entry is reversed
 * on the adjustment's own date, as if it had never been made. Later sales are
 * recosted; refused if that would leave an item short.
 */
export async function voidAdjustment(
  db: Database,
  actor: Actor,
  bookId: string,
  adjustmentId: string,
) {
  return db.transaction(async (tx) => {
    await requireBookAccess(tx, actor.userId, bookId, "editor");
    await loadBookForPosting(tx, bookId);
    if (!z.uuid().safeParse(adjustmentId).success) throw new NotFoundError("That adjustment");
    const [adj] = await tx
      .select()
      .from(inventoryAdjustments)
      .where(
        and(eq(inventoryAdjustments.id, adjustmentId), eq(inventoryAdjustments.bookId, bookId)),
      );
    if (!adj) throw new NotFoundError("That adjustment");
    if (adj.voidedAt) throw new UserFacingError("This adjustment is already void.");
    const touched = await itemsOfSources(tx, { adjustments: [adjustmentId] });
    await tx.delete(stockMovements).where(eq(stockMovements.adjustmentId, adjustmentId));
    await tx
      .update(inventoryAdjustments)
      .set({ voidedAt: new Date() })
      .where(eq(inventoryAdjustments.id, adjustmentId));
    await recostItems(tx, actor, bookId, touched, { adjustments: [adjustmentId] });
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "inventory_adjustment",
      entityId: adjustmentId,
      action: "reverse",
      before: { voidedAt: null },
      after: { voided: true },
    });
  });
}

export type AdjustmentListItem = {
  id: string;
  kind: string;
  date: string;
  memo: string | null;
  accountName: string;
  voided: boolean;
  entryId: string | null;
  entryNumber: number | null;
  valueCents: number;
  itemNames: string[];
};

/** Adjustments, newest first, with their total value. */
export async function listAdjustments(
  db: DbOrTx,
  bookId: string,
  options: { itemId?: string } = {},
): Promise<AdjustmentListItem[]> {
  const result = await db.execute<{
    id: string;
    kind: string;
    adjustment_date: string;
    memo: string | null;
    account_name: string;
    voided: boolean;
    entry_id: string | null;
    entry_number: number | null;
    value: string;
    item_names: string[];
  }>(sql`
    select a.id, a.kind, a.adjustment_date::text as adjustment_date, a.memo,
           acc.name as account_name, a.voided_at is not null as voided,
           a.entry_id, e.entry_number,
           coalesce((select sum(m.cost_cents) from stock_movements m where m.adjustment_id = a.id), 0)::text as value,
           array(select i.name from inventory_adjustment_lines l join items i on i.id = l.item_id
                 where l.adjustment_id = a.id order by l.line_number) as item_names
    from inventory_adjustments a
    join accounts acc on acc.id = a.account_id
    left join journal_entries e on e.id = a.entry_id
    where a.book_id = ${bookId}
      ${options.itemId ? sql`and exists (select 1 from inventory_adjustment_lines l where l.adjustment_id = a.id and l.item_id = ${options.itemId})` : sql``}
    order by a.adjustment_date desc, a.created_at desc
  `);
  return result.rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    date: r.adjustment_date,
    memo: r.memo,
    accountName: r.account_name,
    voided: Boolean(r.voided),
    entryId: r.entry_id,
    entryNumber: r.entry_number === null ? null : Number(r.entry_number),
    valueCents: Number(r.value),
    itemNames: r.item_names,
  }));
}

/** The adjustment an inventory entry belongs to, for the journal page. */
export async function adjustmentForEntry(db: DbOrTx, bookId: string, entryId: string) {
  if (!z.uuid().safeParse(entryId).success) return null;
  const [row] = await db
    .select({ id: inventoryAdjustments.id, kind: inventoryAdjustments.kind })
    .from(inventoryAdjustments)
    .where(and(eq(inventoryAdjustments.bookId, bookId), eq(inventoryAdjustments.entryId, entryId)));
  return row ?? null;
}

/** The invoice an inventory entry posts the cost of, for the journal page. */
export async function invoiceForInventoryEntry(db: DbOrTx, bookId: string, entryId: string) {
  if (!z.uuid().safeParse(entryId).success) return null;
  const [row] = await db
    .select({ id: documents.id, number: documents.number })
    .from(documents)
    .where(and(eq(documents.bookId, bookId), eq(documents.inventoryEntryId, entryId)));
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Costing method
// ---------------------------------------------------------------------------

/** Whether the book has any stock movements yet (the costing method is then fixed). */
export async function bookHasStock(db: DbOrTx, bookId: string): Promise<boolean> {
  const result = await db.execute<{ hit: boolean }>(
    sql`select exists (select 1 from stock_movements where book_id = ${bookId}) as hit`,
  );
  return Boolean(result.rows[0]?.hit);
}

/**
 * Sets the book's costing method. Only while it has no stock movements:
 * switching later would quietly rewrite the cost of every sale already in the
 * books, and the database refuses it too (0021_inventory.sql).
 */
export async function setInventoryMethod(db: Database, actor: Actor, bookId: string, raw: unknown) {
  const method = parse(
    z.enum(INVENTORY_METHODS, { message: "Pick FIFO or average cost." }),
    raw,
  ) as InventoryMethod;
  return db.transaction(async (tx) => {
    const book = await requireBookAccess(tx, actor.userId, bookId, "editor");
    await loadBookForPosting(tx, bookId);
    if (book.inventoryMethod === method) return book;
    if (await bookHasStock(tx, bookId)) {
      throw new UserFacingError(
        `This book already has stock costed by ${METHOD_LABELS[book.inventoryMethod as InventoryMethod] ?? book.inventoryMethod}, so the method can't change: every sale's cost would change with it. Start a new book to use another method.`,
        "inventoryMethod",
      );
    }
    const [after] = await tx
      .update(books)
      .set({ inventoryMethod: method })
      .where(eq(books.id, bookId))
      .returning();
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "book",
      entityId: bookId,
      action: "update",
      before: { inventoryMethod: book.inventoryMethod },
      after: { inventoryMethod: method },
    });
    return after!;
  });
}

/** Inventory items that aren't archived, for the adjustment form. */
export async function activeInventoryItems(db: DbOrTx, bookId: string) {
  return db
    .select({ id: items.id, name: items.name, unit: items.unit, sku: items.sku })
    .from(items)
    .where(and(eq(items.bookId, bookId), eq(items.type, "inventory"), isNull(items.archivedAt)))
    .orderBy(asc(sql`lower(${items.name})`));
}
