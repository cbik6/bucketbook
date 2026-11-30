import { and, eq, isNull, sql } from "drizzle-orm";
import type { AccountType, SystemRole } from "@/lib/account-types";
import type { DbOrTx } from "../db/client";
import { accounts } from "../db/schema";
import { UserFacingError } from "../errors";

const DEFAULTS: Record<
  SystemRole,
  { name: string; type: AccountType; subtype: string; description: string }
> = {
  opening_balance_equity: {
    type: "equity",
    name: "Opening Balance Equity",
    subtype: "opening_balance",
    description: "What your accounts held when you started tracking them.",
  },
  retained_earnings: {
    type: "equity",
    name: "Retained Earnings",
    subtype: "retained_earnings",
    description: "Past years' net income.",
  },
  unrealized_gains: {
    type: "equity",
    name: "Unrealized Gains and Losses",
    subtype: "other_equity",
    description: "Changes in the value of investments, kept out of income and spending.",
  },
  accounts_receivable: {
    name: "Accounts Receivable",
    type: "asset",
    subtype: "other_current_asset",
    description: "What customers owe you on open invoices.",
  },
  accounts_payable: {
    name: "Accounts Payable",
    type: "liability",
    subtype: "other_current_liability",
    description: "What you owe vendors on unpaid bills.",
  },
  inventory_asset: {
    name: "Inventory Asset",
    type: "asset",
    subtype: "other_current_asset",
    description: "What the stock you have on hand cost.",
  },
  cost_of_goods_sold: {
    name: "Cost of Goods Sold",
    type: "expense",
    subtype: "cost_of_goods_sold",
    description: "What the inventory you sold cost you.",
  },
};

/** The book's account for a system role, created the first time it is needed. */
export async function systemAccount(tx: DbOrTx, bookId: string, role: SystemRole): Promise<string> {
  const [found] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.bookId, bookId), eq(accounts.systemRole, role)));
  if (found) return found.id;
  const d = DEFAULTS[role];
  const [row] = await tx
    .insert(accounts)
    .values({
      bookId,
      name: d.name,
      description: d.description,
      type: d.type,
      subtype: d.subtype,
      isSystem: true,
      systemRole: role,
      sortOrder: 900,
    })
    .onConflictDoNothing()
    .returning({ id: accounts.id });
  if (row) return row.id;
  // Books from the Small Business template before 0021 already have a top-level
  // Cost of Goods Sold account: give it the role rather than making a second one.
  const [adopt] = await tx
    .update(accounts)
    .set({ systemRole: role, isSystem: true })
    .where(
      and(
        eq(accounts.bookId, bookId),
        isNull(accounts.systemRole),
        isNull(accounts.parentAccountId),
        eq(accounts.type, d.type),
        eq(accounts.subtype, d.subtype),
        sql`lower(${accounts.name}) = lower(${d.name})`,
      ),
    )
    .returning({ id: accounts.id });
  if (adopt) return adopt.id;
  const [again] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.bookId, bookId), eq(accounts.systemRole, role)));
  if (!again) {
    throw new UserFacingError(
      `Bucketbook needs an account called ${d.name}, and another account already has that name. Rename it, then try again.`,
    );
  }
  return again.id;
}
