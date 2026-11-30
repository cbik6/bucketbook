import { type Locator, type Page, expect, test } from "@playwright/test";
import { clickSetupLink, pickFrom } from "./helpers";

/**
 * Classes: turned on in Book settings, added on the Classes page, put on a
 * journal line, and read back in the Profit and Loss by class. Turns class
 * tracking off again at the end, so later specs see the book as before.
 */

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill("pat@example.test");
  await page.getByLabel("Password").fill("a long test password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Chart of accounts" })).toBeVisible();
}

const field = (page: Page, label: string | RegExp, exact = false) =>
  page.getByLabel(label, { exact }).filter({ visible: true });

/** Opens a class list, searches it and picks the class. */
async function pickClass(page: Page, trigger: Locator, name: string) {
  const box = page.getByPlaceholder("Search classes").filter({ visible: true });
  await expect(async () => {
    if (!(await box.isVisible())) await trigger.click();
    await expect(box).toBeVisible({ timeout: 1000 });
  }).toPass();
  await box.fill(name);
  await page.getByRole("option", { name }).filter({ visible: true }).first().click();
  await expect(box).toBeHidden();
}

async function setTracking(page: Page, bookUrl: string, on: boolean) {
  await page.goto(`${bookUrl}/settings`);
  const box = page.getByLabel("Track classes on this book's lines");
  await expect(async () => {
    await box.setChecked(on);
    await expect(box).toBeChecked({ checked: on, timeout: 1000 });
  }).toPass();
  const save = page.getByRole("button", { name: "Save class tracking" });
  // Already as wanted (a rerun): nothing to save.
  if (await save.isDisabled()) return;
  await save.click();
  await expect(page.getByText(on ? /Class tracking is on/ : /Class tracking is off/)).toBeVisible();
}

test("classes: tag a line and see the Profit and Loss by class", async ({ page }) => {
  await signIn(page);
  const bookUrl = new URL(page.url()).pathname.split("/").slice(0, 3).join("/");

  await setTracking(page, bookUrl, true);

  // Add two classes on the Classes page, now in Setup.
  await clickSetupLink(page, "Classes");
  await expect(page.getByRole("heading", { level: 1, name: "Classes", exact: true })).toBeVisible();
  for (const name of ["Maple St", "Oak Ave"]) {
    await page.getByRole("textbox", { name: "Name", exact: true }).fill(name);
    await page.getByRole("button", { name: "Add class" }).click();
    await expect(page.getByText(`Added ${name}.`)).toBeVisible();
  }
  const list = page.getByRole("list", { name: "Classes" });
  await expect(list.getByText("Maple St", { exact: true })).toBeVisible();

  // A journal entry with a class on its expense line.
  await page.goto(`${bookUrl}/journal/new`);
  await expect(page.getByRole("heading", { name: "New journal entry" })).toBeVisible();
  await pickFrom(page, field(page, "Line 1 account"), "Utilities", /Utilities/);
  await field(page, "Line 1 debit").fill("80.00");
  await pickClass(page, field(page, "Line 1 class"), "Maple St");
  await expect(field(page, "Line 1 class")).toContainText("Maple St");
  await pickFrom(page, field(page, "Line 2 account"), "Checking", /Checking/);
  await page.getByRole("button", { name: "Post entry" }).click();
  await expect(page.getByText("Saved. This entry is in the ledger.")).toBeVisible();
  const utilitiesLine = page.getByRole("row").filter({ hasText: "Utilities" });
  await expect(utilitiesLine.getByRole("link", { name: "Maple St" })).toBeVisible();

  // The Profit and Loss by class has a column per class, Unclassified, and a Total.
  await page
    .getByRole("navigation", { name: "Book" })
    .first()
    .getByRole("link", { name: "Reports" })
    .click();
  await page.getByRole("link", { name: /Profit and Loss by class/ }).click();
  await expect(page.getByRole("heading", { name: "Profit and Loss by class" })).toBeVisible();
  await page.goto(`${bookUrl}/reports/profit-loss?range=all&byclass=1`);
  const head = page.getByRole("row").first();
  await expect(head.getByRole("columnheader", { name: "Maple St" })).toBeVisible();
  await expect(head.getByRole("columnheader", { name: "Oak Ave" })).toBeVisible();
  await expect(head.getByRole("columnheader", { name: "Total" })).toBeVisible();
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: "Utilities" }) });
  await expect(row.getByRole("cell").nth(1)).toHaveText("$80.00");

  // Filtered to the class, the register behind a number shows only its lines.
  await page.goto(`${bookUrl}/reports/profit-loss?range=all`);
  await expect(async () => {
    await page
      .getByRole("combobox", { name: "Class", exact: true })
      .filter({ visible: true })
      .selectOption({ label: "Maple St" });
    await expect(page.getByText(/Maple St only\./)).toBeVisible({ timeout: 3000 });
  }).toPass();
  await page.getByRole("link", { name: "Utilities" }).click();
  await expect(page.getByText("Maple St balance")).toBeVisible();

  await setTracking(page, bookUrl, false);
});
