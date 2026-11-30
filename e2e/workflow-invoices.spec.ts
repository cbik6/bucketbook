import { type Page, expect, test } from "@playwright/test";
import { clickSetupLink, pickFrom } from "./helpers";

/**
 * Invoices: a business book, a customer, an invoice, and its payment arriving
 * from the bank. Recording the deposit as the invoice's payment clears
 * Receivable, so the money is counted once. Runs on the install that
 * first-run.spec.ts set up, in a book of its own.
 */

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("pat@example.test");
  await page.getByLabel("Password").fill("a long test password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Chart of accounts" })).toBeVisible();
}

const today = new Date().toISOString().slice(0, 10);
const field = (page: Page, label: string | RegExp, exact = false) =>
  page.getByLabel(label, { exact }).filter({ visible: true });

test("invoices: issue one, receive its payment from review, Receivable back to zero", async ({
  page,
}) => {
  await signIn(page);

  // A business book shows Invoices and Bills from the start.
  await page.goto("/books/new");
  await page.getByLabel("Book name").fill("Studio LLC");
  await page.getByText("Small Business", { exact: true }).click();
  await page.getByRole("button", { name: /Create book/ }).click();
  await expect(page.getByRole("heading", { name: "Chart of accounts" })).toBeVisible();
  const bookUrl = new URL(page.url()).pathname.split("/").slice(0, 3).join("/");
  const nav = page.getByRole("navigation", { name: "Book" }).first();
  await expect(nav.getByRole("link", { name: "Invoices", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Accounts Receivable", exact: true })).toBeVisible();

  // Its bank account.
  await page.keyboard.press("n");
  const panel = page.getByRole("complementary", { name: "New account" });
  await expect(panel.getByRole("heading", { name: "New account" })).toBeVisible();
  await panel.getByLabel("Name").fill("Business Checking");
  await panel.getByLabel("Type", { exact: true }).selectOption({ label: "Asset" });
  await panel.getByLabel("Detail type").selectOption({ label: "Checking" });
  await panel.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("link", { name: "Business Checking", exact: true })).toBeVisible();

  // A customer.
  await clickSetupLink(page, "Customers");
  await expect(page.getByRole("heading", { name: "Customers", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add a customer" }).click();
  await field(page, "Name", true).fill("Acme Anvils");
  await field(page, /^Email/).fill("pay@acme.example");
  await page.getByRole("button", { name: "Add customer" }).click();
  await expect(page.getByText("Acme Anvils", { exact: true })).toBeVisible();

  // An invoice for them.
  await nav.getByRole("link", { name: "Invoices", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Invoices", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "New invoice" }).click();
  await expect(page.getByRole("heading", { name: "New invoice" })).toBeVisible();
  await field(page, "Customer", true).selectOption({ label: "Acme Anvils" });
  await field(page, "Invoice date", true).fill(today);
  await field(page, "Line 1 description").fill("Logo design");
  await field(page, "Line 1 quantity").fill("2");
  await field(page, "Line 1 price").fill("521");
  await pickFrom(page, field(page, "Line 1 account"), "Service", /Service Revenue/);
  await expect(page.getByText("$1,042.00").first()).toBeVisible();
  await page.getByRole("button", { name: "Issue invoice" }).click();
  await expect(page.getByRole("heading", { name: "Invoice INV-1001" })).toBeVisible();
  await expect(page.getByText("Saved. This invoice is in the ledger.")).toBeVisible();

  // The customer's payment arrives from the bank.
  await page.goto(`${bookUrl}/import`);
  await expect(page.getByRole("heading", { name: "Import transactions" })).toBeVisible();
  await page
    .getByLabel("Account", { exact: true })
    .filter({ visible: true })
    .selectOption({ label: "Business Checking" });
  await page
    .locator('input[type="file"]')
    .filter({ visible: true })
    .setInputFiles({
      name: "bank.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(`Date,Description,Amount\n${today},ACH DEPOSIT ACME ANVILS,1042.00\n`),
    });
  await expect(page.getByText("1 row read")).toBeVisible();
  await page.getByRole("button", { name: "Check for duplicates" }).click();
  await page.getByRole("button", { name: "Send 1 to review" }).click();
  await expect(page.getByRole("heading", { name: "For review" })).toBeVisible();

  // For review offers it as the invoice's payment.
  const row = page.getByRole("listitem").filter({ hasText: "ACH DEPOSIT ACME ANVILS" });
  await expect(row.getByText("Pays an invoice?")).toBeVisible();
  await expect(row.getByLabel(/Category for/)).toContainText("Payment of INV-1001 (Acme Anvils)");
  await row.getByRole("button", { name: /^Record / }).click();
  await expect(page.getByText("Recorded as payment of INV-1001.")).toBeVisible();
  await expect(page.getByText("All caught up.")).toBeVisible();

  // Paid, and nothing is left in Receivable.
  await page.goto(`${bookUrl}/invoices?status=all`);
  const invoiceRow = page.getByRole("row").filter({ hasText: "INV-1001" });
  await expect(invoiceRow.getByText("Paid", { exact: true })).toBeVisible();
  await page.goto(`${bookUrl}/reports/receivables`);
  await expect(page.getByRole("heading", { name: "A/R aging" })).toBeVisible();
  await expect(page.getByText("Nothing open on this date.")).toBeVisible();
  await page.goto(`${bookUrl}/reports/balance-sheet?empty=1&basis=accrual`);
  const ar = page.getByRole("row").filter({ hasText: "Accounts Receivable" });
  await expect(ar).toContainText("$0.00");
  const bank = page.getByRole("row").filter({ hasText: "Business Checking" });
  await expect(bank).toContainText("$1,042.00");
});
