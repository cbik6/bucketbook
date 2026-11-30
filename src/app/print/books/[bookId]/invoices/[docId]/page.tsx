import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { formatDay } from "@/lib/dates";
import { formatQuantity, termsLabel } from "@/lib/documents";
import { formatCents } from "@/lib/money";
import { getDb } from "@/server/db/client";
import { getDocument } from "@/server/documents/service";
import { loadBookForPage } from "@/server/guards";
import { PrintButton } from "./print-button";

export const metadata: Metadata = { title: "Invoice" };

/**
 * A printable invoice: plain black on white, the book as the sender. Use the
 * browser's Print (or Save as PDF). It sits outside the app frame so nothing
 * but the invoice prints.
 */
async function Content({ params }: PageProps<"/print/books/[bookId]/invoices/[docId]">) {
  await connection();
  const { bookId, docId } = await params;
  const { book } = await loadBookForPage(bookId);
  const detail = await getDocument(getDb(), book.id, docId);
  if (!detail || detail.doc.kind !== "invoice") notFound();
  const { doc, payee, lines, payments } = detail;
  const paid = payments.filter((p) => !p.voided).reduce((n, p) => n + p.appliedCents, 0);
  const balance = doc.status === "void" ? 0 : doc.totalCents - paid;
  const money = (c: number) => formatCents(c);
  return (
    <div className="min-h-dvh bg-neutral-100 py-8 text-neutral-900 print:bg-white print:py-0">
      <div className="print-hidden mx-auto mb-4 flex max-w-[52rem] items-center justify-between px-4 text-sm">
        <Link
          href={`/books/${book.id}/invoices/${doc.id}`}
          className="text-neutral-700 underline underline-offset-2"
        >
          Back to the invoice
        </Link>
        <PrintButton />
      </div>
      <article className="mx-auto max-w-[52rem] bg-white px-10 py-12 shadow-sm print:max-w-none print:px-0 print:py-0 print:shadow-none">
        <header className="flex flex-wrap items-start justify-between gap-8">
          <div>
            <p className="text-xl font-semibold">{book.name}</p>
            {book.senderDetails ? (
              <p className="mt-1 whitespace-pre-line text-sm text-neutral-700">
                {book.senderDetails}
              </p>
            ) : null}
          </div>
          <div className="text-right">
            <h1 className="text-3xl font-semibold tracking-tight">
              {doc.status === "void" ? "Void invoice" : "Invoice"}
            </h1>
            <p className="tabular mt-1 text-sm">{doc.number}</p>
          </div>
        </header>

        <section className="mt-10 grid grid-cols-2 gap-8 text-sm">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-neutral-500">Bill to</p>
            <p className="mt-1 font-medium">{payee.name}</p>
            {payee.address ? (
              <p className="whitespace-pre-line text-neutral-700">{payee.address}</p>
            ) : null}
            {payee.email ? <p className="text-neutral-700">{payee.email}</p> : null}
          </div>
          <dl className="grid grid-cols-[auto_auto] justify-end gap-x-6 gap-y-1 text-right">
            <dt className="text-neutral-500">Invoice date</dt>
            <dd className="tabular">{formatDay(doc.issueDate)}</dd>
            <dt className="text-neutral-500">Terms</dt>
            <dd>{termsLabel(doc.termsDays)}</dd>
            <dt className="text-neutral-500">Due date</dt>
            <dd className="tabular">{formatDay(doc.dueDate)}</dd>
          </dl>
        </section>

        <table className="mt-10 w-full text-sm">
          <thead>
            <tr className="border-b-2 border-neutral-800 text-left">
              <th scope="col" className="py-2 pr-3 font-semibold">
                Description
              </th>
              <th scope="col" className="w-20 py-2 pr-3 text-right font-semibold">
                Qty
              </th>
              <th scope="col" className="w-28 py-2 pr-3 text-right font-semibold">
                Price
              </th>
              <th scope="col" className="w-32 py-2 text-right font-semibold">
                Amount
              </th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.id} className="border-b border-neutral-200 align-top">
                <td className="py-2.5 pr-3">{l.description}</td>
                <td className="tabular py-2.5 pr-3 text-right">
                  {formatQuantity(l.quantityMilli)}
                </td>
                <td className="tabular py-2.5 pr-3 text-right">{money(l.unitPriceCents)}</td>
                <td className="tabular py-2.5 text-right">{money(l.amountCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <dl className="ml-auto mt-6 grid max-w-xs grid-cols-[1fr_auto] gap-x-6 gap-y-1.5 text-sm">
          <dt>Total</dt>
          <dd className="tabular text-right">{money(doc.totalCents)}</dd>
          {paid ? (
            <>
              <dt>Paid</dt>
              <dd className="tabular text-right">{money(-paid)}</dd>
            </>
          ) : null}
          <dt className="border-t-2 border-neutral-800 pt-1.5 font-semibold">Balance due</dt>
          <dd className="tabular border-t-2 border-neutral-800 pt-1.5 text-right font-semibold">
            {money(balance)}
          </dd>
        </dl>

        {doc.memo ? (
          <p className="mt-10 whitespace-pre-line text-sm text-neutral-700">{doc.memo}</p>
        ) : null}
      </article>
    </div>
  );
}

export default function PrintInvoicePage(
  props: PageProps<"/print/books/[bookId]/invoices/[docId]">,
) {
  return (
    <Suspense fallback={null}>
      <Content {...props} />
    </Suspense>
  );
}
