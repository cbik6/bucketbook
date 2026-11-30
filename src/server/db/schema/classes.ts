import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { books } from "./books";

/**
 * Classes: a second way to slice the books, across the chart of accounts. A
 * class is a rental property, a location, a department or a product line;
 * each journal line can carry one (journal_lines.class_id), and the Profit
 * and Loss can be filtered by class or split into a column per class.
 *
 * Classes nest like accounts: a composite foreign key on (book_id,
 * parent_class_id) keeps a class's parent in the same book.
 */
export const classes = pgTable(
  "classes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bookId: uuid("book_id")
      .notNull()
      .references(() => books.id, { onDelete: "cascade" }),
    parentClassId: uuid("parent_class_id"),
    name: text("name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    unique("classes_book_id_id_key").on(t.bookId, t.id),
    foreignKey({
      name: "classes_parent_same_book_fk",
      columns: [t.bookId, t.parentClassId],
      foreignColumns: [t.bookId, t.id],
    }),
    index("classes_parent_class_id_idx").on(t.parentClassId),
    // Sibling names are unique, ignoring case.
    uniqueIndex("classes_sibling_name_key").on(
      t.bookId,
      sql`coalesce(${t.parentClassId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      sql`lower(${t.name})`,
    ),
    check("classes_name_not_blank", sql`length(trim(${t.name})) > 0`),
    check(
      "classes_not_own_parent",
      sql`${t.parentClassId} is null or ${t.parentClassId} <> ${t.id}`,
    ),
  ],
);
