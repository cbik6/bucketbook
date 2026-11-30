import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createAccount, listAccounts } from "@/server/accounts/service";
import { createBook } from "@/server/books/service";
import { createClass, setClassTracking } from "@/server/classes/service";
import { getDb, getPool } from "@/server/db/client";
import {
  books,
  documents,
  journalEntries,
  journalEntryVersions,
  stockMovements,
} from "@/server/db/schema";
import {
  createDocument,
  getDocument,
  recordPayment,
  updateDocument,
  voidDocument,
} from "@/server/documents/service";
import {
  createAdjustment,
  getItemDetail,
  listItems,
  saveItem,
  setInventoryMethod,
  voidAdjustment,
} from "@/server/inventory/service";
import { accountNetCents } from "@/server/ledger/queries";
import { editEntry, getEntryDetail, postEntry, reverseEntry } from "@/server/ledger/service";
import { saveContact } from "@/server/payees/service";
import { inventoryValuation, salesByItem } from "@/server/reports/inventory";
import { balanceSheet, profitAndLoss } from "@/server/reports/service";
import { addMoneyAccounts, makeUser, setupCleanDatabase } from "./helpers";

setupCleanDatabase();

type Method = "fifo" | "average";

async function setup(method: Method = "fifo") {
  const u = await makeUser();
  const actor = { userId: u.id };
  const { book } = await createBook(getDb(), actor, {
    name: "Shop LLC",
    template: "small_business",
    startDate: "2026-01-01",
  });
  await addMoneyAccounts(actor, book.id, "small_business");
  if (method !== "fifo") await setInventoryMethod(getDb(), actor, book.id, method);
  await createAccount(getDb(), actor, book.id, {
    name: "Shrinkage",
    type: "expense",
    subtype: "cost_of_goods_sold",
  });
  const rows = await listAccounts(getDb(), book.id);
  const id = (name: string) => {
    const r = rows.find((a) => a.name === name);
    if (!r) throw new Error(`no account ${name}`);
    return r.id;
  };
  const role = (r: string) => rows.find((a) => a.systemRole === r)!.id;
  const customer = await saveContact(getDb(), actor, book.id, "customer", null, {
    name: "Corner Store",
  });
  const vendor = await saveContact(getDb(), actor, book.id, "vendor", null, {
    name: "Widget Wholesale",
  });
  const widget = await saveItem(getDb(), actor, book.id, null, {
    name: "Widget",
    sku: "W-1",
    type: "inventory",
    unit: "each",
    salePrice: "10",
    purchaseCost: "3",
    incomeAccountId: id("Sales"),
  });
  return {
    actor,
    bookId: book.id,
    id,
    role,
    customer,
    vendor,
    widget,
    inventory: role("inventory_asset"),
    cogs: role("cost_of_goods_sold"),
    payable: role("accounts_payable"),
  };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

type L = {
  itemId?: string;
  quantity: string;
  unitPrice: string;
  accountId?: string;
  description?: string;
  classId?: string;
};

function docLines(ctx: Ctx, kind: "invoice" | "bill", lines: L[]) {
  return lines.map((l) => ({
    description: l.description ?? "Widgets",
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    // A bill's inventory line goes to the item's inventory account whatever is picked.
    accountId: l.accountId ?? (kind === "invoice" ? ctx.id("Sales") : ctx.id("Office Supplies")),
    itemId: l.itemId ?? ctx.widget.id,
    classId: l.classId ?? "",
  }));
}

async function bill(ctx: Ctx, date: string, lines: L[], number = "") {
  return createDocument(getDb(), ctx.actor, ctx.bookId, "bill", {
    payeeId: ctx.vendor.id,
    issueDate: date,
    termsDays: 30,
    number,
    lines: docLines(ctx, "bill", lines),
  });
}

async function invoice(ctx: Ctx, date: string, lines: L[]) {
  return createDocument(getDb(), ctx.actor, ctx.bookId, "invoice", {
    payeeId: ctx.customer.id,
    issueDate: date,
    termsDays: 30,
    lines: docLines(ctx, "invoice", lines),
  });
}

async function editDoc(ctx: Ctx, docId: string, patch: { issueDate?: string; lines?: L[] }) {
  const d = (await getDocument(getDb(), ctx.bookId, docId))!;
  return updateDocument(getDb(), ctx.actor, ctx.bookId, docId, {
    payeeId: d.doc.payeeId,
    number: d.doc.number,
    issueDate: patch.issueDate ?? d.doc.issueDate,
    termsDays: d.doc.termsDays,
    dueDate: d.doc.dueDate,
    memo: d.doc.memo,
    lines: patch.lines
      ? docLines(ctx, d.doc.kind as "invoice" | "bill", patch.lines)
      : d.lines.map((l) => ({
          description: l.description ?? "",
          quantity: String(l.quantityMilli / 1000),
          unitPrice: (l.unitPriceCents / 100).toFixed(2),
          accountId: l.accountId,
          itemId: l.itemId ?? "",
          classId: l.classId ?? "",
        })),
  });
}

/** What an invoice's stock cost (its cost of goods sold), from the stock ledger. */
async function cogsOf(docId: string) {
  const rows = await getDb()
    .select({ cost: stockMovements.costCents })
    .from(stockMovements)
    .where(eq(stockMovements.documentId, docId));
  return 0 - rows.reduce((n, r) => n + r.cost, 0) || 0;
}

/** The current lines of an invoice's cost of goods sold entry. */
async function cogsEntry(ctx: Ctx, docId: string) {
  const [d] = await getDb().select().from(documents).where(eq(documents.id, docId));
  if (!d!.inventoryEntryId) return null;
  const e = await getEntryDetail(getDb(), ctx.bookId, d!.inventoryEntryId);
  return e;
}

async function versionsOf(entryId: string) {
  return getDb()
    .select({ version: journalEntryVersions.version, note: journalEntryVersions.changeNote })
    .from(journalEntryVersions)
    .where(eq(journalEntryVersions.entryId, entryId))
    .orderBy(journalEntryVersions.version);
}

/** The ledger's inventory and COGS balances equal the stock ledger's. */
async function expectTied(ctx: Ctx, asOf = "2026-12-31") {
  const v = await inventoryValuation(getDb(), ctx.bookId, asOf);
  expect(v.ledgerCents).toBe(v.totalCents);
  for (const basis of ["accrual", "cash"] as const) {
    const bs = await balanceSheet(getDb(), ctx.bookId, asOf, { basis });
    const line = bs.lines.find((l) => l.id === ctx.inventory);
    expect(line?.totalCents ?? 0, `${basis} basis`).toBe(v.totalCents);
    expect(bs.outOfBalanceCents).toBe(0);
  }
  return v;
}

async function expectRefused(promise: Promise<unknown>, pattern: RegExp) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, "expected a refusal").not.toBeNull();
  const cause = (err as { cause?: Error }).cause;
  expect(`${(err as Error).message} ${cause?.message ?? ""}`).toMatch(pattern);
}

describe("inventory: FIFO", () => {
  it("costs sales from the oldest purchases first", async () => {
    const ctx = await setup("fifo");
    // Bought 10 at $3.00 and 10 at $4.00.
    const b1 = await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "4" }]);
    // The bill debits Inventory Asset, not the account typed on the line.
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(7000);
    expect(await accountNetCents(getDb(), ctx.id("Office Supplies"))).toBe(0);
    const billEntry = await getEntryDetail(getDb(), ctx.bookId, b1.entryId!);
    expect(billEntry!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Inventory Asset", 3000, 0],
      ["Accounts Payable", 0, 3000],
    ]);

    // Sell 15: FIFO takes all 10 at $3.00 ($30.00) and 5 at $4.00 ($20.00) = $50.00.
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "15", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(5000);
    const e1 = await cogsEntry(ctx, i1.id);
    expect(e1!.entry.kind).toBe("inventory");
    expect(e1!.entry.entryDate).toBe("2026-01-10");
    expect(e1!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Cost of Goods Sold", 5000, 0],
      ["Inventory Asset", 0, 5000],
    ]);
    // The invoice's own entry is unchanged: Receivable against Sales.
    const inv = await getEntryDetail(getDb(), ctx.bookId, i1.entryId!);
    expect(inv!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Accounts Receivable", 15000, 0],
      ["Sales", 0, 15000],
    ]);

    // Sell 3 more: from the $4.00 layer, $12.00. Left: 2 at $4.00 = $8.00.
    const i2 = await invoice(ctx, "2026-01-12", [{ quantity: "3", unitPrice: "10" }]);
    expect(await cogsOf(i2.id)).toBe(1200);
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(800);
    expect(await accountNetCents(getDb(), ctx.cogs)).toBe(6200);
    const items = await listItems(getDb(), ctx.bookId);
    expect(items[0]).toMatchObject({ onHandMilli: 2000, valueCents: 800 });
    await expectTied(ctx);
  });

  it("takes part of a layer and keeps the leftover cents with the stock", async () => {
    const ctx = await setup("fifo");
    // 3 units for $10.00 ($3.333... each).
    await bill(ctx, "2026-01-01", [
      { quantity: "3", unitPrice: "3.33" },
      { quantity: "0.001", unitPrice: "10" },
    ]);
    // That is 3 at $3.33 ($9.99) and 0.001 at $10 (1 cent): two layers, $10.00.
    const i1 = await invoice(ctx, "2026-01-02", [{ quantity: "1", unitPrice: "10" }]);
    // 1 of the 3-unit layer: 999 x 1/3 = 333 cents.
    expect(await cogsOf(i1.id)).toBe(333);
    const i2 = await invoice(ctx, "2026-01-03", [{ quantity: "2", unitPrice: "10" }]);
    // The rest of that layer is exactly what's left of it: 999 - 333 = 666.
    expect(await cogsOf(i2.id)).toBe(666);
    const i3 = await invoice(ctx, "2026-01-04", [{ quantity: "0.001", unitPrice: "10" }]);
    expect(await cogsOf(i3.id)).toBe(1);
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(0);
    await expectTied(ctx);
  });
});

describe("inventory: moving average", () => {
  it("costs sales at the running average, recomputed on each receipt", async () => {
    const ctx = await setup("average");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "4" }]);
    // 20 on hand worth $70.00, $3.50 each. 15 cost $52.50.
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "15", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(5250);
    // 5 left worth $17.50. 3 cost 1750 x 3/5 = $10.50. Left: 2 worth $7.00.
    const i2 = await invoice(ctx, "2026-01-12", [{ quantity: "3", unitPrice: "10" }]);
    expect(await cogsOf(i2.id)).toBe(1050);
    // A new receipt moves the average: 2 at $7.00 plus 8 at $5.00 = 10 worth $47.00.
    await bill(ctx, "2026-01-15", [{ quantity: "8", unitPrice: "5" }]);
    const i3 = await invoice(ctx, "2026-01-20", [{ quantity: "4", unitPrice: "10" }]);
    // 4 x $4.70 = $18.80.
    expect(await cogsOf(i3.id)).toBe(1880);
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(4700 - 1880);
    await expectTied(ctx);
  });

  it("rounds each sale to the cent and the last unit takes what is left", async () => {
    const ctx = await setup("average");
    // 3 units for $10.00.
    await bill(ctx, "2026-01-01", [
      { quantity: "1", unitPrice: "3.33" },
      { quantity: "1", unitPrice: "3.33" },
      { quantity: "1", unitPrice: "3.34" },
    ]);
    // 1000 x 1/3 = 333.33, rounds to 333. Left 667 for 2.
    const a = await invoice(ctx, "2026-01-02", [{ quantity: "1", unitPrice: "10" }]);
    expect(await cogsOf(a.id)).toBe(333);
    // 667 x 1/2 = 333.5, rounds half away from zero to 334. Left 333 for 1.
    const b = await invoice(ctx, "2026-01-03", [{ quantity: "1", unitPrice: "10" }]);
    expect(await cogsOf(b.id)).toBe(334);
    const c = await invoice(ctx, "2026-01-04", [{ quantity: "1", unitPrice: "10" }]);
    expect(await cogsOf(c.id)).toBe(333);
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(0);
    await expectTied(ctx);
  });
});

describe("inventory: backdating", () => {
  it("FIFO: a backdated purchase recosts later sales as new versions", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "5", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(1500);
    const entryId = (await cogsEntry(ctx, i1.id))!.entry.id;

    // A purchase from December turns up: 10 at $1.00. FIFO now sells those first.
    const b0 = await bill(ctx, "2025-12-31", [{ quantity: "10", unitPrice: "1" }]);
    expect(await cogsOf(i1.id)).toBe(500);
    const e = await cogsEntry(ctx, i1.id);
    expect(e!.entry.id).toBe(entryId);
    expect(e!.lines.map((l) => l.debitCents)).toEqual([500, 0]);
    expect(await versionsOf(entryId)).toEqual([
      { version: 1, note: "Cost of goods sold posted" },
      { version: 2, note: "Cost recomputed" },
    ]);
    await expectTied(ctx);

    // Voiding it puts the cost back, as a third version.
    await voidDocument(getDb(), ctx.actor, ctx.bookId, b0.id, {});
    expect(await cogsOf(i1.id)).toBe(1500);
    expect((await versionsOf(entryId)).length).toBe(3);
    await expectTied(ctx);
  });

  it("average: a backdated purchase changes the average later sales used", async () => {
    const ctx = await setup("average");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "5", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(1500);
    // 10 at $1.00 before it: on Jan 10, 20 worth $40.00, so 5 cost $10.00.
    await bill(ctx, "2025-12-31", [{ quantity: "10", unitPrice: "1" }]);
    expect(await cogsOf(i1.id)).toBe(1000);
    await expectTied(ctx);
  });

  it("FIFO: a backdated sale takes the old stock and later sales move on", async () => {
    const ctx = await setup("fifo");
    const b1 = await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "4" }]);
    const i2 = await invoice(ctx, "2026-01-12", [{ quantity: "10", unitPrice: "10" }]);
    expect(await cogsOf(i2.id)).toBe(3000);
    // A sale on Jan 3 entered late: 5 at $3.00 = $15.00.
    const i1 = await invoice(ctx, "2026-01-03", [{ quantity: "5", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(1500);
    // Jan 12 now gets 5 at $3.00 and 5 at $4.00 = $35.00.
    expect(await cogsOf(i2.id)).toBe(3500);

    // Editing the early sale to 8: it costs $24.00, and Jan 12 gets 2 x $3 + 8 x $4 = $38.00.
    await editDoc(ctx, i1.id, { lines: [{ quantity: "8", unitPrice: "10" }] });
    expect(await cogsOf(i1.id)).toBe(2400);
    expect(await cogsOf(i2.id)).toBe(3800);

    // The first bill was really $2.00 a unit: 8 x $2 = $16.00, and 2 x $2 + 8 x $4 = $36.00.
    await editDoc(ctx, b1.id, { lines: [{ quantity: "10", unitPrice: "2" }] });
    expect(await cogsOf(i1.id)).toBe(1600);
    expect(await cogsOf(i2.id)).toBe(3600);

    // Moving the early sale after the later one: Jan 12 takes 10 x $2 = $20.00 first,
    // then the moved sale (Jan 20) takes 8 x $4 = $32.00.
    await editDoc(ctx, i1.id, { issueDate: "2026-01-20" });
    expect(await cogsOf(i2.id)).toBe(2000);
    expect(await cogsOf(i1.id)).toBe(3200);
    expect((await cogsEntry(ctx, i1.id))!.entry.entryDate).toBe("2026-01-20");
    await expectTied(ctx);
  });

  it("orders same-day movements: stock in before stock out", async () => {
    const ctx = await setup("fifo");
    // The sale is entered first, but the purchase on the same day comes in before it.
    await bill(ctx, "2026-01-01", [{ quantity: "1", unitPrice: "9" }]);
    const sale = await invoice(ctx, "2026-01-05", [{ quantity: "2", unitPrice: "10" }]).catch(
      (e: Error) => e,
    );
    expect(sale).toBeInstanceOf(Error);
    await bill(ctx, "2026-01-05", [{ quantity: "1", unitPrice: "5" }]);
    const ok = await invoice(ctx, "2026-01-05", [{ quantity: "2", unitPrice: "10" }]);
    expect(await cogsOf(ok.id)).toBe(1400);
    await expectTied(ctx);
  });
});

describe("inventory: stock never goes below zero", () => {
  it("refuses a sale of more than is on hand, naming the date", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "3" }]);
    await expectRefused(
      invoice(ctx, "2026-01-10", [{ quantity: "11", unitPrice: "10" }]),
      /Widget short on Jan 10, 2026.*takes 11 each, and only 10 each would be on hand/,
    );
    // A sale dated before the stock arrived is refused too.
    await expectRefused(
      invoice(ctx, "2026-01-04", [{ quantity: "1", unitPrice: "10" }]),
      /short on Jan 4, 2026/,
    );
    // Nothing was posted by the refused attempts.
    expect(await accountNetCents(getDb(), ctx.id("Accounts Receivable"))).toBe(0);
    await expectTied(ctx);
  });

  it("refuses voiding, moving or shrinking a purchase that later sales need", async () => {
    const ctx = await setup("fifo");
    const b1 = await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "3" }]);
    await invoice(ctx, "2026-01-10", [{ quantity: "8", unitPrice: "10" }]);
    await expectRefused(voidDocument(getDb(), ctx.actor, ctx.bookId, b1.id, {}), /short on Jan 10/);
    await expectRefused(editDoc(ctx, b1.id, { issueDate: "2026-01-11" }), /short on Jan 10/);
    await expectRefused(
      editDoc(ctx, b1.id, { lines: [{ quantity: "7", unitPrice: "3" }] }),
      /short on Jan 10/,
    );
    await expectTied(ctx);
  });
});

describe("inventory: voids", () => {
  it("voiding an invoice reverses its cost of goods sold and recosts later sales", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "4" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "10", unitPrice: "10" }]);
    const i2 = await invoice(ctx, "2026-01-12", [{ quantity: "5", unitPrice: "10" }]);
    expect(await cogsOf(i2.id)).toBe(2000);
    // Voided on a later date: refused, since stock moves are undone on their own date.
    await expectRefused(
      voidDocument(getDb(), ctx.actor, ctx.bookId, i1.id, { voidDate: "2026-02-01" }),
      /voided on its own date/,
    );
    const cogsEntryId = (await cogsEntry(ctx, i1.id))!.entry.id;
    await voidDocument(getDb(), ctx.actor, ctx.bookId, i1.id, {});
    // The sale is gone from the stock ledger; Jan 12 now takes the $3.00 layer.
    expect(await cogsOf(i1.id)).toBe(0);
    expect(await cogsOf(i2.id)).toBe(1500);
    const [reversal] = await getDb()
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.reversesEntryId, cogsEntryId));
    expect(reversal!.entryDate).toBe("2026-01-10");
    expect(await accountNetCents(getDb(), ctx.cogs)).toBe(1500);
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(7000 - 1500);
    await expectTied(ctx);
  });

  it("an inventory entry can't be edited or reversed from the journal", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "2", unitPrice: "10" }]);
    const e = (await cogsEntry(ctx, i1.id))!;
    await expectRefused(
      reverseEntry(getDb(), ctx.actor, ctx.bookId, e.entry.id, { entryDate: "2026-01-10" }),
      /posts what inventory cost/,
    );
    await expectRefused(
      editEntry(getDb(), ctx.actor, ctx.bookId, e.entry.id, {
        entryDate: "2026-01-10",
        memo: null,
        lines: [],
      }),
      /posts what inventory cost/,
    );
  });

  it("keeps manual entries and free-text lines off the inventory account", async () => {
    const ctx = await setup("fifo");
    await expectRefused(
      postEntry(getDb(), ctx.actor, ctx.bookId, {
        entryDate: "2026-01-01",
        memo: "Stock",
        lines: [
          { accountId: ctx.inventory, debit: "10", credit: "" },
          { accountId: ctx.id("Business Checking"), debit: "", credit: "10" },
        ],
      }),
      /Use an inventory adjustment instead/,
    );
    await expectRefused(
      bill(ctx, "2026-01-01", [
        { itemId: "", quantity: "1", unitPrice: "5", accountId: ctx.inventory },
      ]),
      /holds inventory/,
    );
    await expectRefused(
      bill(ctx, "2026-01-01", [{ quantity: "-1", unitPrice: "5" }]),
      /quantity has to be above zero/,
    );
  });
});

describe("inventory: adjustments and opening stock", () => {
  it("shrinkage takes stock out at cost, against the account picked", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "4" }]);
    // 3 lost on Jan 6: FIFO, 3 x $3.00 = $9.00.
    const adj = await createAdjustment(getDb(), ctx.actor, ctx.bookId, {
      kind: "quantity",
      adjustmentDate: "2026-01-06",
      accountId: ctx.id("Shrinkage"),
      memo: "Count",
      lines: [{ itemId: ctx.widget.id, quantity: "-3" }],
    });
    const e = await getEntryDetail(getDb(), ctx.bookId, adj.entryId!);
    expect(e!.entry.kind).toBe("inventory");
    expect(e!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Shrinkage", 900, 0],
      ["Inventory Asset", 0, 900],
    ]);
    // Selling 10 on Jan 10: 7 x $3.00 + 3 x $4.00 = $33.00.
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "10", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(3300);
    await expectTied(ctx);

    // Voiding the count gives the 3 back as of Jan 6: the sale is now 10 x $3.00.
    await voidAdjustment(getDb(), ctx.actor, ctx.bookId, adj.id);
    expect(await cogsOf(i1.id)).toBe(3000);
    expect(await accountNetCents(getDb(), ctx.id("Shrinkage"))).toBe(0);
    await expectTied(ctx);
  });

  it("a write-down spreads over FIFO layers by value", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "7", unitPrice: "3" }]);
    await bill(ctx, "2026-01-05", [{ quantity: "10", unitPrice: "4" }]);
    // Layers $21.00 and $40.00. Writing down $5.00: -500 x 21/61 = -172.13 and
    // -500 x 40/61 = -327.87. Floors -173 and -328 leave 1 cent, which goes to the
    // larger remainder (the first layer): -172 and -328. Layers $19.28 and $36.72.
    await createAdjustment(getDb(), ctx.actor, ctx.bookId, {
      kind: "value",
      adjustmentDate: "2026-01-07",
      accountId: ctx.id("Shrinkage"),
      lines: [{ itemId: ctx.widget.id, value: "-5" }],
    });
    // 10 sold: 7 for $19.28, then 3 of 10 from $36.72 = 1101.6, so 1102. $30.30.
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "10", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(3030);
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(6100 - 500 - 3030);
    await expectTied(ctx);
  });

  it("units found come in at the current cost, or the cost given", async () => {
    const ctx = await setup("average");
    await bill(ctx, "2026-01-01", [{ quantity: "4", unitPrice: "2.5" }]);
    // Found 2 more: average $2.50, so $5.00.
    const found = await createAdjustment(getDb(), ctx.actor, ctx.bookId, {
      kind: "quantity",
      adjustmentDate: "2026-01-02",
      accountId: ctx.id("Shrinkage"),
      lines: [{ itemId: ctx.widget.id, quantity: "2" }],
    });
    const e = await getEntryDetail(getDb(), ctx.bookId, found.entryId!);
    expect(e!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Inventory Asset", 500, 0],
      ["Shrinkage", 0, 500],
    ]);
    // And 1 found at $1.00.
    await createAdjustment(getDb(), ctx.actor, ctx.bookId, {
      kind: "quantity",
      adjustmentDate: "2026-01-03",
      accountId: ctx.id("Shrinkage"),
      lines: [{ itemId: ctx.widget.id, quantity: "1", unitCost: "1" }],
    });
    expect(await accountNetCents(getDb(), ctx.inventory)).toBe(1600);
    await expectTied(ctx);
  });

  it("opening stock offsets Opening Balance Equity", async () => {
    const ctx = await setup("fifo");
    const opening = await createAdjustment(getDb(), ctx.actor, ctx.bookId, {
      kind: "opening",
      adjustmentDate: "2025-12-31",
      lines: [{ itemId: ctx.widget.id, quantity: "5", unitCost: "2" }],
    });
    const e = await getEntryDetail(getDb(), ctx.bookId, opening.entryId!);
    expect(e!.entry.memo).toBe("Opening stock");
    expect(e!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Inventory Asset", 1000, 0],
      ["Opening Balance Equity", 0, 1000],
    ]);
    const i1 = await invoice(ctx, "2026-01-02", [{ quantity: "2", unitPrice: "10" }]);
    expect(await cogsOf(i1.id)).toBe(400);
    const detail = await getItemDetail(getDb(), ctx.bookId, ctx.widget.id);
    expect(detail!.movements.map((m) => [m.kind, m.quantityAfterMilli, m.valueAfterCents])).toEqual(
      [
        ["opening", 5000, 1000],
        ["sale", 3000, 600],
      ],
    );
    await expectTied(ctx);
  });

  it("refuses a value change with nothing on hand", async () => {
    const ctx = await setup("fifo");
    await expectRefused(
      createAdjustment(getDb(), ctx.actor, ctx.bookId, {
        kind: "value",
        adjustmentDate: "2026-01-07",
        accountId: ctx.id("Shrinkage"),
        lines: [{ itemId: ctx.widget.id, value: "-5" }],
      }),
      /nothing on hand/,
    );
  });
});

describe("inventory: classes, reports and cash basis", () => {
  it("puts the invoice line's class on its cost of goods sold", async () => {
    const ctx = await setup("fifo");
    await setClassTracking(getDb(), ctx.actor, ctx.bookId, { enabled: true });
    const east = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "East" });
    const west = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "West" });
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [
      { quantity: "2", unitPrice: "10", classId: east.id },
      { quantity: "3", unitPrice: "10", classId: west.id },
    ]);
    const e = (await cogsEntry(ctx, i1.id))!;
    expect(e.lines.map((l) => [l.accountName, l.debitCents, l.creditCents, l.classId])).toEqual([
      ["Cost of Goods Sold", 600, 0, east.id],
      ["Cost of Goods Sold", 900, 0, west.id],
      ["Inventory Asset", 0, 600, null],
      ["Inventory Asset", 0, 900, null],
    ]);
    const pl = await profitAndLoss(
      getDb(),
      ctx.bookId,
      { from: "2026-01-01", to: "2026-12-31" },
      { byClass: { filterId: null } },
    );
    expect(pl.cogsColumns[east.id]).toBe(600);
    expect(pl.cogsColumns[west.id]).toBe(900);
    expect(pl.grossProfitColumns[east.id]).toBe(2000 - 600);
  });

  it("shows cost of goods sold and gross profit on the Profit and Loss", async () => {
    const ctx = await setup("fifo");
    const before = await profitAndLoss(getDb(), ctx.bookId, {
      from: "2026-01-01",
      to: "2026-12-31",
    });
    expect(before.hasCogs).toBe(false);
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await bill(ctx, "2026-01-02", [
      { itemId: "", quantity: "1", unitPrice: "25", accountId: ctx.id("Office Supplies") },
    ]);
    await invoice(ctx, "2026-01-10", [{ quantity: "4", unitPrice: "10" }]);
    const pl = await profitAndLoss(getDb(), ctx.bookId, { from: "2026-01-01", to: "2026-12-31" });
    expect(pl.hasCogs).toBe(true);
    expect(pl.incomeCents).toBe(4000);
    expect(pl.cogsCents).toBe(1200);
    expect(pl.grossProfitCents).toBe(2800);
    expect(pl.operatingExpenseCents).toBe(2500);
    expect(pl.netIncomeCents).toBe(300);
    // Every top-level account of the Cost of Goods Sold type is in the group.
    expect(pl.lines.filter((l) => l.cogs).map((l) => l.name)).toEqual([
      "Cost of Goods Sold",
      "Shrinkage",
    ]);
  });

  it("values stock as of any date, tying to the Balance Sheet on both bases", async () => {
    const ctx = await setup("average");
    const b1 = await bill(ctx, "2026-01-01", [
      { quantity: "10", unitPrice: "3" },
      { itemId: "", quantity: "1", unitPrice: "20", accountId: ctx.id("Office Supplies") },
    ]);
    await bill(ctx, "2026-02-01", [{ quantity: "10", unitPrice: "4" }]);
    const i1 = await invoice(ctx, "2026-02-10", [{ quantity: "12", unitPrice: "10" }]);
    // Part of the first bill is paid: $25 of $50, spread $15 to stock and $10 to supplies.
    await recordPayment(getDb(), ctx.actor, ctx.bookId, {
      kind: "made",
      payeeId: ctx.vendor.id,
      paymentDate: "2026-01-20",
      accountId: ctx.id("Business Checking"),
      applications: [{ documentId: b1.id, amount: "25" }],
    });
    const jan = await expectTied(ctx, "2026-01-31");
    expect(jan.totalCents).toBe(3000);
    expect(jan.rows[0]).toMatchObject({ quantityMilli: 10000, unitCostCents: 300 });
    const feb = await expectTied(ctx, "2026-02-28");
    // 20 worth $70.00; 12 sold for $42.00; 8 left worth $28.00.
    expect(feb.totalCents).toBe(2800);
    expect(feb.rows[0]).toMatchObject({ quantityMilli: 8000, unitCostCents: 350 });

    // Cash basis keeps stock as an asset, owed to the vendor until paid. The supplies
    // count as they are paid ($10 of $20), and the cost of goods sold when sold.
    const cash = await balanceSheet(getDb(), ctx.bookId, "2026-02-28", { basis: "cash" });
    const payable = cash.lines.find((l) => l.id === ctx.payable)!;
    // $30 + $40 of stock bought, $15 of it paid.
    expect(payable.totalCents).toBe(5500);
    const cashPl = await profitAndLoss(
      getDb(),
      ctx.bookId,
      { from: "2026-01-01", to: "2026-02-28" },
      { basis: "cash" },
    );
    expect(cashPl.cogsCents).toBe(4200);
    expect(cashPl.incomeCents).toBe(0);
    expect(cashPl.lines.find((l) => l.name === "Office Supplies")!.totalCents).toBe(1000);

    // Paying the invoice brings its income in on cash basis; cost was already counted.
    await recordPayment(getDb(), ctx.actor, ctx.bookId, {
      kind: "received",
      payeeId: ctx.customer.id,
      paymentDate: "2026-03-01",
      accountId: ctx.id("Business Checking"),
      applications: [{ documentId: i1.id, amount: "120" }],
    });
    await expectTied(ctx, "2026-03-31");

    const sales = await salesByItem(getDb(), ctx.bookId, { from: "2026-01-01", to: "2026-12-31" });
    expect(sales).toEqual([
      expect.objectContaining({
        name: "Widget",
        quantityMilli: 12000,
        revenueCents: 12000,
        cogsCents: 4200,
        grossMarginCents: 7800,
      }),
    ]);
  });
});

describe("inventory: costing method", () => {
  it("can change only while the book has no stock movements", async () => {
    const ctx = await setup("fifo");
    await setInventoryMethod(getDb(), ctx.actor, ctx.bookId, "average");
    await setInventoryMethod(getDb(), ctx.actor, ctx.bookId, "fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "1", unitPrice: "3" }]);
    await expectRefused(
      setInventoryMethod(getDb(), ctx.actor, ctx.bookId, "average"),
      /can't change/,
    );
    // The database refuses it too.
    await expectRefused(
      getDb().update(books).set({ inventoryMethod: "average" }).where(eq(books.id, ctx.bookId)),
      /.+/,
    );
  });

  it("keeps an item with stock on its type and inventory account", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "1", unitPrice: "3" }]);
    await expectRefused(
      saveItem(getDb(), ctx.actor, ctx.bookId, ctx.widget.id, {
        name: "Widget",
        type: "service",
      }),
      /stays an inventory item/,
    );
  });
});

describe("inventory: database guards", () => {
  it("refuses a stock ledger that doesn't add up or doesn't tie to the journal", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "2", unitPrice: "10" }]);
    // Changing a cost without its running totals.
    await expectRefused(
      getPool().query(
        `update stock_movements set cost_cents = cost_cents - 1 where document_id = $1`,
        [i1.id],
      ),
      /does not add up/,
    );
    // Changing a cost and the running totals, but not the entry.
    await expectRefused(
      getDb().execute(sql`
        update stock_movements set cost_cents = cost_cents - 1, value_after_cents = value_after_cents - 1
        where document_id = ${i1.id}
      `),
      /does not post what its stock movements cost/,
    );
  });
});

describe("inventory: document life cycle", () => {
  it("a draft moves no stock until it's issued", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const draft = await createDocument(getDb(), ctx.actor, ctx.bookId, "invoice", {
      payeeId: ctx.customer.id,
      issueDate: "2026-01-10",
      termsDays: 30,
      lines: docLines(ctx, "invoice", [{ quantity: "4", unitPrice: "10" }]),
      issue: false,
    });
    expect(await cogsOf(draft.id)).toBe(0);
    expect((await listItems(getDb(), ctx.bookId))[0]!.onHandMilli).toBe(10000);
    const d = (await getDocument(getDb(), ctx.bookId, draft.id))!;
    await updateDocument(getDb(), ctx.actor, ctx.bookId, draft.id, {
      payeeId: d.doc.payeeId,
      number: d.doc.number,
      issueDate: d.doc.issueDate,
      termsDays: 30,
      lines: docLines(ctx, "invoice", [{ quantity: "4", unitPrice: "10" }]),
      issue: true,
    });
    expect(await cogsOf(draft.id)).toBe(1200);
    await expectTied(ctx);
  });

  it("taking the item off an invoice reverses its cost; putting it back posts it again", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "2", unitPrice: "10" }]);
    const first = (await cogsEntry(ctx, i1.id))!.entry.id;
    await editDoc(ctx, i1.id, {
      lines: [{ itemId: "", quantity: "2", unitPrice: "10", description: "Labor" }],
    });
    expect(await cogsOf(i1.id)).toBe(0);
    const [reversal] = await getDb()
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.reversesEntryId, first));
    expect(reversal).toBeDefined();
    expect(await accountNetCents(getDb(), ctx.cogs)).toBe(0);
    await editDoc(ctx, i1.id, { lines: [{ quantity: "3", unitPrice: "10" }] });
    const again = (await cogsEntry(ctx, i1.id))!;
    expect(again.entry.id).not.toBe(first);
    expect(await cogsOf(i1.id)).toBe(900);
    await expectTied(ctx);
  });

  it("a sale uses the item's cost of goods sold account as it was when saved", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    const i1 = await invoice(ctx, "2026-01-10", [{ quantity: "1", unitPrice: "10" }]);
    await saveItem(getDb(), ctx.actor, ctx.bookId, ctx.widget.id, {
      name: "Widget",
      type: "inventory",
      expenseAccountId: ctx.id("Shrinkage"),
      inventoryAccountId: ctx.inventory,
    });
    const i2 = await invoice(ctx, "2026-01-11", [{ quantity: "1", unitPrice: "10" }]);
    expect((await cogsEntry(ctx, i1.id))!.lines[0]!.accountName).toBe("Cost of Goods Sold");
    expect((await cogsEntry(ctx, i2.id))!.lines[0]!.accountName).toBe("Shrinkage");
  });

  it("refuses an archived item on a new line", async () => {
    const ctx = await setup("fifo");
    const { setItemArchived } = await import("@/server/inventory/service");
    await setItemArchived(getDb(), ctx.actor, ctx.bookId, ctx.widget.id, true);
    await expectRefused(
      bill(ctx, "2026-01-01", [{ quantity: "1", unitPrice: "3" }]),
      /Widget is archived/,
    );
  });

  it("an archived book with inventory can still be deleted", async () => {
    const ctx = await setup("fifo");
    await bill(ctx, "2026-01-01", [{ quantity: "10", unitPrice: "3" }]);
    await invoice(ctx, "2026-01-10", [{ quantity: "2", unitPrice: "10" }]);
    await createAdjustment(getDb(), ctx.actor, ctx.bookId, {
      kind: "quantity",
      adjustmentDate: "2026-01-11",
      accountId: ctx.id("Shrinkage"),
      lines: [{ itemId: ctx.widget.id, quantity: "-1" }],
    });
    const { deleteBook, setBookArchived } = await import("@/server/books/service");
    await setBookArchived(getDb(), ctx.actor, ctx.bookId, true);
    await deleteBook(getDb(), ctx.actor, ctx.bookId, "Shop LLC");
    const left = await getDb().select().from(stockMovements);
    expect(left).toHaveLength(0);
  });
});
