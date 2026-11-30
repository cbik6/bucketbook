CREATE TABLE "document_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"line_number" integer NOT NULL,
	"description" text,
	"quantity_milli" bigint DEFAULT 1000 NOT NULL,
	"unit_price_cents" bigint NOT NULL,
	"amount_cents" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"class_id" uuid,
	CONSTRAINT "document_lines_document_line_key" UNIQUE("document_id","line_number"),
	CONSTRAINT "document_lines_quantity_nonzero" CHECK ("document_lines"."quantity_milli" <> 0),
	CONSTRAINT "document_lines_amount_check" CHECK ("document_lines"."amount_cents" = round("document_lines"."quantity_milli"::numeric * "document_lines"."unit_price_cents" / 1000))
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"number" text NOT NULL,
	"payee_id" uuid NOT NULL,
	"issue_date" date NOT NULL,
	"due_date" date NOT NULL,
	"terms_days" integer,
	"status" text DEFAULT 'draft' NOT NULL,
	"memo" text,
	"total_cents" bigint DEFAULT 0 NOT NULL,
	"paid_cents" bigint DEFAULT 0 NOT NULL,
	"entry_id" uuid,
	"voided_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "documents_book_id_id_key" UNIQUE("book_id","id"),
	CONSTRAINT "documents_kind_check" CHECK ("documents"."kind" in ('invoice', 'bill')),
	CONSTRAINT "documents_status_check" CHECK ("documents"."status" in ('draft', 'open', 'partial', 'paid', 'void')),
	CONSTRAINT "documents_number_not_blank" CHECK (length(trim("documents"."number")) > 0),
	CONSTRAINT "documents_due_after_issue" CHECK ("documents"."due_date" >= "documents"."issue_date"),
	CONSTRAINT "documents_terms_days_check" CHECK ("documents"."terms_days" is null or "documents"."terms_days" between 0 and 365),
	CONSTRAINT "documents_total_check" CHECK ("documents"."total_cents" > 0 or "documents"."status" = 'draft'),
	CONSTRAINT "documents_posted_has_entry" CHECK (("documents"."status" = 'draft') = ("documents"."entry_id" is null)),
	CONSTRAINT "documents_void_marked" CHECK (("documents"."status" = 'void') = ("documents"."voided_at" is not null)),
	CONSTRAINT "documents_paid_matches_status" CHECK ("documents"."paid_cents" >= 0 and "documents"."paid_cents" <= "documents"."total_cents" and case "documents"."status"
        when 'paid' then "documents"."paid_cents" = "documents"."total_cents"
        when 'partial' then "documents"."paid_cents" > 0 and "documents"."paid_cents" < "documents"."total_cents"
        else "documents"."paid_cents" = 0 end)
);
--> statement-breakpoint
CREATE TABLE "payment_applications" (
	"book_id" uuid NOT NULL,
	"payment_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	CONSTRAINT "payment_applications_payment_id_document_id_pk" PRIMARY KEY("payment_id","document_id"),
	CONSTRAINT "payment_applications_amount_positive" CHECK ("payment_applications"."amount_cents" > 0)
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"book_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"payee_id" uuid NOT NULL,
	"payment_date" date NOT NULL,
	"account_id" uuid NOT NULL,
	"amount_cents" bigint NOT NULL,
	"reference" text,
	"memo" text,
	"entry_id" uuid NOT NULL,
	"voided_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_book_id_id_key" UNIQUE("book_id","id"),
	CONSTRAINT "payments_entry_key" UNIQUE("entry_id"),
	CONSTRAINT "payments_kind_check" CHECK ("payments"."kind" in ('received', 'made')),
	CONSTRAINT "payments_amount_positive" CHECK ("payments"."amount_cents" > 0)
);
--> statement-breakpoint
ALTER TABLE "accounts" DROP CONSTRAINT "accounts_system_role_check";--> statement-breakpoint
ALTER TABLE "journal_entries" DROP CONSTRAINT "journal_entries_kind_check";--> statement-breakpoint
ALTER TABLE "bank_transactions" DROP CONSTRAINT "bank_transactions_post_method_check";--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "invoices_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "report_basis" text DEFAULT 'accrual' NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "invoice_prefix" text DEFAULT 'INV-' NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "invoice_next_number" integer DEFAULT 1001 NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "bill_next_number" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "default_terms_days" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "books" ADD COLUMN "sender_details" text;--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "is_customer" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "is_vendor" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "address" text;--> statement-breakpoint
ALTER TABLE "payees" ADD COLUMN "terms_days" integer;--> statement-breakpoint
ALTER TABLE "document_lines" ADD CONSTRAINT "document_lines_class_fk" FOREIGN KEY ("book_id","class_id") REFERENCES "public"."classes"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_lines" ADD CONSTRAINT "document_lines_document_fk" FOREIGN KEY ("book_id","document_id") REFERENCES "public"."documents"("book_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_lines" ADD CONSTRAINT "document_lines_account_fk" FOREIGN KEY ("book_id","account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_payee_fk" FOREIGN KEY ("payee_id") REFERENCES "public"."payees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_entry_fk" FOREIGN KEY ("book_id","entry_id") REFERENCES "public"."journal_entries"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_applications" ADD CONSTRAINT "payment_applications_payment_fk" FOREIGN KEY ("book_id","payment_id") REFERENCES "public"."payments"("book_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_applications" ADD CONSTRAINT "payment_applications_document_fk" FOREIGN KEY ("book_id","document_id") REFERENCES "public"."documents"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_book_id_books_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."books"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_payee_id_payees_id_fk" FOREIGN KEY ("payee_id") REFERENCES "public"."payees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_account_fk" FOREIGN KEY ("book_id","account_id") REFERENCES "public"."accounts"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_entry_fk" FOREIGN KEY ("book_id","entry_id") REFERENCES "public"."journal_entries"("book_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_entry_key" ON "documents" USING btree ("entry_id") WHERE "documents"."entry_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_invoice_number_key" ON "documents" USING btree ("book_id",lower("number")) WHERE "documents"."kind" = 'invoice';--> statement-breakpoint
CREATE UNIQUE INDEX "documents_bill_number_key" ON "documents" USING btree ("book_id","payee_id",lower("number")) WHERE "documents"."kind" = 'bill';--> statement-breakpoint
CREATE INDEX "documents_book_kind_status_idx" ON "documents" USING btree ("book_id","kind","status");--> statement-breakpoint
CREATE INDEX "documents_payee_idx" ON "documents" USING btree ("payee_id");--> statement-breakpoint
CREATE INDEX "payment_applications_document_idx" ON "payment_applications" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "payments_payee_idx" ON "payments" USING btree ("payee_id");--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_report_basis_check" CHECK ("books"."report_basis" in ('accrual', 'cash'));--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_invoice_next_number_positive" CHECK ("books"."invoice_next_number" >= 1);--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_bill_next_number_positive" CHECK ("books"."bill_next_number" >= 1);--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_default_terms_days_check" CHECK ("books"."default_terms_days" between 0 and 365);--> statement-breakpoint
ALTER TABLE "books" ADD CONSTRAINT "books_invoice_prefix_length" CHECK (length("books"."invoice_prefix") <= 20);--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_system_role_check" CHECK ("accounts"."system_role" is null or "accounts"."system_role" in ('opening_balance_equity', 'retained_earnings', 'unrealized_gains', 'accounts_receivable', 'accounts_payable'));--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_kind_check" CHECK ("journal_entries"."kind" in ('manual', 'opening_balance', 'reversal', 'bank', 'transfer', 'bucket', 'valuation', 'invoice', 'bill', 'payment'));--> statement-breakpoint
ALTER TABLE "payees" ADD CONSTRAINT "payees_terms_days_check" CHECK ("payees"."terms_days" is null or "payees"."terms_days" between 0 and 365);--> statement-breakpoint
ALTER TABLE "bank_transactions" ADD CONSTRAINT "bank_transactions_post_method_check" CHECK ("bank_transactions"."post_method" is null or "bank_transactions"."post_method" in ('approved', 'transfer', 'linked', 'payment'));--> statement-breakpoint
-- Business books show invoices and bills from the start.
UPDATE "books" SET "invoices_enabled" = true WHERE "template" = 'small_business';
--> statement-breakpoint

-- Guards for invoices, bills and payments, in the style of 0002_ledger_guards: the
-- database refuses money that doesn't add up even if application code has a bug.

-- 1. A payment is applied in full, only to documents of the same payee and the
--    matching kind (received pays invoices, made pays bills), none of them drafts.
--    Checked at COMMIT, so a payment and its applications are written together.
CREATE FUNCTION documents_assert_payment(p_payment_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_amount bigint;
  v_applied bigint;
  v_kind text;
  v_payee uuid;
  v_bad integer;
BEGIN
  SELECT amount_cents, kind, payee_id INTO v_amount, v_kind, v_payee
    FROM payments WHERE id = p_payment_id;
  IF NOT FOUND THEN
    RETURN; -- removed with its book
  END IF;
  SELECT coalesce(sum(amount_cents), 0) INTO v_applied
    FROM payment_applications WHERE payment_id = p_payment_id;
  IF v_applied <> v_amount THEN
    RAISE EXCEPTION 'Payment % is % cents but % cents is applied', p_payment_id, v_amount, v_applied
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_bad
    FROM payment_applications a JOIN documents d ON d.id = a.document_id
   WHERE a.payment_id = p_payment_id
     AND (d.payee_id <> v_payee
          OR d.status = 'draft'
          OR d.kind <> CASE v_kind WHEN 'received' THEN 'invoice' ELSE 'bill' END);
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'Payment % is applied to a document of another payee or kind, or to a draft', p_payment_id
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
--> statement-breakpoint
-- 2. A document's paid amount is exactly what its payments that aren't voided apply.
CREATE FUNCTION documents_assert_paid(p_document_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_paid bigint;
  v_applied bigint;
  v_number text;
BEGIN
  SELECT paid_cents, number INTO v_paid, v_number FROM documents WHERE id = p_document_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT coalesce(sum(a.amount_cents), 0) INTO v_applied
    FROM payment_applications a JOIN payments p ON p.id = a.payment_id
   WHERE a.document_id = p_document_id AND p.voided_at IS NULL;
  IF v_applied <> v_paid THEN
    RAISE EXCEPTION 'Document % shows % cents paid but its payments apply % cents', v_number, v_paid, v_applied
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION documents_check_application_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM documents_assert_payment(NEW.payment_id);
  PERFORM documents_assert_paid(NEW.document_id);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER payment_applications_add_up
  AFTER INSERT ON payment_applications
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION documents_check_application_trigger();
--> statement-breakpoint
CREATE FUNCTION documents_check_payment_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_doc uuid;
BEGIN
  PERFORM documents_assert_payment(NEW.id);
  FOR v_doc IN SELECT document_id FROM payment_applications WHERE payment_id = NEW.id LOOP
    PERFORM documents_assert_paid(v_doc);
  END LOOP;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER payments_add_up
  AFTER INSERT OR UPDATE ON payments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION documents_check_payment_trigger();
--> statement-breakpoint
CREATE FUNCTION documents_check_document_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM documents_assert_paid(NEW.id);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER documents_paid_adds_up
  AFTER INSERT OR UPDATE OF paid_cents, status ON documents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION documents_check_document_trigger();
--> statement-breakpoint

-- 3. History stays. Payments and their applications are never deleted or changed,
--    except a payment being voided once. A document keeps the entry it posted, a void
--    document stays void, and only drafts can be deleted. Deleting a whole book (see
--    0011_delete_book_guards) is the one exception.
CREATE FUNCTION documents_payments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 OR ledger_deleting_book(OLD.book_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Payments cannot be deleted; void them instead'
      USING ERRCODE = 'restrict_violation';
  END IF;
  -- Voiding once, a new payee (merging payees) and the reference or memo may change.
  IF (NEW.id, NEW.book_id, NEW.kind, NEW.payment_date, NEW.account_id, NEW.amount_cents,
      NEW.entry_id, NEW.created_at)
     IS NOT DISTINCT FROM
     (OLD.id, OLD.book_id, OLD.kind, OLD.payment_date, OLD.account_id, OLD.amount_cents,
      OLD.entry_id, OLD.created_at)
     AND (OLD.voided_at IS NULL OR NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Payments cannot be edited; void the payment and record it again'
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payments_guard
  BEFORE UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION documents_payments_guard();
--> statement-breakpoint
CREATE FUNCTION documents_applications_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND (pg_trigger_depth() > 1 OR ledger_deleting_book(OLD.book_id)) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Payment applications are history and cannot be changed'
    USING ERRCODE = 'restrict_violation';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER payment_applications_guard
  BEFORE UPDATE OR DELETE ON payment_applications
  FOR EACH ROW EXECUTE FUNCTION documents_applications_guard();
--> statement-breakpoint
CREATE FUNCTION documents_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'draft' OR pg_trigger_depth() > 1 OR ledger_deleting_book(OLD.book_id) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Posted invoices and bills cannot be deleted; void them instead'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.entry_id IS NOT NULL AND NEW.entry_id IS DISTINCT FROM OLD.entry_id THEN
    RAISE EXCEPTION 'A posted document keeps the entry it posted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status = 'void' AND (NEW.status, NEW.total_cents, NEW.paid_cents)
     IS DISTINCT FROM (OLD.status, OLD.total_cents, OLD.paid_cents) THEN
    RAISE EXCEPTION 'A void document cannot change'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.status <> 'draft' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION 'A posted document cannot go back to draft'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.kind <> NEW.kind THEN
    RAISE EXCEPTION 'A document cannot change between invoice and bill'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER documents_guard
  BEFORE UPDATE OR DELETE ON documents
  FOR EACH ROW EXECUTE FUNCTION documents_guard();
