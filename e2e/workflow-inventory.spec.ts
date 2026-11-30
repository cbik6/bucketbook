import { type Page, expect, test } from "@playwright/test";
import { clickSetupLink } from "./helpers";

/**
 * Inventory: an item bought on a bill and sold on an invoice. The bill puts
 * its cost in Inventory Asset, the sale moves the cost of what sold to Cost
 * of Goods Sold, the Profit and Loss shows Gross profit, and the inventory
 * valuation ties to the Balance Sheet. Runs on the install that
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

/** Opens a line's item list, searches it and picks the item. */
async function pickItem(page: Page, line: number, search: string, option: RegExp) {
  const trigger = field(page, `Line ${line} item`, true);
  const box = page.getByPlaceholder("Search items or SKUs").filter({ visible: true });
  // Clicks before the page is interactive are lost, so retry until the list opens.
  await expect(async () => {
    if (!(await box.isVisible())) await trigger.click();
    await expect(box).toBeVisible({ timeout: 1000 });
  }).toPass();
  await box.fill(search);
  await page.getByRole("option", { name: option }).filter({ visible: true }).first().click();
  await expect(box).toBeHidden();
}

async function addContact(page: Page, which: "Customers" | "Vendors", name: string) {
  await clickSetupLink(page, which);
  await expect(page.getByRole("heading", { name: which, exact: true })).toBeVisible();
  const one = which === "Customers" ? "customer" : "vendor";
  await page.getByRole("button", { name: `Add a ${one}` }).click();
  await field(page, "Name", true).fill(name);
  await page.getByRole("button", { name: `Add ${one}` }).click();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
}

test("inventory: buy an item on a bill, sell it on an invoice, see its cost and value", async ({
  page,
}) => {
  await signIn(page);

  await page.goto("/books/new");
  await page.getByLabel("Book name").fill("Widget Shop");
  await page.getByText("Small Business", { exact: true }).click();
  await page.getByRole("button", { name: /Create book/ }).click();
  await expect(page.getByRole("heading", { name: "Chart of accounts" })).toBeVisible();
  const bookUrl = new URL(page.url()).pathname.split("/").slice(0, 3).join("/");
  const nav = page.getByRole("navigation", { name: "Book" }).first();

  await addContact(page, "Vendors", "Widget Wholesale");
  await addContact(page, "Customers", "Corner Store");

  // An inventory item: Inventory Asset and Cost of Goods Sold are filled in.
  await nav.getByRole("link", { name: "Items", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Items", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "New item" }).click();
  await expect(page.getByRole("heading", { name: "New item" })).toBeVisible();
  await expect(page.getByRole("radio", { name: /^Inventory Stock/ })).toBeChecked();
  await field(page, "Name", true).fill("Widget");
  await field(page, /^SKU/).fill("W-1");
  await field(page, /^Unit/).fill("each");
  await field(page, /^Sale price/).fill("10");
  await field(page, /^Cost/).first().fill("3");
  await page.getByRole("button", { name: "Save item" }).click();
  await expect(page.getByRole("heading", { name: "Widget", exact: true })).toBeVisible();
  await expect(page.getByText("No stock yet.")).toBeVisible();

  // Buy 10 on a bill: the item fills in the line, at $3.00.
  await nav.getByRole("link", { name: "Bills", exact: true }).click();
  await page.getByRole("link", { name: "New bill" }).click();
  await expect(page.getByRole("heading", { name: "New bill" })).toBeVisible();
  await field(page, "Vendor", true).selectOption({ label: "Widget Wholesale" });
  await field(page, "Bill date", true).fill(today);
  await pickItem(page, 1, "W-1", /^Widget/);
  await expect(field(page, "Line 1 price")).toHaveValue("3.00");
  await expect(field(page, "Line 1 account")).toContainText("Inventory Asset");
  await field(page, "Line 1 quantity").fill("10");
  await expect(page.getByText("$30.00").first()).toBeVisible();
  await page.getByRole("button", { name: "Enter bill" }).click();
  await expect(page.getByRole("heading", { name: /^Bill BILL-/ })).toBeVisible();

  // Sell 4 on an invoice at $10.00: its cost is 4 x $3.00.
  await nav.getByRole("link", { name: "Invoices", exact: true }).click();
  await page.getByRole("link", { name: "New invoice" }).click();
  await expect(page.getByRole("heading", { name: "New invoice" })).toBeVisible();
  await field(page, "Customer", true).selectOption({ label: "Corner Store" });
  await field(page, "Invoice date", true).fill(today);
  await pickItem(page, 1, "Widg", /^Widget/);
  await expect(field(page, "Line 1 price")).toHaveValue("10.00");
  await field(page, "Line 1 quantity").fill("4");
  await page.getByRole("button", { name: "Issue invoice" }).click();
  await expect(page.getByRole("heading", { name: "Invoice INV-1001" })).toBeVisible();
  await expect(page.getByText("Cost $12.00")).toBeVisible();
  await expect(page.getByText(/Its cost of goods sold is/)).toBeVisible();

  // The cost of goods sold entry: Dr Cost of Goods Sold, Cr Inventory Asset.
  await page
    .getByText(/Its cost of goods sold is/)
    .getByRole("link")
    .last()
    .click();
  await expect(page.getByText("Cost of goods sold, invoice INV-1001")).toBeVisible();
  await expect(page.getByText(/This entry posts the cost of goods sold on/)).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "Cost of Goods Sold" })).toContainText(
    "$12.00",
  );

  // The item: 6 left, worth $18.00.
  await page.goto(`${bookUrl}/items`);
  const itemRow = page.getByRole("row").filter({ hasText: "Widget" });
  await expect(itemRow).toContainText("6 each");
  await expect(itemRow).toContainText("$18.00");

  // Profit and Loss: $40 of sales, $12 cost of goods sold, $28 gross profit.
  await page.goto(`${bookUrl}/reports/profit-loss?range=all&basis=accrual`);
  await expect(page.getByRole("heading", { name: "Profit and Loss" })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: "Total cost of goods sold" })).toContainText(
    "$12.00",
  );
  await expect(page.getByRole("row").filter({ hasText: "Gross profit" })).toContainText("$28.00");

  // The valuation report ties to Inventory Asset on the Balance Sheet.
  await page.goto(`${bookUrl}/reports`);
  await page.getByRole("link", { name: /Inventory valuation/ }).click();
  await expect(page.getByRole("heading", { name: "Inventory valuation" })).toBeVisible();
  const widget = page.getByRole("row").filter({ hasText: "W-1" });
  await expect(widget).toContainText("6 each");
  await expect(widget).toContainText("$3.00");
  await expect(widget).toContainText("$18.00");
  await expect(page.getByRole("row").filter({ hasText: "Total inventory" })).toContainText(
    "$18.00",
  );
  await expect(
    page.getByRole("row").filter({ hasText: "Inventory Asset on the Balance Sheet" }),
  ).toContainText("$18.00");
  await page.goto(`${bookUrl}/reports/balance-sheet?basis=accrual`);
  await expect(page.getByRole("row").filter({ hasText: "Inventory Asset" })).toContainText(
    "$18.00",
  );
});
