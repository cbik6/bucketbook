import { eq } from "drizzle-orm";
import "server-only";
import { type AccountOptionGroup, accountOptionGroups } from "@/lib/account-options";
import { type ClassOption, classOptions } from "@/lib/classes";
import { todayIso } from "@/lib/dates";
import { listAccounts } from "../accounts/service";
import { classChoices } from "../classes/service";
import { getDb } from "../db/client";
import { books } from "../db/schema";

/** Account choices for the entry form. */
export async function entryFormAccounts(
  bookId: string,
  keepIds: string[] = [],
): Promise<AccountOptionGroup[]> {
  const db = getDb();
  const [rows, [book]] = await Promise.all([
    listAccounts(db, bookId),
    db.select({ postToParents: books.postToParents }).from(books).where(eq(books.id, bookId)),
  ]);
  return accountOptionGroups(rows, keepIds, { blockParents: book?.postToParents === false });
}

/** Class choices for line pickers, or null when the book doesn't track classes. */
export type ClassSetup = {
  options: ClassOption[];
  /** Point out income and expense lines without a class. */
  warnUnclassified: boolean;
};

export async function lineClassSetup(
  book: { id: string; classTracking: boolean; classWarnUnclassified: boolean },
  keepIds: (string | null)[] = [],
): Promise<ClassSetup | null> {
  if (!book.classTracking) return null;
  const rows = await classChoices(getDb(), book.id);
  return {
    options: classOptions(rows, keepIds),
    warnUnclassified: book.classWarnUnclassified,
  };
}

/** The server's idea of today; the entry form corrects it to the viewer's time zone. */
export function serverToday(): string {
  return todayIso(process.env.TZ || undefined);
}
