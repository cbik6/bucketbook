import {
  BarChart3,
  Columns3,
  FileText,
  Gauge,
  Landmark,
  LineChart,
  Package,
  PiggyBank,
  Receipt,
  Scale,
  Store,
  Tag,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { getDb } from "@/server/db/client";
import { bookUsesDocuments } from "@/server/documents/service";
import { loadBookForPage } from "@/server/guards";

export const metadata: Metadata = { title: "Reports" };

type Report = {
  slug: string;
  title: string;
  text: string;
  Icon: typeof BarChart3;
  /** Extra address parameters, for a view of another report. */
  query?: string;
  /** Only shown when the book tracks classes. */
  classes?: boolean;
};

const REPORTS: Report[] = [
  {
    slug: "profit-loss",
    title: "Profit and Loss",
    text: "Income and expenses for a period, with monthly columns if you like.",
    Icon: BarChart3,
  },
  {
    slug: "profit-loss",
    title: "Profit and Loss by class",
    text: "Income and expenses with a column for each class, and what has no class.",
    Icon: Columns3,
    query: "byclass=1",
    classes: true,
  },
  {
    slug: "balance-sheet",
    title: "Balance Sheet",
    text: "What you own, what you owe, and equity on a date.",
    Icon: Scale,
  },
  {
    slug: "budget-vs-actuals",
    title: "Budget vs. Actuals",
    text: "How each category is doing against its budget.",
    Icon: Gauge,
  },
  {
    slug: "buckets",
    title: "Bucket summary",
    text: "Each bucket's balance, money in and out, and goal progress.",
    Icon: PiggyBank,
  },
  {
    slug: "spending",
    title: "Spending trends",
    text: "Expenses by category, month by month.",
    Icon: LineChart,
  },
  {
    slug: "payees",
    title: "Spending by payee",
    text: "Who your money went to, and came from, over a period.",
    Icon: Store,
  },
  {
    slug: "net-worth",
    title: "Net worth",
    text: "Assets minus liabilities at each month's end.",
    Icon: Landmark,
  },
];

/** Shown for books that use invoices and bills. */
const DOCUMENT_REPORTS: Report[] = [
  {
    slug: "receivables",
    title: "A/R aging and open invoices",
    text: "What each customer owes, by how late it is.",
    Icon: FileText,
  },
  {
    slug: "payables",
    title: "A/P aging and unpaid bills",
    text: "What you owe each vendor, by how late it is.",
    Icon: Receipt,
  },
  {
    slug: "inventory-valuation",
    title: "Inventory valuation",
    text: "What's on hand on a date, and what it cost.",
    Icon: Package,
  },
  {
    slug: "sales-by-item",
    title: "Sales by item",
    text: "Quantity, revenue, cost of goods sold and margin for each item.",
    Icon: Tag,
  },
];

async function ReportsContent({ params }: PageProps<"/books/[bookId]/reports">) {
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId);
  const reports = (await bookUsesDocuments(getDb(), book))
    ? [...REPORTS.slice(0, 3), ...DOCUMENT_REPORTS, ...REPORTS.slice(3)]
    : REPORTS;
  return (
    <>
      <PageHeader
        title="Reports"
        maxWidthClass="max-w-[60rem]"
        description="Every number links to the transactions behind it, and every report exports to CSV."
      />
      <div className="box-content max-w-[60rem] px-5 pb-16 pt-6 lg:px-10">
        <ul className="grid gap-3 sm:grid-cols-2">
          {reports
            .filter((r) => !r.classes || book.classTracking)
            .map(({ slug, title, text, Icon, query }) => (
              <li key={title}>
                <Link
                  href={`/books/${book.id}/reports/${slug}${query ? `?${query}` : ""}`}
                  className="flex h-full gap-3 rounded-xl border border-rule p-4 transition-colors duration-150 hover:border-ink-muted hover:bg-sunken"
                >
                  <Icon size={18} aria-hidden className="mt-0.5 shrink-0 text-signal-ink" />
                  <span>
                    <span className="block font-semibold text-ink">{title}</span>
                    <span className="block text-sm text-ink-muted">{text}</span>
                  </span>
                </Link>
              </li>
            ))}
        </ul>
        <p className="mt-6 text-sm text-ink-muted">
          The{" "}
          <Link
            href={`/books/${book.id}/ledger`}
            className="text-signal-ink underline underline-offset-2"
          >
            general ledger
          </Link>{" "}
          and each account&apos;s register show every line behind these reports.
        </p>
      </div>
    </>
  );
}

export default function ReportsPage(props: PageProps<"/books/[bookId]/reports">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <ReportsContent {...props} />
    </Suspense>
  );
}
