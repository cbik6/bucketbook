import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CLASS_NAME_MAX,
  type ClassLike,
  type ClassOption,
  UNCLASSIFIED,
  classAndDescendants,
  classLabels,
  classOptions,
  classTree,
  wouldMakeLoop,
} from "@/lib/classes";
import { recordAudit } from "../audit/record";
import type { Database, DbOrTx } from "../db/client";
import { bankRules, bankTransactions, books, classes, journalLines } from "../db/schema";
import { NotFoundError, UserFacingError } from "../errors";

/**
 * Classes: rental properties, locations, departments, product lines. A book
 * turns class tracking on in Book settings, keeps its list on the Classes
 * page, and tags journal lines with a class. Reports can then be filtered by
 * class and the Profit and Loss split into a column per class.
 *
 * A line's class is part of the posted line: changing it posts a new version
 * of the entry, like any other change. Merging two classes is the one change
 * that moves lines from one class to another in place (see 0019_classes.sql).
 */

type Actor = { userId: string };

export type ClassRef = ClassLike & { bookId: string };

/** Collapses spaces, so "Maple  St " and "Maple St" are one class. */
export const cleanClassName = (name: string) => name.replace(/\s+/g, " ").trim();

const classNameSchema = z
  .string()
  .transform(cleanClassName)
  .pipe(
    z
      .string()
      .min(1, "Enter the class's name.")
      .max(CLASS_NAME_MAX, `Keep the name under ${CLASS_NAME_MAX} characters.`),
  );

const refColumns = {
  id: classes.id,
  bookId: classes.bookId,
  name: classes.name,
  parentClassId: classes.parentClassId,
  sortOrder: classes.sortOrder,
  archivedAt: classes.archivedAt,
};

/** Every class in the book (archived ones too), for pickers, labels and reports. */
export async function classChoices(db: DbOrTx, bookId: string): Promise<ClassRef[]> {
  return db
    .select(refColumns)
    .from(classes)
    .where(eq(classes.bookId, bookId))
    .orderBy(asc(classes.sortOrder), asc(sql`lower(${classes.name})`));
}

/** id -> "Rentals: Maple St" for the book's classes. */
export async function classLabelMap(db: DbOrTx, bookId: string): Promise<Map<string, string>> {
  return classLabels(await classChoices(db, bookId));
}

/**
 * A report's class filter from the address bar: a class in this book (with
 * the classes under it), Unclassified, or nothing. Anything else is ignored.
 */
export type ClassFilter =
  { kind: "class"; id: string; label: string; ids: string[] } | { kind: "none"; label: string };

export function resolveClassFilter(
  rows: ClassLike[],
  value: string | undefined | null,
): ClassFilter | null {
  if (!value) return null;
  if (value === UNCLASSIFIED) return { kind: "none", label: "Unclassified" };
  if (!rows.some((r) => r.id === value)) return null;
  return {
    kind: "class",
    id: value,
    label: classLabels(rows).get(value) ?? "",
    ids: classAndDescendants(rows, value),
  };
}

export type ReportClassFilter = {
  rows: ClassRef[];
  /** Every class, archived ones marked, for the filter list. */
  options: ClassOption[];
  filter: ClassFilter | null;
  /** The value to keep in links: a class id, "none", or "". */
  value: string;
  /** For the report queries. */
  scope: string[] | "none" | undefined;
};

/**
 * A report page's class filter, or null when the book doesn't track classes
 * (then a class in the address bar is ignored and the report shows everything).
 */
export async function reportClassFilter(
  db: DbOrTx,
  book: { id: string; classTracking: boolean },
  raw: string | undefined,
): Promise<ReportClassFilter | null> {
  if (!book.classTracking) return null;
  const rows = await classChoices(db, book.id);
  const filter = resolveClassFilter(rows, raw);
  return {
    rows,
    options: classOptions(
      rows,
      rows.map((r) => r.id),
    ),
    filter,
    value: !filter ? "" : filter.kind === "none" ? UNCLASSIFIED : filter.id,
    scope: !filter ? undefined : filter.kind === "none" ? "none" : filter.ids,
  };
}

export type ClassRow = ClassRef & {
  depth: number;
  label: string;
  archived: boolean;
  /** Current lines tagged with exactly this class. */
  lineCount: number;
  /** Entries with at least one current line in this class. */
  entryCount: number;
  lastUsed: string | null;
  /** Rules that set this class. */
  ruleCount: number;
};

/** The Classes page: every class in tree order with how much it's used. */
export async function listClasses(db: DbOrTx, bookId: string): Promise<ClassRow[]> {
  const rows = await classChoices(db, bookId);
  const usage = await db.execute<{
    class_id: string;
    lines: number;
    entries: number;
    last_used: string | null;
  }>(sql`
    select class_id, count(*)::int as lines, count(distinct entry_id)::int as entries,
           max(entry_date)::text as last_used
    from ledger_lines
    where book_id = ${bookId} and class_id is not null
    group by class_id
  `);
  const rules = await db
    .select({
      classId: sql<string>`${bankRules.actions} ->> 'classId'`,
      n: sql<number>`count(*)::int`,
    })
    .from(bankRules)
    .where(and(eq(bankRules.bookId, bookId), sql`${bankRules.actions} ? 'classId'`))
    .groupBy(sql`${bankRules.actions} ->> 'classId'`);
  const used = new Map(usage.rows.map((r) => [r.class_id, r]));
  const ruleCounts = new Map(rules.map((r) => [r.classId, Number(r.n)]));
  const labels = classLabels(rows);
  return classTree(rows).map((r) => ({
    ...r,
    label: labels.get(r.id) ?? r.name,
    archived: Boolean(r.archivedAt),
    lineCount: Number(used.get(r.id)?.lines ?? 0),
    entryCount: Number(used.get(r.id)?.entries ?? 0),
    lastUsed: used.get(r.id)?.last_used ?? null,
    ruleCount: ruleCounts.get(r.id) ?? 0,
  }));
}

async function loadClass(tx: DbOrTx, bookId: string, classId: string) {
  if (!z.uuid().safeParse(classId).success) throw new NotFoundError("That class");
  const result = await tx.execute<{ id: string }>(
    sql`select id from classes where id = ${classId} and book_id = ${bookId} for update`,
  );
  if (!result.rows[0]) throw new NotFoundError("That class");
  const [row] = await tx.select().from(classes).where(eq(classes.id, classId));
  return row!;
}

/** A parent for a class: one of this book's classes, not archived. */
async function checkParent(tx: DbOrTx, bookId: string, parentId: string | null) {
  if (!parentId) return null;
  if (!z.uuid().safeParse(parentId).success) {
    throw new UserFacingError("Pick a parent class from the list.", "parentClassId");
  }
  const [p] = await tx
    .select({ id: classes.id, name: classes.name, archivedAt: classes.archivedAt })
    .from(classes)
    .where(and(eq(classes.id, parentId), eq(classes.bookId, bookId)));
  if (!p) throw new UserFacingError("That parent class isn't in this book.", "parentClassId");
  if (p.archivedAt) {
    throw new UserFacingError(`${p.name} is archived. Restore it first.`, "parentClassId");
  }
  return p.id;
}

async function assertNameFree(
  tx: DbOrTx,
  bookId: string,
  parentId: string | null,
  name: string,
  exceptId?: string,
) {
  const [taken] = await tx
    .select({ id: classes.id, name: classes.name })
    .from(classes)
    .where(
      and(
        eq(classes.bookId, bookId),
        parentId ? eq(classes.parentClassId, parentId) : isNull(classes.parentClassId),
        sql`lower(${classes.name}) = lower(${name})`,
        exceptId ? ne(classes.id, exceptId) : sql`true`,
      ),
    );
  if (taken) {
    throw new UserFacingError(
      exceptId
        ? `There's already a class named ${taken.name} there. To make them one, merge this class into it.`
        : `There's already a class named ${taken.name} there.`,
      "name",
    );
  }
}

function firstIssue(error: z.ZodError): never {
  const issue = error.issues[0]!;
  throw new UserFacingError(issue.message, String(issue.path[0] ?? ""));
}

const createSchema = z.object({
  name: classNameSchema,
  parentClassId: z.string().nullish(),
});

export async function createClass(db: Database, actor: Actor, bookId: string, raw: unknown) {
  const parsed = createSchema.safeParse(raw);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  return db.transaction(async (tx) => {
    const parentClassId = await checkParent(tx, bookId, input.parentClassId || null);
    await assertNameFree(tx, bookId, parentClassId, input.name);
    const [row] = await tx
      .insert(classes)
      .values({ bookId, name: input.name, parentClassId })
      .returning();
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "class",
      entityId: row!.id,
      action: "create",
      after: { name: row!.name, parentClassId },
    });
    return row!;
  });
}

const updateSchema = z.object({
  name: classNameSchema.optional(),
  parentClassId: z.string().nullish(),
  archived: z.boolean().optional(),
});

/**
 * Renames a class (every line in it shows the new name), moves it under
 * another class or to the top, or archives it. An archived class stays on the
 * lines that have it, but can't be picked for new ones.
 */
export async function updateClass(
  db: Database,
  actor: Actor,
  bookId: string,
  classId: string,
  raw: unknown,
) {
  const parsed = updateSchema.safeParse(raw);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  return db.transaction(async (tx) => {
    const before = await loadClass(tx, bookId, classId);
    const set: Partial<typeof classes.$inferInsert> = {};
    let parentId = before.parentClassId;
    if (input.parentClassId !== undefined && (input.parentClassId || null) !== parentId) {
      const next = input.parentClassId || null;
      const all = await classChoices(tx, bookId);
      if (next && wouldMakeLoop(all, classId, next)) {
        throw new UserFacingError(
          "A class can't go inside itself or one of its sub-classes.",
          "parentClassId",
        );
      }
      parentId = await checkParent(tx, bookId, next);
      set.parentClassId = parentId;
    }
    const name = input.name ?? before.name;
    if (name !== before.name) set.name = name;
    if (set.name !== undefined || set.parentClassId !== undefined) {
      await assertNameFree(tx, bookId, parentId, name, classId);
    }
    if (input.archived !== undefined && input.archived !== Boolean(before.archivedAt)) {
      if (input.archived) {
        const [child] = await tx
          .select({ name: classes.name })
          .from(classes)
          .where(and(eq(classes.parentClassId, classId), isNull(classes.archivedAt)))
          .limit(1);
        if (child) {
          throw new UserFacingError(
            `${before.name} has sub-classes in use, like ${child.name}. Archive or move them first.`,
          );
        }
      } else if (before.parentClassId) {
        const [parent] = await tx
          .select({ name: classes.name, archivedAt: classes.archivedAt })
          .from(classes)
          .where(eq(classes.id, before.parentClassId));
        if (parent?.archivedAt && set.parentClassId === undefined) {
          throw new UserFacingError(
            `${before.name} is inside ${parent.name}, which is archived. Restore ${parent.name} first.`,
          );
        }
      }
      set.archivedAt = input.archived ? new Date() : null;
    }
    if (Object.keys(set).length === 0) return before;
    const [after] = await tx.update(classes).set(set).where(eq(classes.id, classId)).returning();
    if (set.archivedAt) {
      // Rules and waiting suggestions stop offering an archived class.
      await tx
        .update(bankTransactions)
        .set({ suggestedClassId: null })
        .where(
          and(
            eq(bankTransactions.suggestedClassId, classId),
            sql`${bankTransactions.status} in ('pending', 'review')`,
          ),
        );
    }
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "class",
      entityId: classId,
      action:
        set.archivedAt !== undefined && Object.keys(set).length === 1
          ? set.archivedAt
            ? "archive"
            : "unarchive"
          : "update",
      before: {
        name: before.name,
        parentClassId: before.parentClassId,
        archived: Boolean(before.archivedAt),
      },
      after: {
        name: after!.name,
        parentClassId: after!.parentClassId,
        archived: Boolean(after!.archivedAt),
      },
    });
    return after!;
  });
}

/**
 * Merges one class into another: every line in it (current and earlier
 * versions), its sub-classes, rule actions and waiting suggestions move to
 * the other class, and it's removed. Reports then show one class where there
 * were two, for every period.
 */
export async function mergeClasses(
  db: Database,
  actor: Actor,
  bookId: string,
  fromId: string,
  intoId: string,
) {
  if (fromId === intoId) throw new UserFacingError("Pick a different class to merge into.", "into");
  return db.transaction(async (tx) => {
    const [first, second] = [fromId, intoId].sort();
    const locked = new Map([
      [first!, await loadClass(tx, bookId, first!)],
      [second!, await loadClass(tx, bookId, second!)],
    ]);
    const from = locked.get(fromId)!;
    const into = locked.get(intoId)!;
    const all = await classChoices(tx, bookId);
    if (classAndDescendants(all, fromId).includes(intoId)) {
      throw new UserFacingError(
        `${into.name} is inside ${from.name}. Move it out first, or merge it into ${from.name} instead.`,
        "into",
      );
    }
    // Sub-classes move under the class that stays; a name clash needs a rename first.
    const subs = all.filter((c) => c.parentClassId === fromId);
    for (const s of subs) {
      const clash = all.find(
        (c) =>
          c.parentClassId === intoId &&
          c.id !== s.id &&
          c.name.toLowerCase() === s.name.toLowerCase(),
      );
      if (clash) {
        throw new UserFacingError(
          `Both classes have a sub-class named ${s.name}. Merge or rename one of them first.`,
          "into",
        );
      }
    }
    if (subs.length) {
      await tx
        .update(classes)
        .set({ parentClassId: intoId })
        .where(eq(classes.parentClassId, fromId));
    }
    // The ledger guard lets lines change class only for the class being merged away,
    // and only inside this transaction.
    await tx.execute(sql`select set_config('bucketbook.merging_class', ${fromId}, true)`);
    const moved = await tx
      .update(journalLines)
      .set({ classId: intoId })
      .where(and(eq(journalLines.bookId, bookId), eq(journalLines.classId, fromId)))
      .returning({ entryId: journalLines.entryId, isCurrent: journalLines.isCurrent });
    await tx.execute(sql`select set_config('bucketbook.merging_class', '', true)`);
    await tx
      .update(bankTransactions)
      .set({ suggestedClassId: intoId })
      .where(eq(bankTransactions.suggestedClassId, fromId));
    await tx
      .update(bankRules)
      .set({
        actions: sql`jsonb_set(${bankRules.actions}, '{classId}', to_jsonb(${intoId}::text))`,
      })
      .where(
        and(eq(bankRules.bookId, bookId), sql`${bankRules.actions} ->> 'classId' = ${fromId}`),
      );
    if (into.archivedAt && !from.archivedAt) {
      await tx.update(classes).set({ archivedAt: null }).where(eq(classes.id, intoId));
    }
    await tx.delete(classes).where(eq(classes.id, fromId));
    const entries = new Set(moved.filter((m) => m.isCurrent).map((m) => m.entryId)).size;
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "class",
      entityId: intoId,
      action: "update",
      before: { name: from.name },
      after: { name: into.name, mergedFrom: from.name, lines: moved.length, entries },
    });
    return { entries, lines: moved.length };
  });
}

const settingsSchema = z.object({
  enabled: z.boolean(),
  warnUnclassified: z.boolean().default(false),
});

/**
 * Turns class tracking on or off for a book. Off hides classes everywhere
 * (pickers, the Classes page, report filters); lines keep the classes they
 * have, and turning it back on shows them again.
 */
export async function setClassTracking(db: Database, actor: Actor, bookId: string, raw: unknown) {
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) firstIssue(parsed.error);
  const input = parsed.data;
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select({
        classTracking: books.classTracking,
        classWarnUnclassified: books.classWarnUnclassified,
      })
      .from(books)
      .where(eq(books.id, bookId));
    if (!before) throw new NotFoundError("That book");
    const after = {
      classTracking: input.enabled,
      classWarnUnclassified: input.enabled && input.warnUnclassified,
    };
    if (
      before.classTracking === after.classTracking &&
      before.classWarnUnclassified === after.classWarnUnclassified
    ) {
      return after;
    }
    await tx.update(books).set(after).where(eq(books.id, bookId));
    await recordAudit(tx, {
      bookId,
      userId: actor.userId,
      entityType: "book",
      entityId: bookId,
      action: "update",
      before,
      after,
    });
    return after;
  });
}
