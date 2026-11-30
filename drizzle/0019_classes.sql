CREATE TABLE "classes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"parent_class_id" uuid,
	"name" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "classes_book_id_id_key" UNIQUE("book_id","id"),
	CONSTRAINT "classes_name_not_blank" CHECK (length(trim("classes"."name")) > 0),
	CONSTRAINT "classes_not_own_parent" CHECK ("classes"."parent_class_id" is null or "classes"."parent_class_id" <> "classes"."id")
);
--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "class_tracking" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "class_warn_unclassified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "journal_lines" ADD COLUMN "class_id" uuid;--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD COLUMN "suggested_class_id" uuid;--> statement-breakpoint
ALTER TABLE "classes" ADD CONSTRAINT "classes_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "classes" ADD CONSTRAINT "classes_parent_same_book_fk" FOREIGN KEY ("book_id","parent_class_id") REFERENCES "public"."classes"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "classes_parent_class_id_idx" ON "classes" USING btree ("parent_class_id");--> statement-breakpoint
CREATE UNIQUE INDEX "classes_sibling_name_key" ON "classes" USING btree ("book_id",coalesce("parent_class_id", '00000000-0000-0000-0000-000000000000'::uuid),lower("name"));--> statement-breakpoint
ALTER TABLE "journal_lines" ADD CONSTRAINT "journal_lines_class_fk" FOREIGN KEY ("book_id","class_id") REFERENCES "public"."classes"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_suggested_class_fk" FOREIGN KEY ("book_id","suggested_class_id") REFERENCES "public"."classes"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "journal_lines_class_idx" ON "journal_lines" USING btree ("class_id") WHERE "journal_lines"."class_id" is not null;--> statement-breakpoint
-- A line's class travels with it: posted lines still can't change, class included.
-- The one exception is merging two classes, which moves every line (history too) from
-- one class to the other inside a single transaction: it sets bucketbook.merging_class
-- to the class being merged away, and only lines of that class may then change class.
CREATE OR REPLACE FUNCTION ledger_merging_class(p_class_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p_class_id IS NOT NULL
     AND coalesce(current_setting('bucketbook.merging_class', true), '') = p_class_id::text
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION ledger_lines_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 OR ledger_deleting_book(OLD.book_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Journal lines cannot be deleted; post a new version or a reversal'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.is_current = true AND OLD.is_current = false THEN
    RAISE EXCEPTION 'A replaced journal line cannot become current again'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF (NEW.id, NEW.book_id, NEW.entry_id, NEW.version, NEW.line_number, NEW.account_id,
      NEW.debit_cents, NEW.credit_cents, NEW.memo, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.book_id, OLD.entry_id, OLD.version, OLD.line_number, OLD.account_id,
      OLD.debit_cents, OLD.credit_cents, OLD.memo, OLD.created_at) THEN
    RAISE EXCEPTION 'Journal lines cannot be edited in place; post a new version instead'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.class_id IS DISTINCT FROM OLD.class_id
     AND NOT (NEW.class_id IS NOT NULL AND ledger_merging_class(OLD.class_id)) THEN
    RAISE EXCEPTION 'A journal line''s class cannot be changed in place; post a new version instead'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Adds each line's class to the ledger_lines view (new columns go at the end,
-- so existing queries keep working).
CREATE OR REPLACE VIEW ledger_lines AS
SELECT
  l.id AS line_id,
  l.book_id,
  e.id AS entry_id,
  e.entry_number,
  e.kind AS entry_kind,
  e.entry_date,
  e.memo AS entry_memo,
  l.line_number,
  l.account_id,
  l.debit_cents,
  l.credit_cents,
  l.debit_cents - l.credit_cents AS net_cents,
  l.memo AS line_memo,
  e.payee AS entry_payee,
  l.class_id
FROM journal_lines l
JOIN journal_entries e ON e.id = l.entry_id AND l.version = e.current_version
WHERE l.is_current;
