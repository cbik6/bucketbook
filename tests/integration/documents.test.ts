import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { listAccounts } from "@/server/accounts/service";
import { importCsv } from "@/server/bank/csv-service";
import {
  approveItem,
  linkCandidates,
  listQueue,
  recordPaymentFromReview,
  undoApproval,
} from "@/server/bank/review-service";
import { createBook, deleteBook, setBookArchived } from "@/server/books/service";
import { createClass, setClassTracking } from "@/server/classes/service";
import { getDb, getPool } from "@/server/db/client";
import { bankTransactions, books, documents, journalEntries } from "@/server/db/schema";
import {
  createDocument,
  deleteDraft,
  getDocument,
  recordPayment,
  updateDocument,
  voidDocument,
  voidPayment,
} from "@/server/documents/service";
import { accountNetCents } from "@/server/ledger/queries";
import { getEntryDetail, reverseEntry } from "@/server/ledger/service";
import { mergePayees, saveContact } from "@/server/payees/service";
import { balanceSheet, netWorthByMonth, profitAndLoss } from "@/server/reports/service";
import { agingReport, openItemsAsOf } from "@/server/reports/receivables";
import { addMoneyAccounts, makeUser, setupCleanDatabase } from "./helpers";

setupCleanDatabase();

async function setup(template: "small_business" | "household" = "small_business") {
  const u = await makeUser();
  const actor = { userId: u.id };
  const { book } = await createBook(getDb(), actor, {
    name: template === "household" ? "Home" : "Studio LLC",
    template,
    startDate: "2026-01-01",
  });
  await addMoneyAccounts(actor, book.id, template);
  const rows = await listAccounts(getDb(), book.id);
  const id = (name: string) => {
    const r = rows.find((a) => a.name === name);
    if (!r) throw new Error(`no account ${name}`);
    return r.id;
  };
  const role = async (r: string) =>
    (await listAccounts(getDb(), book.id)).find((a) => a.systemRole === r)?.id;
  const customer = await saveContact(getDb(), actor, book.id, "customer", null, {
    name: "Acme Anvils",
    email: "pay@acme.example",
  });
  const vendor = await saveContact(getDb(), actor, book.id, "vendor", null, {
    name: "Paper Supply Co",
  });
  return { actor, bookId: book.id, id, role, customer, vendor };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

const line = (
  accountId: string,
  unitPrice: string,
  quantity = "1",
  description = "Work",
): {
  description: string;
  quantity: string;
  unitPrice: string;
  accountId: string;
  classId?: string;
} => ({
  description,
  quantity,
  unitPrice,
  accountId,
});

async function invoice(
  ctx: Ctx,
  lines: ReturnType<typeof line>[],
  opts: { issueDate?: string; termsDays?: number; number?: string; issue?: boolean } = {},
) {
  return createDocument(getDb(), ctx.actor, ctx.bookId, "invoice", {
    payeeId: ctx.customer.id,
    issueDate: opts.issueDate ?? "2026-01-10",
    termsDays: opts.termsDays ?? 30,
    number: opts.number ?? "",
    lines,
    issue: opts.issue ?? true,
  });
}

async function bill(ctx: Ctx, lines: ReturnType<typeof line>[], issueDate = "2026-01-12") {
  return createDocument(getDb(), ctx.actor, ctx.bookId, "bill", {
    payeeId: ctx.vendor.id,
    issueDate,
    termsDays: 15,
    lines,
  });
}

async function pay(
  ctx: Ctx,
  kind: "received" | "made",
  date: string,
  apps: { documentId: string; amount: string }[],
) {
  return recordPayment(getDb(), ctx.actor, ctx.bookId, {
    kind,
    payeeId: kind === "received" ? ctx.customer.id : ctx.vendor.id,
    paymentDate: date,
    accountId: ctx.id("Business Checking"),
    applications: apps,
  });
}

async function entryLines(entryId: string) {
  const d = await getEntryDetail(getDb(), (await bookOf(entryId))!, entryId);
  return d!.lines.map((l) => [l.accountName, l.debitCents, l.creditCents]);
}

async function bookOf(entryId: string) {
  const [e] = await getDb()
    .select({ bookId: journalEntries.bookId })
    .from(journalEntries)
    .where(eq(journalEntries.id, entryId));
  return e?.bookId;
}

async function csvDeposit(ctx: Ctx, date: string, cents: number, description: string) {
  await importCsv(getDb(), ctx.actor, ctx.bookId, {
    accountId: ctx.id("Business Checking"),
    mapping: {
      dateColumn: 0,
      dateFormat: "YYYY-MM-DD",
      descriptionColumn: 1,
      amountMode: "signed",
      amountColumn: 2,
    },
    rows: [{ line: 2, postedDate: date, amountCents: cents, description, payee: null, memo: null }],
  });
  const queue = await listQueue(getDb(), ctx.actor.userId, ctx.bookId, "review");
  return queue.find((q) => q.description === description)!;
}

async function expectError(promise: Promise<unknown>, pattern: RegExp) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, `expected an error matching ${pattern}`).not.toBeNull();
  const message = `${(err as Error).message} ${String((err as { cause?: Error }).cause?.message ?? "")}`;
  expect(message).toMatch(pattern);
}

describe("invoices", () => {
  it("issuing posts Receivable against income, one line per invoice line", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [
      line(ctx.id("Service Revenue"), "125", "2", "Design, 2 hours"),
      line(ctx.id("Sales"), "40.50", "1.5", "Prints"),
    ]);
    expect(doc).toMatchObject({ number: "INV-1001", status: "open", totalCents: 31075 });
    expect(doc.dueDate).toBe("2026-02-09");
    expect(await entryLines(doc.entryId!)).toEqual([
      ["Accounts Receivable", 31075, 0],
      ["Service Revenue", 0, 25000],
      ["Sales", 0, 6075],
    ]);
    const ar = (await ctx.role("accounts_receivable"))!;
    expect(await accountNetCents(getDb(), ar)).toBe(31075);
    const [entry] = await getDb()
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.id, doc.entryId!));
    expect(entry).toMatchObject({ kind: "invoice", payee: "Acme Anvils", entryDate: "2026-01-10" });
  });

  it("numbers invoices from the book's counter, follows typed numbers, refuses duplicates", async () => {
    const ctx = await setup();
    const a = await invoice(ctx, [line(ctx.id("Sales"), "10")]);
    const b = await invoice(ctx, [line(ctx.id("Sales"), "10")], { number: "INV-2000" });
    const c = await invoice(ctx, [line(ctx.id("Sales"), "10")]);
    expect([a.number, b.number, c.number]).toEqual(["INV-1001", "INV-2000", "INV-2001"]);
    await expectError(
      invoice(ctx, [line(ctx.id("Sales"), "10")], { number: "inv-1001" }),
      /already an invoice inv-1001|taken/i,
    );
  });

  it("creates Receivable on demand in a book whose chart lacks it", async () => {
    const ctx = await setup("household");
    expect(await ctx.role("accounts_receivable")).toBeUndefined();
    const doc = await invoice(ctx, [line(ctx.id("Other Income"), "50")]);
    const ar = await ctx.role("accounts_receivable");
    expect(ar).toBeDefined();
    expect(await accountNetCents(getDb(), ar!)).toBe(5000);
    expect(doc.status).toBe("open");
  });

  it("drafts post nothing until issued, and can be deleted", async () => {
    const ctx = await setup();
    const draft = await invoice(ctx, [line(ctx.id("Sales"), "80")], { issue: false });
    expect(draft).toMatchObject({ status: "draft", entryId: null });
    const ar = (await ctx.role("accounts_receivable"))!;
    expect(await accountNetCents(getDb(), ar)).toBe(0);
    const issued = await updateDocument(getDb(), ctx.actor, ctx.bookId, draft.id, {
      payeeId: ctx.customer.id,
      issueDate: "2026-01-10",
      termsDays: 30,
      number: draft.number,
      lines: [line(ctx.id("Sales"), "80")],
      issue: true,
    });
    expect(issued.status).toBe("open");
    expect(await accountNetCents(getDb(), ar)).toBe(8000);
    await expectError(deleteDraft(getDb(), ctx.actor, ctx.bookId, issued.id), /Only drafts/);
    const other = await invoice(ctx, [line(ctx.id("Sales"), "5")], { issue: false });
    await deleteDraft(getDb(), ctx.actor, ctx.bookId, other.id);
    expect(await getDocument(getDb(), ctx.bookId, other.id)).toBeNull();
  });

  it("partial payments move the status and clear Receivable against the bank", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "1000")]);
    const ar = (await ctx.role("accounts_receivable"))!;
    const { entry } = await pay(ctx, "received", "2026-01-20", [
      { documentId: doc.id, amount: "400" },
    ]);
    expect(await entryLines(entry.id)).toEqual([
      ["Business Checking", 40000, 0],
      ["Accounts Receivable", 0, 40000],
    ]);
    let d = (await getDocument(getDb(), ctx.bookId, doc.id))!;
    expect(d.doc).toMatchObject({ status: "partial", paidCents: 40000 });
    await expectError(
      pay(ctx, "received", "2026-01-25", [{ documentId: doc.id, amount: "600.01" }]),
      /left to pay/,
    );
    await pay(ctx, "received", "2026-01-25", [{ documentId: doc.id, amount: "600" }]);
    d = (await getDocument(getDb(), ctx.bookId, doc.id))!;
    expect(d.doc).toMatchObject({ status: "paid", paidCents: 100000 });
    expect(d.payments).toHaveLength(2);
    expect(await accountNetCents(getDb(), ar)).toBe(0);
    expect(await accountNetCents(getDb(), ctx.id("Business Checking"))).toBe(100000);
  });

  it("one payment can pay several invoices of one customer", async () => {
    const ctx = await setup();
    const a = await invoice(ctx, [line(ctx.id("Sales"), "100")]);
    const b = await invoice(ctx, [line(ctx.id("Sales"), "50")]);
    const { payment, entry } = await pay(ctx, "received", "2026-02-01", [
      { documentId: a.id, amount: "100" },
      { documentId: b.id, amount: "20" },
    ]);
    expect(payment.amountCents).toBe(12000);
    expect(await entryLines(entry.id)).toEqual([
      ["Business Checking", 12000, 0],
      ["Accounts Receivable", 0, 10000],
      ["Accounts Receivable", 0, 2000],
    ]);
    expect((await getDocument(getDb(), ctx.bookId, b.id))!.doc.status).toBe("partial");
  });

  it("voiding needs the payments voided first, then reverses the entry", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "300")]);
    const { payment, entry } = await pay(ctx, "received", "2026-01-15", [
      { documentId: doc.id, amount: "300" },
    ]);
    await expectError(
      voidDocument(getDb(), ctx.actor, ctx.bookId, doc.id, { voidDate: "2026-01-31" }),
      /Void those payments first/,
    );
    // The journal page can't reverse document entries behind the document's back.
    await expectError(
      reverseEntry(getDb(), ctx.actor, ctx.bookId, entry.id, { entryDate: "2026-01-31" }),
      /Void the payment/,
    );
    await expectError(
      reverseEntry(getDb(), ctx.actor, ctx.bookId, doc.entryId!, { entryDate: "2026-01-31" }),
      /Void it from the invoice page/,
    );
    await voidPayment(getDb(), ctx.actor, ctx.bookId, payment.id, { voidDate: "2026-01-20" });
    let d = (await getDocument(getDb(), ctx.bookId, doc.id))!;
    expect(d.doc).toMatchObject({ status: "open", paidCents: 0 });
    expect(d.payments[0]).toMatchObject({ voided: true });
    await voidDocument(getDb(), ctx.actor, ctx.bookId, doc.id, { voidDate: "2026-01-31" });
    d = (await getDocument(getDb(), ctx.bookId, doc.id))!;
    expect(d.doc.status).toBe("void");
    expect(d.voidEntry?.entryDate).toBe("2026-01-31");
    const ar = (await ctx.role("accounts_receivable"))!;
    expect(await accountNetCents(getDb(), ar)).toBe(0);
    expect(await accountNetCents(getDb(), ctx.id("Sales"))).toBe(0);
    expect(await accountNetCents(getDb(), ctx.id("Business Checking"))).toBe(0);
    await expectError(
      updateDocument(getDb(), ctx.actor, ctx.bookId, doc.id, {
        payeeId: ctx.customer.id,
        issueDate: "2026-01-10",
        termsDays: 30,
        lines: [line(ctx.id("Sales"), "1")],
      }),
      /void/,
    );
  });

  it("editing an open invoice saves a new version of its entry", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "200")]);
    await pay(ctx, "received", "2026-01-20", [{ documentId: doc.id, amount: "150" }]);
    const edited = await updateDocument(getDb(), ctx.actor, ctx.bookId, doc.id, {
      payeeId: ctx.customer.id,
      issueDate: "2026-01-10",
      termsDays: 15,
      number: "INV-1001",
      memo: "Corrected",
      lines: [line(ctx.id("Sales"), "200"), line(ctx.id("Service Revenue"), "50")],
    });
    expect(edited).toMatchObject({ totalCents: 25000, status: "partial", dueDate: "2026-01-25" });
    const detail = (await getEntryDetail(getDb(), ctx.bookId, doc.entryId!))!;
    expect(detail.entry.currentVersion).toBe(2);
    expect(detail.lines.map((l) => [l.accountName, l.debitCents, l.creditCents])).toEqual([
      ["Accounts Receivable", 25000, 0],
      ["Sales", 0, 20000],
      ["Service Revenue", 0, 5000],
    ]);
    await expectError(
      updateDocument(getDb(), ctx.actor, ctx.bookId, doc.id, {
        payeeId: ctx.customer.id,
        issueDate: "2026-01-10",
        termsDays: 15,
        lines: [line(ctx.id("Sales"), "100")],
      }),
      /already been paid/,
    );
    await expectError(
      updateDocument(getDb(), ctx.actor, ctx.bookId, doc.id, {
        payeeId: ctx.vendor.id,
        issueDate: "2026-01-10",
        termsDays: 15,
        lines: [line(ctx.id("Sales"), "300")],
      }),
      /can't change/,
    );
  });
});

describe("bills", () => {
  it("entering a bill debits expenses and credits Payable; paying clears it", async () => {
    const ctx = await setup();
    const doc = await bill(ctx, [
      line(ctx.id("Office Supplies"), "60", "2", "Paper"),
      line(ctx.id("Software and Subscriptions"), "30"),
    ]);
    expect(doc).toMatchObject({ number: "BILL-1", totalCents: 15000, dueDate: "2026-01-27" });
    expect(await entryLines(doc.entryId!)).toEqual([
      ["Office Supplies", 12000, 0],
      ["Software and Subscriptions", 3000, 0],
      ["Accounts Payable", 0, 15000],
    ]);
    const ap = (await ctx.role("accounts_payable"))!;
    expect(await accountNetCents(getDb(), ap)).toBe(-15000);
    const { entry } = await pay(ctx, "made", "2026-01-30", [{ documentId: doc.id, amount: "150" }]);
    expect(await entryLines(entry.id)).toEqual([
      ["Accounts Payable", 15000, 0],
      ["Business Checking", 0, 15000],
    ]);
    expect(await accountNetCents(getDb(), ap)).toBe(0);
    await expectError(
      pay(ctx, "received", "2026-01-30", [{ documentId: doc.id, amount: "1" }]),
      /someone else|pays invoices/,
    );
  });

  it("bill numbers are per vendor", async () => {
    const ctx = await setup();
    const other = await saveContact(getDb(), ctx.actor, ctx.bookId, "vendor", null, {
      name: "Ink Corp",
    });
    await createDocument(getDb(), ctx.actor, ctx.bookId, "bill", {
      payeeId: ctx.vendor.id,
      number: "7781",
      issueDate: "2026-01-02",
      termsDays: 0,
      lines: [line(ctx.id("Office Supplies"), "5")],
    });
    await createDocument(getDb(), ctx.actor, ctx.bookId, "bill", {
      payeeId: other.id,
      number: "7781",
      issueDate: "2026-01-02",
      termsDays: 0,
      lines: [line(ctx.id("Office Supplies"), "5")],
    });
    await expectError(
      createDocument(getDb(), ctx.actor, ctx.bookId, "bill", {
        payeeId: ctx.vendor.id,
        number: "7781",
        issueDate: "2026-01-02",
        termsDays: 0,
        lines: [line(ctx.id("Office Supplies"), "5")],
      }),
      /already a bill 7781/,
    );
  });
});

describe("payments from the review queue", () => {
  it("suggests the invoice a deposit pays and records it once", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Service Revenue"), "1042")]);
    await invoice(ctx, [line(ctx.id("Service Revenue"), "99")]);
    const item = await csvDeposit(ctx, "2026-01-28", 104200, "ACH DEPOSIT ACME ANVILS 8812");
    expect(item.paymentMatches).toHaveLength(1);
    expect(item.paymentMatches[0]).toMatchObject({
      payeeName: "Acme Anvils",
      payeeMatched: true,
      documents: [{ id: doc.id, number: "INV-1001", balanceCents: 104200 }],
    });
    const r = await recordPaymentFromReview(getDb(), ctx.actor, ctx.bookId, item.id, {
      documentIds: [doc.id],
    });
    expect(r.numbers).toEqual(["INV-1001"]);
    const [tx] = await getDb()
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.id, item.id));
    expect(tx).toMatchObject({ status: "posted", postMethod: "payment", entryId: r.entry.id });
    const ar = (await ctx.role("accounts_receivable"))!;
    expect(await accountNetCents(getDb(), ar)).toBe(9900);
    // Counted once: income is the invoice, the deposit only moved Receivable to the bank.
    expect(await accountNetCents(getDb(), ctx.id("Service Revenue"))).toBe(-114100);
    expect(await accountNetCents(getDb(), ctx.id("Business Checking"))).toBe(104200);
    expect((await getDocument(getDb(), ctx.bookId, doc.id))!.doc.status).toBe("paid");

    // Undo from the queue voids the payment and sends the deposit back.
    await undoApproval(getDb(), ctx.actor, ctx.bookId, r.entry.id);
    const [back] = await getDb()
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.id, item.id));
    expect(back!.status).toBe("review");
    expect((await getDocument(getDb(), ctx.bookId, doc.id))!.doc.status).toBe("open");
    expect(await accountNetCents(getDb(), ctx.id("Business Checking"))).toBe(0);
  });

  it("refuses amounts that don't match the bank, and offers combined invoices", async () => {
    const ctx = await setup();
    const a = await invoice(ctx, [line(ctx.id("Sales"), "100")]);
    const b = await invoice(ctx, [line(ctx.id("Sales"), "25")]);
    const item = await csvDeposit(ctx, "2026-02-02", 12500, "MOBILE DEPOSIT");
    expect(item.paymentMatches).toHaveLength(1);
    expect(item.paymentMatches[0]!.documents.map((d) => d.number).sort()).toEqual([
      "INV-1001",
      "INV-1002",
    ]);
    expect(item.paymentMatches[0]!.payeeMatched).toBe(false);
    await expectError(
      recordPaymentFromReview(getDb(), ctx.actor, ctx.bookId, item.id, { documentIds: [a.id] }),
      /match the bank's amount/,
    );
    await recordPaymentFromReview(getDb(), ctx.actor, ctx.bookId, item.id, {
      documentIds: [a.id, b.id],
    });
    expect(await accountNetCents(getDb(), (await ctx.role("accounts_receivable"))!)).toBe(0);
  });

  it("a partial payment from review applies the bank's amount", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "500")]);
    const item = await csvDeposit(ctx, "2026-02-02", 20000, "ACME ANVILS");
    expect(item.paymentMatches).toEqual([]);
    await recordPaymentFromReview(getDb(), ctx.actor, ctx.bookId, item.id, {
      applications: [{ documentId: doc.id, amount: "200" }],
    });
    expect((await getDocument(getDb(), ctx.bookId, doc.id))!.doc).toMatchObject({
      status: "partial",
      paidCents: 20000,
    });
  });

  it("a payment recorded by hand is offered as already recorded when the bank sees it", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "75")]);
    const { entry } = await pay(ctx, "received", "2026-01-20", [
      { documentId: doc.id, amount: "75" },
    ]);
    const item = await csvDeposit(ctx, "2026-01-21", 7500, "DEPOSIT 1182");
    // The invoice is paid, so it isn't offered again; the payment entry is.
    expect(item.paymentMatches).toEqual([]);
    const links = await linkCandidates(getDb(), ctx.bookId, [item]);
    expect(links.get(item.id)?.map((c) => c.entryId)).toEqual([entry.id]);
  });

  it("a withdrawal matches an unpaid bill", async () => {
    const ctx = await setup();
    const doc = await bill(ctx, [line(ctx.id("Office Supplies"), "48.20")]);
    const item = await csvDeposit(ctx, "2026-01-30", -4820, "PAPER SUPPLY CO ONLINE PMT");
    expect(item.paymentMatches[0]).toMatchObject({ payeeMatched: true });
    await recordPaymentFromReview(getDb(), ctx.actor, ctx.bookId, item.id, {
      documentIds: [doc.id],
    });
    expect(await accountNetCents(getDb(), (await ctx.role("accounts_payable"))!)).toBe(0);
    expect(await accountNetCents(getDb(), ctx.id("Business Checking"))).toBe(-4820);
  });
});

describe("cash and accrual basis", () => {
  const pl = async (ctx: Ctx, basis: "cash" | "accrual", from: string, to: string) => {
    const r = await profitAndLoss(getDb(), ctx.bookId, { from, to }, { basis });
    const by = (name: string) => r.lines.find((l) => l.name === name)?.totalCents ?? 0;
    return { r, by };
  };

  it("counts invoices and bills when paid, spread pro rata over their lines", async () => {
    const ctx = await setup();
    // $1,000 invoice in January: $600 of service, $400 of sales.
    const doc = await invoice(ctx, [
      line(ctx.id("Service Revenue"), "600"),
      line(ctx.id("Sales"), "400"),
    ]);
    // $333.33 paid in February, the rest in March.
    await pay(ctx, "received", "2026-02-15", [{ documentId: doc.id, amount: "333.33" }]);
    await pay(ctx, "received", "2026-03-15", [{ documentId: doc.id, amount: "666.67" }]);
    // A $90 bill in January, half paid in February.
    const b = await bill(ctx, [line(ctx.id("Office Supplies"), "90")], "2026-01-20");
    await pay(ctx, "made", "2026-02-20", [{ documentId: b.id, amount: "45" }]);

    const accJan = await pl(ctx, "accrual", "2026-01-01", "2026-01-31");
    expect(accJan.r.incomeCents).toBe(100000);
    expect(accJan.r.expenseCents).toBe(9000);
    const cashJan = await pl(ctx, "cash", "2026-01-01", "2026-01-31");
    expect(cashJan.r.incomeCents).toBe(0);
    expect(cashJan.r.expenseCents).toBe(0);

    const cashFeb = await pl(ctx, "cash", "2026-02-01", "2026-02-28");
    expect(cashFeb.by("Service Revenue")).toBe(20000); // 333.33 x 60%, rounded down
    expect(cashFeb.by("Sales")).toBe(13333); // the cent left over goes to the larger remainder
    expect(cashFeb.r.incomeCents).toBe(33333);
    expect(cashFeb.by("Office Supplies")).toBe(4500);
    const cashMar = await pl(ctx, "cash", "2026-03-01", "2026-03-31");
    expect(cashMar.by("Service Revenue")).toBe(40000);
    expect(cashMar.by("Sales")).toBe(26667);
    // Over the year, fully paid: cash and accrual agree on income, line by line.
    const cashYear = await pl(ctx, "cash", "2026-01-01", "2026-12-31");
    const accYear = await pl(ctx, "accrual", "2026-01-01", "2026-12-31");
    expect(cashYear.by("Service Revenue")).toBe(accYear.by("Service Revenue"));
    expect(cashYear.by("Sales")).toBe(accYear.by("Sales"));
    expect(cashYear.r.expenseCents).toBe(4500);
    expect(accYear.r.expenseCents).toBe(9000);

    // Monthly columns agree with the month-by-month totals.
    const monthly = await profitAndLoss(
      getDb(),
      ctx.bookId,
      { from: "2026-01-01", to: "2026-03-31" },
      { basis: "cash", monthly: true },
    );
    expect(monthly.incomeColumns).toEqual({ "2026-01": 0, "2026-02": 33333, "2026-03": 66667 });

    // Balance Sheet, end of February: accrual shows Receivable and Payable, cash doesn't.
    const acc = await balanceSheet(getDb(), ctx.bookId, "2026-02-28", { basis: "accrual" });
    const cash = await balanceSheet(getDb(), ctx.bookId, "2026-02-28", { basis: "cash" });
    const ar = (await ctx.role("accounts_receivable"))!;
    const ap = (await ctx.role("accounts_payable"))!;
    expect(acc.lines.find((l) => l.id === ar)?.totalCents).toBe(66667);
    expect(acc.lines.find((l) => l.id === ap)?.totalCents).toBe(4500);
    expect(cash.lines.find((l) => l.id === ar)).toBeUndefined();
    expect(cash.lines.find((l) => l.id === ap)).toBeUndefined();
    expect(acc.outOfBalanceCents).toBe(0);
    expect(cash.outOfBalanceCents).toBe(0);
    expect(cash.assetsCents).toBe(33333 - 4500);
    expect(cash.netIncomeCents).toBe(33333 - 4500);
    expect(acc.netIncomeCents).toBe(100000 - 9000);

    // Net worth follows the same rule.
    const nwCash = await netWorthByMonth(
      getDb(),
      ctx.bookId,
      { from: "2026-01-01", to: "2026-02-28" },
      { basis: "cash" },
    );
    expect(nwCash.map((m) => m.netWorthCents)).toEqual([0, 33333 - 4500]);
  });

  it("a voided payment takes its income back on the void date", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "100")]);
    const { payment } = await pay(ctx, "received", "2026-02-01", [
      { documentId: doc.id, amount: "100" },
    ]);
    await voidPayment(getDb(), ctx.actor, ctx.bookId, payment.id, { voidDate: "2026-03-05" });
    expect((await pl(ctx, "cash", "2026-02-01", "2026-02-28")).r.incomeCents).toBe(10000);
    expect((await pl(ctx, "cash", "2026-03-01", "2026-03-31")).r.incomeCents).toBe(-10000);
    expect((await pl(ctx, "cash", "2026-01-01", "2026-12-31")).r.incomeCents).toBe(0);
    await voidDocument(getDb(), ctx.actor, ctx.bookId, doc.id, { voidDate: "2026-03-06" });
    expect((await pl(ctx, "cash", "2026-01-01", "2026-12-31")).r.incomeCents).toBe(0);
    expect((await pl(ctx, "accrual", "2026-01-01", "2026-12-31")).r.incomeCents).toBe(0);
    const bs = await balanceSheet(getDb(), ctx.bookId, "2026-12-31", { basis: "cash" });
    expect(bs.outOfBalanceCents).toBe(0);
  });

  it("a payment from the bank counts the same on cash basis", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "250")]);
    const item = await csvDeposit(ctx, "2026-02-10", 25000, "ACME ANVILS");
    await recordPaymentFromReview(getDb(), ctx.actor, ctx.bookId, item.id, {
      documentIds: [doc.id],
    });
    const feb = await pl(ctx, "cash", "2026-02-01", "2026-02-28");
    expect(feb.by("Sales")).toBe(25000);
    expect((await pl(ctx, "cash", "2026-01-01", "2026-01-31")).r.incomeCents).toBe(0);
  });

  it("a book without invoices or bills reports the same either way", async () => {
    const ctx = await setup();
    const item = await csvDeposit(ctx, "2026-01-05", 50000, "CLIENT DEPOSIT");
    await approveItem(getDb(), ctx.actor, ctx.bookId, item.id, {
      accountId: ctx.id("Service Revenue"),
    });
    const spend = await csvDeposit(ctx, "2026-01-07", -1999, "STAPLES");
    await approveItem(getDb(), ctx.actor, ctx.bookId, spend.id, {
      accountId: ctx.id("Office Supplies"),
    });
    const range = { from: "2026-01-01", to: "2026-12-31" };
    expect(
      await profitAndLoss(getDb(), ctx.bookId, range, { basis: "cash", monthly: true }),
    ).toEqual(await profitAndLoss(getDb(), ctx.bookId, range, { basis: "accrual", monthly: true }));
    expect(await balanceSheet(getDb(), ctx.bookId, "2026-06-30", { basis: "cash" })).toEqual(
      await balanceSheet(getDb(), ctx.bookId, "2026-06-30", { basis: "accrual" }),
    );
  });
});

describe("aging", () => {
  it("buckets open balances by days past due, and ties to Receivable", async () => {
    const ctx = await setup();
    // Due dates relative to an as-of date of 2026-06-30.
    const make = (issueDate: string, termsDays: number, amount: string) =>
      invoice(ctx, [line(ctx.id("Sales"), amount)], { issueDate, termsDays });
    await make("2026-06-20", 30, "10"); // due 07-20: current
    await make("2026-05-31", 30, "20"); // due 06-30: current (due today)
    await make("2026-05-30", 30, "30"); // due 06-29: 1 day late
    await make("2026-04-01", 30, "40"); // due 05-01: 60 days late
    await make("2026-03-31", 30, "50"); // due 04-30: 61 days late
    const old = await make("2026-01-02", 0, "60"); // due 01-02: way past 90
    await pay(ctx, "received", "2026-06-01", [{ documentId: old.id, amount: "15" }]);
    await make("2026-07-05", 30, "70"); // issued after the as-of date: not counted

    const r = await agingReport(getDb(), ctx.bookId, "invoice", "2026-06-30");
    expect(r.totals).toEqual({
      current: 3000,
      d1_30: 3000,
      d31_60: 4000,
      d61_90: 5000,
      d90_plus: 4500,
    });
    expect(r.rows).toHaveLength(1);
    expect(r.totalCents).toBe(19500);
    const bs = await balanceSheet(getDb(), ctx.bookId, "2026-06-30");
    const ar = (await ctx.role("accounts_receivable"))!;
    expect(bs.lines.find((l) => l.id === ar)?.totalCents).toBe(r.totalCents);

    // As of an earlier date the payment hadn't happened yet.
    const before = await openItemsAsOf(getDb(), ctx.bookId, "invoice", "2026-05-31");
    expect(before.find((i) => i.id === old.id)?.openCents).toBe(6000);
  });
});

describe("database guards", () => {
  it("refuses payments that don't add up and deleting posted documents", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "100")]);
    const { payment } = await pay(ctx, "received", "2026-01-20", [
      { documentId: doc.id, amount: "40" },
    ]);
    const pool = getPool();
    await expectError(
      pool.query(`update payments set amount_cents = 5000 where id = $1`, [payment.id]),
      /cannot be edited/,
    );
    await expectError(
      pool.query(`update documents set paid_cents = 5000 where id = $1`, [doc.id]),
      /payments apply|paid/,
    );
    await expectError(pool.query(`delete from documents where id = $1`, [doc.id]), /void them/);
    await expectError(
      pool.query(`delete from payment_applications where payment_id = $1`, [payment.id]),
      /history/,
    );
  });

  it("deleting a whole book takes its invoices and payments with it", async () => {
    const ctx = await setup();
    const doc = await invoice(ctx, [line(ctx.id("Sales"), "100")]);
    await pay(ctx, "received", "2026-01-20", [{ documentId: doc.id, amount: "100" }]);
    await setBookArchived(getDb(), ctx.actor, ctx.bookId, true);
    await deleteBook(getDb(), ctx.actor, ctx.bookId, "Studio LLC");
    const left = await getDb().execute(sql`select count(*)::int as n from documents`);
    expect(Number((left.rows[0] as { n: number }).n)).toBe(0);
    expect(await getDb().select().from(books).where(eq(books.id, ctx.bookId))).toEqual([]);
  });
});

describe("classes on invoice and bill lines", () => {
  it("carry onto the journal lines, so P&L by class shows them, on either basis", async () => {
    const ctx = await setup();
    await setClassTracking(getDb(), ctx.actor, ctx.bookId, { enabled: true });
    const east = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "East" });
    const west = await createClass(getDb(), ctx.actor, ctx.bookId, { name: "West" });
    const doc = await invoice(ctx, [
      { ...line(ctx.id("Sales"), "300"), classId: east.id },
      { ...line(ctx.id("Sales"), "100"), classId: west.id },
    ]);
    const detail = (await getEntryDetail(getDb(), ctx.bookId, doc.entryId!))!;
    expect(detail.lines.map((l) => l.classId)).toEqual([null, east.id, west.id]);
    await pay(ctx, "received", "2026-02-01", [{ documentId: doc.id, amount: "200" }]);
    const byClass = async (basis: "cash" | "accrual") => {
      const r = await profitAndLoss(
        getDb(),
        ctx.bookId,
        { from: "2026-01-01", to: "2026-12-31" },
        { basis, byClass: { filterId: null } },
      );
      return r.incomeColumns;
    };
    expect(await byClass("accrual")).toMatchObject({ [east.id]: 30000, [west.id]: 10000 });
    // Half paid: each class gets half its line, on cash basis.
    expect(await byClass("cash")).toMatchObject({ [east.id]: 15000, [west.id]: 5000 });
    const eastOnly = await profitAndLoss(
      getDb(),
      ctx.bookId,
      { from: "2026-01-01", to: "2026-12-31" },
      { basis: "cash", classScope: [east.id] },
    );
    expect(eastOnly.incomeCents).toBe(15000);
    // A class from another book is refused.
    const other = await setup();
    const theirs = await createClass(getDb(), other.actor, other.bookId, { name: "Theirs" });
    await expectError(
      invoice(ctx, [{ ...line(ctx.id("Sales"), "1"), classId: theirs.id }]),
      /class isn't in this book/,
    );
  });
});

describe("customers and vendors", () => {
  it("adding a customer under an existing payee's name marks that payee", async () => {
    const ctx = await setup();
    const again = await saveContact(getDb(), ctx.actor, ctx.bookId, "vendor", null, {
      name: "acme anvils",
      phone: "555 0100",
    });
    expect(again.id).toBe(ctx.customer.id);
    expect(again).toMatchObject({ isCustomer: true, isVendor: true, phone: "555 0100" });
  });

  it("merging payees moves their invoices and payments", async () => {
    const ctx = await setup();
    const twin = await saveContact(getDb(), ctx.actor, ctx.bookId, "customer", null, {
      name: "ACME Anvils Inc",
    });
    const doc = await createDocument(getDb(), ctx.actor, ctx.bookId, "invoice", {
      payeeId: twin.id,
      issueDate: "2026-01-10",
      termsDays: 30,
      lines: [line(ctx.id("Sales"), "10")],
    });
    await recordPayment(getDb(), ctx.actor, ctx.bookId, {
      kind: "received",
      payeeId: twin.id,
      paymentDate: "2026-01-11",
      accountId: ctx.id("Business Checking"),
      applications: [{ documentId: doc.id, amount: "4" }],
    });
    await mergePayees(getDb(), ctx.actor, ctx.bookId, twin.id, ctx.customer.id);
    const [moved] = await getDb().select().from(documents).where(eq(documents.id, doc.id));
    expect(moved!.payeeId).toBe(ctx.customer.id);
  });
});
