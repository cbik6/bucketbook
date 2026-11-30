CREATE TABLE "items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"name" text NOT NULL,
	"sku" text,
	"description" text,
	"type" text NOT NULL,
	"unit" text,
	"sale_price_cents" bigint,
	"purchase_cost_cents" bigint,
	"income_account_id" uuid,
	"expense_account_id" uuid,
	"inventory_account_id" uuid,
	"preferred_vendor_id" uuid,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "items_book_id_id_key" UNIQUE("book_id","id"),
	CONSTRAINT "items_type_check" CHECK ("items"."type" in ('inventory', 'non_inventory', 'service')),
	CONSTRAINT "items_name_not_blank" CHECK (length(trim("items"."name")) > 0),
	CONSTRAINT "items_sku_not_blank" CHECK ("items"."sku" is null or length(trim("items"."sku")) > 0),
	CONSTRAINT "items_inventory_accounts" CHECK (("items"."type" = 'inventory') = ("items"."inventory_account_id" is not null)
        and ("items"."type" <> 'inventory' or "items"."expense_account_id" is not null)),
	CONSTRAINT "items_prices_nonnegative" CHECK (coalesce("items"."sale_price_cents", 0) >= 0 and coalesce("items"."purchase_cost_cents", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_adjustment_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"adjustment_id" uuid NOT NULL,
	"line_number" integer NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity_milli" bigint NOT NULL,
	"value_cents" bigint,
	CONSTRAINT "inventory_adjustment_lines_line_key" UNIQUE("adjustment_id","line_number"),
	CONSTRAINT "inventory_adjustment_lines_something" CHECK ("inventory_adjustment_lines"."quantity_milli" <> 0 or coalesce("inventory_adjustment_lines"."value_cents", 0) <> 0)
);
--> statement-breakpoint
CREATE TABLE "inventory_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"adjustment_date" date NOT NULL,
	"account_id" uuid NOT NULL,
	"memo" text,
	"entry_id" uuid,
	"voided_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_adjustments_book_id_id_key" UNIQUE("book_id","id"),
	CONSTRAINT "inventory_adjustments_kind_check" CHECK ("inventory_adjustments"."kind" in ('quantity', 'value', 'opening'))
);
--> statement-breakpoint
CREATE TABLE "stock_movements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"movement_date" date NOT NULL,
	"quantity_milli" bigint NOT NULL,
	"cost_cents" bigint DEFAULT 0 NOT NULL,
	"cost_source" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"quantity_after_milli" bigint DEFAULT 0 NOT NULL,
	"value_after_cents" bigint DEFAULT 0 NOT NULL,
	"document_id" uuid,
	"document_line_id" uuid,
	"adjustment_id" uuid,
	"adjustment_line_id" uuid,
	"source_created_at" timestamp with time zone NOT NULL,
	"line_number" integer NOT NULL,
	"entry_id" uuid,
	"asset_account_id" uuid NOT NULL,
	"offset_account_id" uuid,
	"class_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_movements_kind_check" CHECK ("stock_movements"."kind" in ('opening', 'purchase', 'sale', 'adjustment')),
	CONSTRAINT "stock_movements_cost_source_check" CHECK ("stock_movements"."cost_source" in ('fixed', 'method')),
	CONSTRAINT "stock_movements_source" CHECK (case "stock_movements"."kind"
        when 'purchase' then "stock_movements"."document_line_id" is not null and "stock_movements"."document_id" is not null and "stock_movements"."quantity_milli" > 0
        when 'sale' then "stock_movements"."document_line_id" is not null and "stock_movements"."document_id" is not null and "stock_movements"."quantity_milli" < 0
        when 'opening' then "stock_movements"."adjustment_line_id" is not null and "stock_movements"."adjustment_id" is not null and "stock_movements"."quantity_milli" > 0
        else "stock_movements"."adjustment_line_id" is not null and "stock_movements"."adjustment_id" is not null end),
	CONSTRAINT "stock_movements_cost_sign" CHECK (case when "stock_movements"."quantity_milli" > 0 then "stock_movements"."cost_cents" >= 0
               when "stock_movements"."quantity_milli" < 0 then "stock_movements"."cost_cents" <= 0
               else true end),
	CONSTRAINT "stock_movements_running_nonnegative" CHECK ("stock_movements"."quantity_after_milli" >= 0 and "stock_movements"."value_after_cents" >= 0
        and ("stock_movements"."quantity_after_milli" > 0 or "stock_movements"."value_after_cents" = 0))
);
--> statement-breakpoint
ALTER TABLE "accounts" DROP CONSTRAINT "accounts_system_role_check";--> statement-breakpoint
ALTER TABLE "journal_entries" DROP CONSTRAINT "journal_entries_kind_check";--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "inventory_method" text DEFAULT 'fifo' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_lines" ADD COLUMN "item_id" uuid;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "inventory_entry_id" uuid;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_preferred_vendor_id_payees_id_fk" FOREIGN KEY ("preferred_vendor_id") REFERENCES "public"."payees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_income_account_fk" FOREIGN KEY ("book_id","income_account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_expense_account_fk" FOREIGN KEY ("book_id","expense_account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_inventory_account_fk" FOREIGN KEY ("book_id","inventory_account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_adjustment_lines" ADD CONSTRAINT "inventory_adjustment_lines_adjustment_fk" FOREIGN KEY ("book_id","adjustment_id") REFERENCES "public"."inventory_adjustments"("book_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_adjustment_lines" ADD CONSTRAINT "inventory_adjustment_lines_item_fk" FOREIGN KEY ("book_id","item_id") REFERENCES "public"."items"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_adjustments" ADD CONSTRAINT "inventory_adjustments_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_adjustments" ADD CONSTRAINT "inventory_adjustments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_adjustments" ADD CONSTRAINT "inventory_adjustments_account_fk" FOREIGN KEY ("book_id","account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_adjustments" ADD CONSTRAINT "inventory_adjustments_entry_fk" FOREIGN KEY ("book_id","entry_id") REFERENCES "public"."journal_entries"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_document_line_id_document_lines_id_fk" FOREIGN KEY ("document_line_id") REFERENCES "public"."document_lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_adjustment_line_id_inventory_adjustment_lines_id_fk" FOREIGN KEY ("adjustment_line_id") REFERENCES "public"."inventory_adjustment_lines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_item_fk" FOREIGN KEY ("book_id","item_id") REFERENCES "public"."items"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_document_fk" FOREIGN KEY ("book_id","document_id") REFERENCES "public"."documents"("book_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_adjustment_fk" FOREIGN KEY ("book_id","adjustment_id") REFERENCES "public"."inventory_adjustments"("book_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_entry_fk" FOREIGN KEY ("book_id","entry_id") REFERENCES "public"."journal_entries"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_asset_account_fk" FOREIGN KEY ("book_id","asset_account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_offset_account_fk" FOREIGN KEY ("book_id","offset_account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_class_fk" FOREIGN KEY ("book_id","class_id") REFERENCES "public"."classes"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "items_book_name_key" ON "items" USING btree ("book_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "items_book_sku_key" ON "items" USING btree ("book_id",lower("sku")) WHERE "items"."sku" is not null;--> statement-breakpoint
CREATE INDEX "inventory_adjustments_book_date_idx" ON "inventory_adjustments" USING btree ("book_id","adjustment_date");--> statement-breakpoint
CREATE INDEX "stock_movements_item_idx" ON "stock_movements" USING btree ("item_id","position");--> statement-breakpoint
CREATE INDEX "stock_movements_entry_idx" ON "stock_movements" USING btree ("entry_id") WHERE "stock_movements"."entry_id" is not null;--> statement-breakpoint
CREATE INDEX "stock_movements_document_idx" ON "stock_movements" USING btree ("document_id") WHERE "stock_movements"."document_id" is not null;--> statement-breakpoint
CREATE INDEX "stock_movements_adjustment_idx" ON "stock_movements" USING btree ("adjustment_id") WHERE "stock_movements"."adjustment_id" is not null;--> statement-breakpoint
ALTER TABLE "document_lines" ADD CONSTRAINT "document_lines_item_fk" FOREIGN KEY ("book_id","item_id") REFERENCES "public"."items"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_inventory_entry_fk" FOREIGN KEY ("book_id","inventory_entry_id") REFERENCES "public"."journal_entries"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_lines_item_idx" ON "document_lines" USING btree ("item_id") WHERE "document_lines"."item_id" is not null;--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_inventory_method_check" CHECK ("books"."inventory_method" in ('fifo', 'average'));--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_system_role_check" CHECK ("accounts"."system_role" is null or "accounts"."system_role" in ('opening_balance_equity', 'retained_earnings', 'unrealized_gains', 'accounts_receivable', 'accounts_payable', 'inventory_asset', 'cost_of_goods_sold'));--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_kind_check" CHECK ("journal_entries"."kind" in ('manual', 'opening_balance', 'reversal', 'bank', 'transfer', 'bucket', 'valuation', 'invoice', 'bill', 'payment', 'inventory'));--> statement-breakpoint
-- Business books that already have a top-level Cost of Goods Sold account (the Small
-- Business template's 5010) give it the new system role, so inventory posts there
-- instead of making a second one. Inventory Asset is created the first time it's needed.
UPDATE "accounts" a SET "system_role" = 'cost_of_goods_sold', "is_system" = true
 WHERE a."system_role" IS NULL
   AND a."parent_account_id" IS NULL
   AND a."type" = 'expense'
   AND a."subtype" = 'cost_of_goods_sold'
   AND lower(a."name") = 'cost of goods sold'
   AND NOT EXISTS (
     SELECT 1 FROM "accounts" o
      WHERE o."book_id" = a."book_id" AND o."system_role" = 'cost_of_goods_sold'
   );
--> statement-breakpoint

-- Guards for inventory, in the style of 0002_ledger_guards and 0020_invoices_bills: the
-- database refuses a stock ledger that doesn't add up, or that doesn't tie to the
-- journal, even if application code has a bug. Checked at COMMIT, so the app can
-- rebuild an item's movements and the entries they post in one transaction.

-- 1. An item's stock ledger adds up. Replayed in `position` order, the running quantity
--    and value match each row's quantity_after_milli and value_after_cents, dates never
--    go backwards, and stock never goes below zero (each row's check constraint covers
--    that once the running figures are right). Each item is checked once per commit.
CREATE FUNCTION inventory_assert_item(p_item_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_done text;
  v_qty bigint := 0;
  v_value bigint := 0;
  v_date date := NULL;
  v_name text;
  r record;
BEGIN
  v_done := coalesce(current_setting('bucketbook.inventory_checked_items', true), '');
  IF position(p_item_id::text IN v_done) > 0 THEN
    RETURN;
  END IF;
  PERFORM set_config('bucketbook.inventory_checked_items', v_done || p_item_id::text || ',', true);
  SELECT name INTO v_name FROM items WHERE id = p_item_id;
  IF NOT FOUND THEN
    RETURN; -- removed with its book
  END IF;
  FOR r IN SELECT movement_date, quantity_milli, cost_cents, quantity_after_milli,
                  value_after_cents
             FROM stock_movements WHERE item_id = p_item_id
            ORDER BY position, id LOOP
    v_qty := v_qty + r.quantity_milli;
    v_value := v_value + r.cost_cents;
    IF v_date IS NOT NULL AND r.movement_date < v_date THEN
      RAISE EXCEPTION 'The stock ledger of % is out of date order', v_name
        USING ERRCODE = 'check_violation';
    END IF;
    v_date := r.movement_date;
    IF v_qty <> r.quantity_after_milli OR v_value <> r.value_after_cents THEN
      RAISE EXCEPTION 'The stock ledger of % does not add up', v_name
        USING ERRCODE = 'check_violation';
    END IF;
    IF v_qty < 0 OR v_value < 0 OR (v_qty = 0 AND v_value <> 0) THEN
      RAISE EXCEPTION 'The stock of % would go below zero', v_name
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
END;
$$;
--> statement-breakpoint
-- 2. The ledger ties to the stock ledger. For each entry that posts stock movements, its
--    current lines on each inventory asset account net to exactly those movements' costs.
CREATE FUNCTION inventory_assert_entry(p_entry_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_done text;
  v_number integer;
  v_bad integer;
BEGIN
  IF p_entry_id IS NULL THEN
    RETURN;
  END IF;
  v_done := coalesce(current_setting('bucketbook.inventory_checked_entries', true), '');
  IF position(p_entry_id::text IN v_done) > 0 THEN
    RETURN;
  END IF;
  PERFORM set_config('bucketbook.inventory_checked_entries', v_done || p_entry_id::text || ',', true);
  SELECT entry_number INTO v_number FROM journal_entries WHERE id = p_entry_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT count(*) INTO v_bad FROM (
    SELECT m.asset_account_id,
           sum(m.cost_cents) AS stock,
           (SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0)
              FROM journal_lines l
             WHERE l.entry_id = p_entry_id AND l.is_current
               AND l.account_id = m.asset_account_id) AS posted
      FROM stock_movements m
     WHERE m.entry_id = p_entry_id
     GROUP BY m.asset_account_id
  ) t WHERE t.stock <> t.posted;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'Journal entry % does not post what its stock movements cost', v_number
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION inventory_check_movement_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM inventory_assert_item(OLD.item_id);
  ELSE
    PERFORM inventory_assert_item(NEW.item_id);
    PERFORM inventory_assert_entry(NEW.entry_id);
    IF TG_OP = 'UPDATE' AND OLD.item_id <> NEW.item_id THEN
      PERFORM inventory_assert_item(OLD.item_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER stock_movements_add_up
  AFTER INSERT OR UPDATE OR DELETE ON stock_movements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION inventory_check_movement_trigger();
--> statement-breakpoint
CREATE FUNCTION inventory_check_entry_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM stock_movements WHERE entry_id = NEW.id) THEN
    PERFORM inventory_assert_entry(NEW.id);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_entries_tie_to_stock
  AFTER UPDATE OF current_version ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION inventory_check_entry_trigger();
--> statement-breakpoint
-- 3. A book's costing method changes only while it has no stock movements: changing it
--    later would quietly rewrite the cost of every sale already in the books.
CREATE FUNCTION inventory_method_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.inventory_method <> OLD.inventory_method
     AND EXISTS (SELECT 1 FROM stock_movements WHERE book_id = NEW.id) THEN
    RAISE EXCEPTION 'The inventory costing method cannot change once the book has stock movements'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER books_inventory_method_guard
  BEFORE UPDATE OF inventory_method ON books
  FOR EACH ROW EXECUTE FUNCTION inventory_method_guard();
--> statement-breakpoint
-- 4. An item with stock movements keeps its type and its inventory asset account, so its
--    history stays on the account it was posted to.
CREATE FUNCTION inventory_items_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.type, NEW.inventory_account_id, NEW.book_id)
     IS DISTINCT FROM (OLD.type, OLD.inventory_account_id, OLD.book_id)
     AND EXISTS (SELECT 1 FROM stock_movements WHERE item_id = OLD.id) THEN
    RAISE EXCEPTION 'An item with stock movements keeps its type and inventory account'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER items_guard
  BEFORE UPDATE ON items
  FOR EACH ROW EXECUTE FUNCTION inventory_items_guard();
