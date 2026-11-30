import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { listAccounts } from "@/server/accounts/service";
import { importCsv } from "@/server/bank/csv-service";
import { approveItem, listQueue } from "@/server/bank/review-service";
import { createRule, listRules } from "@/server/bank/rules-service";
import { createBook } from "@/server/books/service";
import {
  classChoices,
  createClass,
  listClasses,
  mergeClasses,
  setClassTracking,
  updateClass,
} from "@/server/classes/service";
import { getDb, getPool } from "@/server/db/client";
import { auditLog, books, journalLines } from "@/server/db/schema";
import { accountRegister, linesInRange } from "@/server/ledger/queries";
import { editEntry, getEntryDetail, postEntry, reverseEntry } from "@/server/ledger/service";
import { profitAndLoss, spendingByMonth } from "@/server/reports/service";
import { addMoneyAccounts, makeUser, setupCleanDatabase } from "./helpers";

setupCleanDatabase();

async function setupBook(name = "Rentals LLC") {
  const u = await makeUser();
  const actor = { userId: u.id };
  const { book } = await createBook(getDb(), actor, {
    name,
    template: "household",
    startDate: "2026-01-01",
  });
  await addMoneyAccounts(actor, book.id, "household");
  await setClassTracking(getDb(), actor, book.id, { enabled: true });
  const rows = await listAccounts(getDb(), book.id);
  const id = (n: string) => {
    const r = rows.find((a) => a.name === n);
    if (!r) throw new Error(`no account ${n}`);
    return r.id;
  };
  return { user: u, actor, bookId: book.id, id };
}
type Ctx = Awaited<ReturnType<typeof setupBook>>;

const line = (accountId: string, debit: string, credit: string, classId = "") => ({
  accountId,
  debit,
  credit,
  memo: "",
  classId,
});

/** Money in or out of Checking against one category, tagged with a class. */
const post = (ctx: Ctx, date: string, category: string, amount: string, classId = "") => {
  const income = category === "Paychecks" || category === "Other Income";
  return postEntry(getDb(), ctx.actor, ctx.bookId, {
    entryDate: date,
    memo: "",
    lines: income
      ? [line(ctx.id("Checking"), amount, ""), line(ctx.id(category), "", amount, classId)]
      : [line(ctx.id(category), amount, "", classId), line(ctx.id("Checking"), "", amount)],
  });
};

async function errorOf(promise: Promise<unknown>) {
  return promise.then(
    () => null,
    (e: unknown) => e as Error & { cause?: { constraint?: string; message?: string } },
  );
}

describe("classes service", () => {
  it("creates nested classes with unique sibling names, ignoring case", async () => {
    const ctx = await setupBook();
    const rentals = await createClass(getDb(), ctx.actor, ctx.bookId, { name: " Rentals " });
    expect(rentals.name).toBe("Rentals");
    const maple = await createClass(getDb(), ctx.actor, ctx.bookId, {
      name: "Maple St",
      parentClassId: rentals.id,
    });
    // The same name is fine under a different parent.
    await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Maple St" });
    await expect(
      createClass(getDb(), ctx.actor, ctx.bookId, { name: "maple st", parentClassId: rentals.id }),
    ).rejects.toThrow(/already a class named Maple St/);
    await expect(createClass(getDb(), ctx.actor, ctx.bookId, { name: "  " })).rejects.toThrow(
      /Enter the class's name/,
    );

    const list = await listClasses(getDb(), ctx.bookId);
    expect(list.map((c) => [c.label, c.depth])).toEqual([
      ["Maple St", 0],
      ["Rentals", 0],
      ["Rentals: Maple St", 1],
    ]);
    expect(list.find((c) => c.id === maple.id)!.parentClassId).toBe(rentals.id);
    const audits = await getDb()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.entityType, "class"), eq(auditLog.action, "create")));
    expect(audits).toHaveLength(3);
  });

  it("renames, re-parents without loops, and archives", async () => {
    const ctx = await setupBook();
    const a = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Properties" });
    const b = await createClass(getDb(), ctx.actor, ctx.bookId, {
      name: "Oak Ave",
      parentClassId: a.id,
    });
    await expect(
      updateClass(getDb(), ctx.actor, ctx.bookId, a.id, { parentClassId: b.id }),
    ).rejects.toThrow(/can't go inside itself/);
    await updateClass(getDb(), ctx.actor, ctx.bookId, b.id, { name: "Oak Avenue" });
    // A parent with active sub-classes can't be archived on its own.
    await expect(
      updateClass(getDb(), ctx.actor, ctx.bookId, a.id, { archived: true }),
    ).rejects.toThrow(/sub-classes in use/);
    await updateClass(getDb(), ctx.actor, ctx.bookId, b.id, { parentClassId: null });
    await updateClass(getDb(), ctx.actor, ctx.bookId, a.id, { archived: true });
    const list = await listClasses(getDb(), ctx.bookId);
    expect(list.map((c) => [c.name, c.parentClassId, c.archived])).toEqual([
      ["Oak Avenue", null, false],
      ["Properties", null, true],
    ]);
    // A new line can't use an archived class.
    await expect(post(ctx, "2026-02-01", "Utilities", "10.00", a.id)).rejects.toThrow(
      /class Properties is archived/,
    );
  });

  it("refuses a class from another book, in the service and in the database", async () => {
    const ctx = await setupBook();
    const other = await setupBook("Other");
    const theirs = await createClass(getDb(), other.actor, other.bookId, { name: "Theirs" });
    await expect(post(ctx, "2026-02-01", "Utilities", "10.00", theirs.id)).rejects.toThrow(
      /that class isn't in this book/,
    );
    // Straight to the table: the composite foreign key refuses it too.
    const entry = await post(ctx, "2026-02-01", "Utilities", "10.00");
    const [l] = await getDb().select().from(journalLines).where(eq(journalLines.entryId, entry.id));
    const err = await errorOf(
      getPool().query(
        `insert into journal_lines (book_id, entry_id, version, line_number, account_id, debit_cents, class_id)
         values ($1, $2, 1, 9, $3, 1, $4)`,
        [ctx.bookId, entry.id, l!.accountId, theirs.id],
      ),
    );
    expect((err as { constraint?: string }).constraint).toBe("journal_lines_class_fk");
  });

  it("never lets a posted line's class change in place", async () => {
    const ctx = await setupBook();
    const c = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Unit 1" });
    const d = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Unit 2" });
    const entry = await post(ctx, "2026-02-01", "Utilities", "10.00", c.id);
    const err = await errorOf(
      getPool().query(`update journal_lines set class_id = $1 where entry_id = $2`, [
        d.id,
        entry.id,
      ]),
    );
    expect(String((err as Error).message)).toMatch(/class cannot be changed in place/);
    const cleared = await errorOf(
      getPool().query(`update journal_lines set class_id = null where entry_id = $1`, [entry.id]),
    );
    expect(String((cleared as Error).message)).toMatch(/class cannot be changed in place/);
  });

  it("keeps each line's class through edits and reversals", async () => {
    const ctx = await setupBook();
    const unit = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Unit 1" });
    const other = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Unit 2" });
    const entry = await post(ctx, "2026-02-01", "Utilities", "80.00", unit.id);

    // An edit that only changes the memo keeps the class on the new version.
    const detail = await getEntryDetail(getDb(), ctx.bookId, entry.id);
    const asDraft = detail.lines.map((l) => ({
      accountId: l.accountId,
      debit: l.debitCents ? (l.debitCents / 100).toFixed(2) : "",
      credit: l.creditCents ? (l.creditCents / 100).toFixed(2) : "",
      memo: l.memo ?? "",
      classId: l.classId ?? "",
    }));
    await editEntry(getDb(), ctx.actor, ctx.bookId, entry.id, {
      entryDate: "2026-02-01",
      memo: "Power bill",
      lines: asDraft,
    });
    let now = await getEntryDetail(getDb(), ctx.bookId, entry.id);
    expect(now.shownVersion).toBe(2);
    expect(now.lines.map((l) => l.classId)).toEqual([unit.id, null]);

    // Changing only the class is a change too: a new version, the old one kept.
    await editEntry(getDb(), ctx.actor, ctx.bookId, entry.id, {
      entryDate: "2026-02-01",
      memo: "Power bill",
      lines: asDraft.map((l, i) => (i === 0 ? { ...l, classId: other.id } : l)),
    });
    now = await getEntryDetail(getDb(), ctx.bookId, entry.id);
    expect(now.shownVersion).toBe(3);
    expect(now.lines[0]!.classId).toBe(other.id);
    const v2 = await getEntryDetail(getDb(), ctx.bookId, entry.id, 2);
    expect(v2.lines[0]!.classId).toBe(unit.id);

    // An archived class an entry already has can stay on it when the entry is edited.
    await updateClass(getDb(), ctx.actor, ctx.bookId, other.id, { archived: true });
    await editEntry(getDb(), ctx.actor, ctx.bookId, entry.id, {
      entryDate: "2026-02-02",
      memo: "Power bill",
      lines: asDraft.map((l, i) => (i === 0 ? { ...l, classId: other.id } : l)),
    });

    const reversal = await reverseEntry(getDb(), ctx.actor, ctx.bookId, entry.id, {
      entryDate: "2026-02-03",
    });
    const rev = await getEntryDetail(getDb(), ctx.bookId, reversal.id);
    expect(rev.lines.map((l) => l.classId)).toEqual([other.id, null]);
    // Class by class, the entry and its reversal cancel.
    const pl = await profitAndLoss(
      getDb(),
      ctx.bookId,
      { from: "2026-01-01", to: "2026-12-31" },
      { classScope: [other.id] },
    );
    expect(pl.expenseCents).toBe(0);
  });

  it("merges one class into another, moving lines, sub-classes and rules", async () => {
    const ctx = await setupBook();
    const keep = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Maple St" });
    const dup = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Maple Street" });
    const sub = await createClass(getDb(), ctx.actor, ctx.bookId, {
      name: "Unit A",
      parentClassId: dup.id,
    });
    const e1 = await post(ctx, "2026-02-01", "Utilities", "10.00", dup.id);
    await post(ctx, "2026-02-02", "Utilities", "20.00", keep.id);
    await post(ctx, "2026-02-03", "Home Maintenance", "5.00", sub.id);
    // An earlier version in the merged class moves too, so history still reads.
    const d = await getEntryDetail(getDb(), ctx.bookId, e1.id);
    await editEntry(getDb(), ctx.actor, ctx.bookId, e1.id, {
      entryDate: "2026-02-01",
      memo: "Edited",
      lines: d.lines.map((l) => ({
        accountId: l.accountId,
        debit: l.debitCents ? "12.00" : "",
        credit: l.creditCents ? "12.00" : "",
        memo: "",
        classId: l.classId ?? "",
      })),
    });
    await createRule(getDb(), ctx.actor, ctx.bookId, {
      name: "Power",
      conditions: { text: { value: "power" } },
      actions: { classId: dup.id },
    });

    await expect(mergeClasses(getDb(), ctx.actor, ctx.bookId, dup.id, sub.id)).rejects.toThrow(
      /Unit A is inside Maple Street/,
    );
    const r = await mergeClasses(getDb(), ctx.actor, ctx.bookId, dup.id, keep.id);
    expect(r.entries).toBe(1);
    expect(r.lines).toBe(2);

    const list = await listClasses(getDb(), ctx.bookId);
    expect(list.map((c) => [c.label, c.lineCount])).toEqual([
      ["Maple St", 2],
      ["Maple St: Unit A", 1],
    ]);
    const lines = await getDb()
      .select({ classId: journalLines.classId })
      .from(journalLines)
      .where(eq(journalLines.entryId, e1.id));
    expect(lines.filter((l) => l.classId === keep.id)).toHaveLength(2);
    const [rule] = await listRules(getDb(), ctx.bookId);
    expect(rule!.actions.classId).toBe(keep.id);
    expect((await classChoices(getDb(), ctx.bookId)).some((c) => c.id === dup.id)).toBe(false);

    // Outside a merge, the guard still holds.
    const err = await errorOf(
      getPool().query(`update journal_lines set class_id = $1 where class_id = $2`, [
        sub.id,
        keep.id,
      ]),
    );
    expect(String((err as Error).message)).toMatch(/class cannot be changed in place/);
  });

  it("turns tracking on and off per book, with the warning only while on", async () => {
    const ctx = await setupBook();
    await setClassTracking(getDb(), ctx.actor, ctx.bookId, {
      enabled: true,
      warnUnclassified: true,
    });
    let [b] = await getDb().select().from(books).where(eq(books.id, ctx.bookId));
    expect([b!.classTracking, b!.classWarnUnclassified]).toEqual([true, true]);
    await setClassTracking(getDb(), ctx.actor, ctx.bookId, {
      enabled: false,
      warnUnclassified: true,
    });
    [b] = await getDb().select().from(books).where(eq(books.id, ctx.bookId));
    expect([b!.classTracking, b!.classWarnUnclassified]).toEqual([false, false]);
  });
});

describe("classes in review and rules", () => {
  async function importRows(ctx: Ctx, rows: Array<[string, number, string]>) {
    await importCsv(getDb(), ctx.actor, ctx.bookId, {
      accountId: ctx.id("Checking"),
      mapping: {
        dateColumn: 0,
        dateFormat: "YYYY-MM-DD",
        descriptionColumn: 1,
        amountMode: "signed",
        amountColumn: 2,
      },
      rows: rows.map(([postedDate, amountCents, description], i) => ({
        line: i + 2,
        postedDate,
        amountCents,
        description,
        payee: null,
        memo: null,
      })),
    });
    return listQueue(getDb(), ctx.user.id, ctx.bookId, "review");
  }

  it("suggests a rule's class and posts it on the category line", async () => {
    const ctx = await setupBook();
    const maple = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Maple St" });
    await createRule(getDb(), ctx.actor, ctx.bookId, {
      name: "Maple power",
      conditions: { text: { value: "power co" } },
      actions: { offsetAccountId: ctx.id("Utilities"), classId: maple.id },
    });
    const [item] = await importRows(ctx, [["2026-03-02", -6000, "POWER CO 123"]]);
    expect(item!.suggestedClassId).toBe(maple.id);
    const { entry } = await approveItem(getDb(), ctx.actor, ctx.bookId, item!.id, {});
    const detail = await getEntryDetail(getDb(), ctx.bookId, entry.id);
    const byAccount = new Map(detail.lines.map((l) => [l.accountId, l.classId]));
    expect(byAccount.get(ctx.id("Utilities"))).toBe(maple.id);
    expect(byAccount.get(ctx.id("Checking"))).toBeNull();
  });

  it("puts a class on each split line, or none when cleared", async () => {
    const ctx = await setupBook();
    const a = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Unit A" });
    const b = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Unit B" });
    const [split, plain] = await importRows(ctx, [
      ["2026-03-02", -10000, "HARDWARE STORE"],
      ["2026-03-03", -2500, "CAFE"],
    ]);
    const { entry } = await approveItem(getDb(), ctx.actor, ctx.bookId, split!.id, {
      splits: [
        { accountId: ctx.id("Home Maintenance"), amount: "60.00", classId: a.id },
        { accountId: ctx.id("Home Maintenance"), amount: "40.00", classId: b.id },
      ],
    });
    const detail = await getEntryDetail(getDb(), ctx.bookId, entry.id);
    expect(detail.lines.map((l) => l.classId)).toEqual([null, a.id, b.id]);
    const { entry: e2 } = await approveItem(getDb(), ctx.actor, ctx.bookId, plain!.id, {
      accountId: ctx.id("Dining Out"),
      classId: "",
    });
    expect((await getEntryDetail(getDb(), ctx.bookId, e2.id)).lines.every((l) => !l.classId)).toBe(
      true,
    );
  });

  it("refuses a rule naming another book's class", async () => {
    const ctx = await setupBook();
    const other = await setupBook("Other");
    const theirs = await createClass(getDb(), other.actor, other.bookId, { name: "Theirs" });
    await expect(
      createRule(getDb(), ctx.actor, ctx.bookId, {
        name: "Bad",
        conditions: { text: { value: "x" } },
        actions: { classId: theirs.id },
      }),
    ).rejects.toThrow(/class isn't in this book/);
  });
});

describe("reports by class", () => {
  async function seed(ctx: Ctx) {
    const rentals = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Rentals" });
    const maple = await createClass(getDb(), ctx.actor, ctx.bookId, {
      name: "Maple St",
      parentClassId: rentals.id,
    });
    const oak = await createClass(getDb(), ctx.actor, ctx.bookId, {
      name: "Oak Ave",
      parentClassId: rentals.id,
    });
    const shop = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "Shop" });
    await post(ctx, "2026-03-01", "Other Income", "1500.00", maple.id);
    await post(ctx, "2026-03-01", "Other Income", "1200.00", oak.id);
    await post(ctx, "2026-03-02", "Utilities", "90.00", maple.id);
    await post(ctx, "2026-03-03", "Home Maintenance", "250.00", rentals.id);
    await post(ctx, "2026-03-04", "Other Income", "400.00", shop.id);
    await post(ctx, "2026-03-05", "Paychecks", "3000.00");
    await post(ctx, "2026-03-06", "Groceries", "120.00");
    return { rentals, maple, oak, shop };
  }
  const range = { from: "2026-01-01", to: "2026-12-31" };

  it("splits the Profit and Loss into class columns that tie to the plain report", async () => {
    const ctx = await setupBook();
    const { rentals, shop } = await seed(ctx);
    const plain = await profitAndLoss(getDb(), ctx.bookId, range);
    const split = await profitAndLoss(getDb(), ctx.bookId, range, {
      byClass: { filterId: null },
    });
    expect(split.classColumns.map((c) => c.label)).toEqual(["Rentals", "Shop", "Unclassified"]);
    expect(split.incomeColumns).toEqual({ [rentals.id]: 270000, [shop.id]: 40000, none: 300000 });
    expect(split.expenseColumns).toEqual({ [rentals.id]: 34000, [shop.id]: 0, none: 12000 });
    expect(split.netColumns[rentals.id]).toBe(236000);
    // Every line's columns add up to its total, and the totals match the plain report.
    expect(split.netIncomeCents).toBe(plain.netIncomeCents);
    expect(Object.values(split.netColumns).reduce((a, b) => a + b, 0)).toBe(plain.netIncomeCents);
    for (const l of split.lines) {
      const sum = Object.values(l.columns ?? {}).reduce((a, b) => a + b, 0);
      expect(sum, l.name).toBe(l.totalCents);
      expect(l.totalCents).toBe(plain.lines.find((p) => p.id === l.id)!.totalCents);
    }
  });

  it("filters by a class with its sub-classes, or by Unclassified", async () => {
    const ctx = await setupBook();
    const { rentals, maple, oak } = await seed(ctx);
    const all = [rentals.id, maple.id, oak.id];
    const filtered = await profitAndLoss(getDb(), ctx.bookId, range, { classScope: all });
    expect([filtered.incomeCents, filtered.expenseCents]).toEqual([270000, 34000]);
    const none = await profitAndLoss(getDb(), ctx.bookId, range, { classScope: "none" });
    expect([none.incomeCents, none.expenseCents]).toEqual([300000, 12000]);

    // Filtered to Rentals and split: its own lines, then each sub-class.
    const split = await profitAndLoss(getDb(), ctx.bookId, range, {
      classScope: all,
      byClass: { filterId: rentals.id },
    });
    expect(split.classColumns.map((c) => c.label)).toEqual([
      "Rentals (not in a sub-class)",
      "Maple St",
      "Oak Ave",
    ]);
    expect(split.netColumns).toEqual({
      [rentals.id]: -25000,
      [maple.id]: 141000,
      [oak.id]: 120000,
    });
    expect(split.netIncomeCents).toBe(filtered.netIncomeCents);

    const spending = await spendingByMonth(getDb(), ctx.bookId, range, { classScope: [maple.id] });
    expect(spending.series.map((s) => [s.name, s.totalCents])).toEqual([["Home", 9000]]);

    const gl = await linesInRange(getDb(), ctx.bookId, { ...range, classScope: [maple.id] });
    expect(gl.every((l) => l.classId === maple.id)).toBe(true);
    expect(gl).toHaveLength(2);
    // Classes sit on the category lines; the bank side of each entry has none.
    const reg = await accountRegister(getDb(), ctx.bookId, [ctx.id("Checking")], {
      ...range,
      classScope: "none",
    });
    expect(reg.rows).toHaveLength(7);
    const utilities = await accountRegister(getDb(), ctx.bookId, [ctx.id("Utilities")], {
      ...range,
      classScope: [maple.id],
    });
    expect(utilities.rows.map((r) => [r.debitCents, r.classId])).toEqual([[9000, maple.id]]);
  });
});
