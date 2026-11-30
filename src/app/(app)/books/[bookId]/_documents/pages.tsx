import { Pencil, Plus, Printer } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/app-shell";
import { Money } from "@/components/money";
import { ButtonLink } from "@/components/ui/button";
import type { AccountOptionGroup } from "@/lib/account-options";
import { formatDay } from "@/lib/dates";
import {
  DOC_LABELS,
  type DocKind,
  type DocStatus,
  STATUS_LABELS,
  documentNumber,
  formatQuantity,
  termsLabel,
} from "@/lib/documents";
import { formatEntryNumber } from "@/lib/ledger-math";
import { formatCents } from "@/lib/money";
import { listAccounts } from "@/server/accounts/service";
import { bankableAccounts } from "@/server/bank/accounts";
import type { BookWithRole } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import { type DocumentFilter, getDocument, listDocuments } from "@/server/documents/service";
import { itemChoices } from "@/server/inventory/service";
import { entryFormAccounts, lineClassSetup, serverToday } from "@/server/ledger/page-data";
import { contactChoices } from "@/server/payees/service";
import { reconciledStatements } from "@/server/reconcile/service";
import { saveDocumentAction } from "./actions";
import { DeleteDraftButton, PaymentForm, VoidForm, VoidPaymentButton } from "./doc-controls";
import { DocForm } from "./doc-form";

export const segmentFor = (kind: DocKind) => (kind === "invoice" ? "invoices" : "bills");

const FILTERS: { id: DocumentFilter; label: string }[] = [
  { id: "unpaid", label: "Unpaid" },
  { id: "overdue", label: "Overdue" },
  { id: "draft", label: "Drafts" },
  { id: "paid", label: "Paid" },
  { id: "void", label: "Void" },
  { id: "all", label: "All" },
];

export function StatusBadge({ status, overdue }: { status: string; overdue?: boolean }) {
  const tone =
    status === "paid"
      ? "bg-signal-soft text-ink"
      : status === "void" || status === "draft"
        ? "bg-sunken text-ink-muted"
        : overdue
          ? "bg-negative-soft text-negative"
          : "bg-sunken text-ink";
  return (
    <span className={`inline-block whitespace-nowrap rounded px-1.5 text-xs font-medium ${tone}`}>
      {overdue && (status === "open" || status === "partial")
        ? "Overdue"
        : STATUS_LABELS[status as DocStatus]}
    </span>
  );
}

/** The list: status filter, totals of what is open, and every document's balance. */
export async function DocListPage({
  book,
  kind,
  sp,
}: {
  book: BookWithRole;
  kind: DocKind;
  sp: Record<string, string | string[] | undefined>;
}) {
  const labels = DOC_LABELS[kind];
  const filterParam = typeof sp.status === "string" ? sp.status : "unpaid";
  const filter = (FILTERS.find((f) => f.id === filterParam)?.id ?? "unpaid") as DocumentFilter;
  const payeeId = typeof sp.payee === "string" ? sp.payee : undefined;
  const today = serverToday();
  const [items, unpaid] = await Promise.all([
    listDocuments(getDb(), book.id, kind, { filter, payeeId, today }),
    listDocuments(getDb(), book.id, kind, { filter: "unpaid", today }),
  ]);
  const openCents = unpaid.reduce((n, d) => n + d.balanceCents, 0);
  const overdueCents = unpaid
    .filter((d) => d.dueDate < today)
    .reduce((n, d) => n + d.balanceCents, 0);
  const base = `/books/${book.id}/${segmentFor(kind)}`;
  const canEdit = book.role !== "viewer";
  const shownTotal = items.reduce((n, d) => n + (d.status === "void" ? 0 : d.totalCents), 0);
  const shownBalance = items.reduce((n, d) => n + d.balanceCents, 0);
  return (
    <>
      <PageHeader
        title={labels.many}
        maxWidthClass="max-w-[64rem]"
        description={
          kind === "invoice"
            ? "What you've billed customers, and what they still owe."
            : "What vendors have billed you, and what you still owe them."
        }
        actions={
          canEdit ? (
            <ButtonLink href={`${base}/new`} variant="primary">
              <Plus size={16} aria-hidden />
              New {labels.one.toLowerCase()}
            </ButtonLink>
          ) : null
        }
      />
      <div className="box-content flex max-w-[64rem] flex-col gap-5 px-5 pb-16 pt-6 lg:px-10">
        <dl className="grid max-w-xl grid-cols-2 gap-4">
          <div className="rounded-xl border border-rule px-4 py-3">
            <dt className="text-[0.8125rem] text-ink-muted">
              {kind === "invoice" ? "Customers owe you" : "You owe vendors"}
            </dt>
            <dd className="text-xl font-semibold">
              <Money cents={openCents} />
            </dd>
          </div>
          <div className="rounded-xl border border-rule px-4 py-3">
            <dt className="text-[0.8125rem] text-ink-muted">Overdue</dt>
            <dd className="text-xl font-semibold">
              <Money cents={overdueCents} />
            </dd>
          </div>
        </dl>
        <nav aria-label="Status" className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <Link
              key={f.id}
              href={`${base}?status=${f.id}`}
              aria-current={f.id === filter ? "page" : undefined}
              className={`rounded-full px-3 py-1 text-sm transition-colors duration-150 ${
                f.id === filter
                  ? "bg-signal text-on-signal"
                  : "text-ink-muted hover:bg-sunken hover:text-ink"
              }`}
            >
              {f.label}
            </Link>
          ))}
        </nav>
        {items.length === 0 ? (
          <p className="max-w-prose py-6 text-ink-muted">
            {filter === "unpaid"
              ? `Nothing unpaid. ${canEdit ? `New ${labels.many.toLowerCase()} you ${kind === "invoice" ? "issue" : "enter"} show here until they're paid.` : ""}`
              : `No ${labels.many.toLowerCase()} here.`}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[40rem] text-sm">
              <thead>
                <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Number
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    {labels.party}
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Date
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Due
                  </th>
                  <th scope="col" className="py-2 pr-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">
                    Total
                  </th>
                  <th scope="col" className="py-2 text-right font-medium">
                    Balance
                  </th>
                </tr>
              </thead>
              <tbody>
                {items.map((d) => (
                  <tr key={d.id} className="border-b border-rule hover:bg-sunken/70">
                    <td className="py-2.5 pr-3">
                      <Link href={`${base}/${d.id}`} className="font-medium hover:underline">
                        {d.number}
                      </Link>
                    </td>
                    <td className="py-2.5 pr-3">{d.payeeName}</td>
                    <td className="tabular whitespace-nowrap py-2.5 pr-3 text-ink-muted">
                      {formatDay(d.issueDate)}
                    </td>
                    <td className="tabular whitespace-nowrap py-2.5 pr-3 text-ink-muted">
                      {formatDay(d.dueDate)}
                    </td>
                    <td className="py-2.5 pr-3">
                      <StatusBadge status={d.status} overdue={d.dueDate < today} />
                    </td>
                    <td className="py-2.5 pr-3 text-right">
                      <Money cents={d.status === "void" ? 0 : d.totalCents} />
                    </td>
                    <td className="py-2.5 text-right">
                      <Money cents={d.balanceCents} blankZero />
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="font-semibold">
                  <td className="py-2.5 pr-3" colSpan={5}>
                    Total
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <Money cents={shownTotal} />
                  </td>
                  <td className="py-2.5 text-right">
                    <Money cents={shownBalance} />
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        <p className="text-[0.8125rem] text-ink-muted">
          See also{" "}
          <Link
            href={`/books/${book.id}/reports/${kind === "invoice" ? "receivables" : "payables"}`}
            className="underline"
          >
            {kind === "invoice" ? "A/R aging" : "A/P aging"}
          </Link>{" "}
          and{" "}
          <Link
            href={`/books/${book.id}/${kind === "invoice" ? "customers" : "vendors"}`}
            className="underline"
          >
            {kind === "invoice" ? "Customers" : "Vendors"}
          </Link>
          .
        </p>
      </div>
    </>
  );
}

async function formAccounts(bookId: string, kind: DocKind, keepIds: string[] = []) {
  const [groups, rows] = await Promise.all([
    entryFormAccounts(bookId, keepIds),
    listAccounts(getDb(), bookId),
  ]);
  const control = new Set(
    rows
      .filter((r) => r.systemRole === "accounts_receivable" || r.systemRole === "accounts_payable")
      .map((r) => r.id),
  );
  const cleaned: AccountOptionGroup[] = groups
    .map((g) => ({ ...g, options: g.options.filter((o) => !control.has(o.id)) }))
    .filter((g) => g.options.length > 0);
  const want = kind === "invoice" ? "income" : "expense";
  const defaults = rows.filter((r) => r.type === want).map((r) => r.id);
  return { groups: cleaned, defaults };
}

/** New or edit. */
export async function DocFormPage({
  book,
  kind,
  documentId,
}: {
  book: BookWithRole;
  kind: DocKind;
  documentId?: string;
}) {
  const labels = DOC_LABELS[kind];
  const base = `/books/${book.id}/${segmentFor(kind)}`;
  const detail = documentId ? await getDocument(getDb(), book.id, documentId) : null;
  if (documentId && (!detail || detail.doc.kind !== kind)) notFound();
  if (detail?.doc.status === "void") notFound();
  const [parties, { groups, defaults }, statements, classes, items] = await Promise.all([
    contactChoices(getDb(), book.id, kind === "invoice" ? "customer" : "vendor"),
    formAccounts(
      book.id,
      kind,
      detail?.lines.map((l) => l.accountId),
    ),
    detail?.doc.entryId ? reconciledStatements(getDb(), detail.doc.entryId) : [],
    lineClassSetup(
      book,
      detail?.lines.map((l) => l.classId),
    ),
    itemChoices(getDb(), book.id),
  ]);
  const posted = Boolean(detail && detail.doc.status !== "draft");
  const nextNumber =
    kind === "invoice"
      ? documentNumber(book.invoicePrefix, book.invoiceNextNumber)
      : documentNumber("BILL-", book.billNextNumber);
  return (
    <>
      <PageHeader
        title={
          detail
            ? `Edit ${labels.one.toLowerCase()} ${detail.doc.number}`
            : `New ${labels.one.toLowerCase()}`
        }
        maxWidthClass="max-w-[64rem]"
      />
      <div className="box-content max-w-[64rem] px-5 pb-16 pt-6 lg:px-10">
        <DocForm
          kind={kind}
          action={saveDocumentAction.bind(null, book.id, kind, documentId ?? null)}
          parties={parties}
          groups={groups}
          accountIds={defaults}
          defaultTermsDays={book.defaultTermsDays}
          nextNumber={nextNumber}
          posted={posted}
          reconciledNote={
            statements[0]
              ? `This ${labels.one.toLowerCase()}'s entry was reconciled on the ${statements[0].accountName} statement ending ${formatDay(statements[0].statementDate)}.`
              : undefined
          }
          cancelHref={detail ? `${base}/${detail.doc.id}` : base}
          partiesHref={`/books/${book.id}/${kind === "invoice" ? "customers" : "vendors"}`}
          classes={classes}
          items={items}
          initial={
            detail
              ? {
                  payeeId: detail.doc.payeeId,
                  number: detail.doc.number,
                  issueDate: detail.doc.issueDate,
                  termsDays: detail.doc.termsDays,
                  dueDate: detail.doc.dueDate,
                  memo: detail.doc.memo ?? "",
                  lines: detail.lines.map((l) => ({
                    description: l.description ?? "",
                    quantity: formatQuantity(l.quantityMilli),
                    unitPrice: formatCents(l.unitPriceCents, { showSymbol: false }).replace(
                      /,/g,
                      "",
                    ),
                    accountId: l.accountId,
                    classId: l.classId ?? "",
                    itemId: l.itemId ?? "",
                  })),
                }
              : undefined
          }
        />
      </div>
    </>
  );
}

/** One document: lines, payments, its journal entry, and what you can do with it. */
export async function DocDetailPage({
  book,
  kind,
  documentId,
  sp,
}: {
  book: BookWithRole;
  kind: DocKind;
  documentId: string;
  sp: Record<string, string | string[] | undefined>;
}) {
  const detail = await getDocument(getDb(), book.id, documentId);
  if (!detail || detail.doc.kind !== kind) notFound();
  const { doc, payee, lines, payments } = detail;
  const labels = DOC_LABELS[kind];
  const label = labels.one.toLowerCase();
  const base = `/books/${book.id}`;
  const canEdit = book.role !== "viewer";
  const today = serverToday();
  const balance =
    doc.status === "draft" || doc.status === "void" ? 0 : doc.totalCents - doc.paidCents;
  const overdue = balance > 0 && doc.dueDate < today;
  const [moneyAccounts, statements] = await Promise.all([
    balance > 0 && canEdit ? bankableAccounts(getDb(), book.id) : [],
    doc.entryId ? reconciledStatements(getDb(), doc.entryId) : [],
  ]);
  const reconciledNote = statements[0]
    ? `Its entry was reconciled on the ${statements[0].accountName} statement ending ${formatDay(statements[0].statementDate)}.`
    : undefined;
  return (
    <>
      <PageHeader
        title={`${labels.one} ${doc.number}`}
        maxWidthClass="max-w-[64rem]"
        description={
          <>
            <Link
              href={`${base}/${kind === "invoice" ? "invoices" : "bills"}?payee=${payee.id}&status=all`}
              className="hover:underline"
            >
              {payee.name}
            </Link>{" "}
            <StatusBadge status={doc.status} overdue={overdue} />
          </>
        }
        actions={
          <>
            {kind === "invoice" && doc.status !== "draft" ? (
              <ButtonLink
                href={`/print/books/${book.id}/invoices/${doc.id}`}
                variant="secondary"
                target="_blank"
                prefetch={false}
              >
                <Printer size={15} aria-hidden />
                Print
              </ButtonLink>
            ) : null}
            {canEdit && doc.status !== "void" ? (
              <ButtonLink
                href={`${base}/${kind === "invoice" ? "invoices" : "bills"}/${doc.id}/edit`}
                variant="secondary"
              >
                <Pencil size={15} aria-hidden />
                Edit
              </ButtonLink>
            ) : null}
          </>
        }
      />
      <div className="box-content flex max-w-[64rem] flex-col gap-8 px-5 pb-16 pt-6 lg:px-10">
        {sp.saved === "1" ? (
          <p role="status" className="rounded-xl bg-signal-soft px-4 py-3 text-sm">
            {doc.status === "draft"
              ? "Saved as a draft. Nothing is posted until you issue it."
              : `Saved. This ${label} is in the ledger.`}
          </p>
        ) : null}
        {doc.status === "void" ? (
          <p className="rounded-xl border border-rule bg-sunken px-4 py-3 text-sm">
            This {label} is void.
            {detail.voidEntry ? (
              <>
                {" "}
                It was reversed on {formatDay(detail.voidEntry.entryDate)} by{" "}
                <Link
                  href={`${base}/journal/${detail.voidEntry.id}`}
                  className="font-medium text-signal-ink underline"
                >
                  {formatEntryNumber(detail.voidEntry.entryNumber)}
                </Link>
                .
              </>
            ) : null}
          </p>
        ) : null}

        <dl className="grid grid-cols-2 gap-x-8 gap-y-3 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-ink-muted">Date</dt>
            <dd className="tabular">{formatDay(doc.issueDate)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Due</dt>
            <dd className="tabular">
              {formatDay(doc.dueDate)}
              <span className="text-ink-muted"> · {termsLabel(doc.termsDays)}</span>
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">Total</dt>
            <dd className="text-base font-semibold">
              <Money cents={doc.totalCents} />
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">Balance due</dt>
            <dd className="text-base font-semibold">
              <Money cents={balance} />
            </dd>
          </div>
        </dl>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="border-b border-rule-strong text-left text-xs text-ink-muted">
                <th scope="col" className="py-2 pr-3 font-medium">
                  Description
                </th>
                <th scope="col" className="py-2 pr-3 font-medium">
                  Account
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  Qty
                </th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">
                  Price
                </th>
                <th scope="col" className="py-2 text-right font-medium">
                  Amount
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.id} className="border-b border-rule">
                  <td className="py-2.5 pr-3">
                    {l.itemId && l.itemName ? (
                      <Link
                        href={`${base}/items/${l.itemId}`}
                        className="block text-[0.8125rem] font-medium text-signal-ink hover:underline"
                      >
                        {l.itemName}
                      </Link>
                    ) : null}
                    {l.description}
                    {kind === "invoice" && l.stockCostCents !== null ? (
                      <span className="block text-[0.8125rem] text-ink-muted">
                        Cost {formatCents(-l.stockCostCents)}
                      </span>
                    ) : null}
                  </td>
                  <td className="py-2.5 pr-3">
                    <Link href={`${base}/accounts/${l.accountId}`} className="hover:underline">
                      {l.accountName}
                    </Link>
                  </td>
                  <td className="tabular py-2.5 pr-3 text-right">
                    {formatQuantity(l.quantityMilli)}
                  </td>
                  <td className="py-2.5 pr-3 text-right">
                    <Money cents={l.unitPriceCents} />
                  </td>
                  <td className="py-2.5 text-right">
                    <Money cents={l.amountCents} />
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-semibold">
                <td className="py-2.5 pr-3" colSpan={4}>
                  Total
                </td>
                <td className="py-2.5 text-right">
                  <Money cents={doc.totalCents} />
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
        {doc.memo ? <p className="max-w-prose whitespace-pre-line text-sm">{doc.memo}</p> : null}

        {doc.entryId ? (
          <p className="text-sm text-ink-muted">
            Posted as{" "}
            <Link
              href={`${base}/journal/${doc.entryId}`}
              className="font-medium text-signal-ink underline"
            >
              {formatEntryNumber(detail.entryNumber!)}
            </Link>
            , dated {formatDay(doc.issueDate)}.
            {detail.inventoryEntry && !detail.inventoryEntry.reversed ? (
              <>
                {" "}
                Its cost of goods sold is{" "}
                <Link
                  href={`${base}/journal/${detail.inventoryEntry.id}`}
                  className="font-medium text-signal-ink underline"
                >
                  {formatEntryNumber(detail.inventoryEntry.entryNumber)}
                </Link>
                , kept in step with the stock ledger.
              </>
            ) : null}
          </p>
        ) : (
          <p className="text-sm text-ink-muted">
            A draft. Nothing is posted until you {kind === "invoice" ? "issue" : "enter"} it.
          </p>
        )}

        <section aria-labelledby="payments-heading" className="border-t border-rule pt-6">
          <h2 id="payments-heading" className="mb-3 text-base font-semibold">
            Payments
          </h2>
          {payments.length === 0 ? (
            <p className="text-sm text-ink-muted">No payments yet.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-rule text-sm">
              {payments.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
                  <span className="tabular text-ink-muted">{formatDay(p.paymentDate)}</span>
                  <span className={p.voided ? "text-ink-muted line-through" : ""}>
                    <Money cents={p.appliedCents} />
                  </span>
                  <span className="text-ink-muted">
                    {kind === "invoice" ? "into" : "from"} {p.accountName}
                    {p.reference ? `, ${p.reference}` : ""}
                    {p.otherDocuments.length
                      ? ` (with ${p.otherDocuments.join(", ")}, ${formatCents(p.amountCents)} in all)`
                      : ""}
                  </span>
                  {p.fromBank ? (
                    <span className="rounded bg-sunken px-1.5 text-xs text-ink-muted">
                      From the bank
                    </span>
                  ) : null}
                  {p.voided ? (
                    <span className="rounded bg-sunken px-1.5 text-xs text-ink-muted">Void</span>
                  ) : null}
                  <Link
                    href={`${base}/journal/${p.entryId}`}
                    className="text-signal-ink underline underline-offset-2"
                  >
                    {formatEntryNumber(p.entryNumber)}
                  </Link>
                  {canEdit && !p.voided ? (
                    <span className="ml-auto">
                      <VoidPaymentButton bookId={book.id} paymentId={p.id} />
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          {balance > 0 && canEdit ? (
            <div className="mt-5">
              <h3 className="mb-3 text-sm font-semibold">Record a payment</h3>
              {moneyAccounts.length ? (
                <PaymentForm
                  bookId={book.id}
                  kind={kind}
                  documentId={doc.id}
                  payeeId={doc.payeeId}
                  balanceCents={balance}
                  minDate={doc.issueDate}
                  accounts={moneyAccounts.map((a) => ({ id: a.id, name: a.name }))}
                />
              ) : (
                <p className="text-sm text-ink-muted">
                  Add a bank or cash account to the chart of accounts first.
                </p>
              )}
            </div>
          ) : null}
        </section>

        {canEdit && doc.status !== "void" ? (
          <section className="flex flex-wrap gap-2 border-t border-rule pt-6">
            {doc.status === "draft" ? (
              <DeleteDraftButton bookId={book.id} kind={kind} documentId={doc.id} />
            ) : doc.paidCents > 0 ? (
              <p className="max-w-prose text-[0.8125rem] text-ink-muted">
                To void this {label}, void its payments first.
              </p>
            ) : (
              <VoidForm
                bookId={book.id}
                documentId={doc.id}
                label={label}
                minDate={doc.issueDate}
                reconciledNote={reconciledNote}
                movesStock={lines.some((l) => l.stockCostCents !== null)}
              />
            )}
          </section>
        ) : null}
      </div>
    </>
  );
}
