import { Download } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Money } from "@/components/money";
import { ButtonLink } from "@/components/ui/button";
import { type ReportBasis, isReportBasis } from "@/lib/account-types";
import { type DateRange, type RangePreset, resolveRange } from "@/lib/dates";
import type { ReportLine } from "@/server/reports/service";

export const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The report's dates: a preset or custom range, with "All dates" running from the book's first entry. */
export function reportRange(
  sp: Record<string, string | string[] | undefined>,
  firstDay: string,
  today: string,
  fallback: RangePreset,
): { range: DateRange; from: string; to: string } {
  const range = resolveRange(
    { range: one(sp.range), from: one(sp.from), to: one(sp.to) },
    today,
    fallback,
  );
  return { range, from: range.from ?? firstDay, to: range.to ?? today };
}

/** The basis asked for in the URL, or the book's default. */
export function reportBasis(
  sp: Record<string, string | string[] | undefined>,
  book: { reportBasis: string },
): ReportBasis {
  const asked = one(sp.basis);
  if (isReportBasis(asked)) return asked;
  return isReportBasis(book.reportBasis) ? book.reportBasis : "accrual";
}

/**
 * Cash or accrual, as two links that keep the rest of the report's settings.
 * Only shown for books that use invoices and bills (or have some): elsewhere
 * both bases show the same numbers.
 */
export function BasisSwitch({
  basePath,
  basis,
  keep,
  show,
}: {
  basePath: string;
  basis: ReportBasis;
  keep: Record<string, string | undefined>;
  show: boolean;
}) {
  if (!show) return null;
  const href = (b: ReportBasis) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries({ ...keep, basis: b })) if (v) q.set(k, v);
    return `${basePath}?${q}`;
  };
  return (
    <div className="flex flex-col gap-1.5">
      <nav aria-label="Basis" className="flex items-center gap-1.5">
        <span className="mr-1 text-[0.8125rem] text-ink-muted">Basis</span>
        {(["accrual", "cash"] as const).map((b) => (
          <Link
            key={b}
            href={href(b)}
            aria-current={basis === b ? "true" : undefined}
            className={`rounded-full px-3 py-1 text-[0.8125rem] font-medium transition-colors duration-150 ${
              basis === b
                ? "bg-signal text-on-signal"
                : "border border-rule-strong text-ink-muted hover:border-field-border hover:text-ink"
            }`}
          >
            {b === "cash" ? "Cash" : "Accrual"}
          </Link>
        ))}
      </nav>
      {basis === "cash" ? (
        <p className="max-w-prose text-[0.8125rem] text-ink-muted">
          Cash basis: invoices and bills count when they&apos;re paid, spread over their lines, and
          Receivable and Payable are left out. Account registers show the ledger as posted.
        </p>
      ) : null}
    </div>
  );
}

export function csvHref(
  bookId: string,
  report: string,
  params: Record<string, string | undefined>,
) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  return `/api/books/${bookId}/reports/${report}?${q}`;
}

export function CsvButton({ href, label = "Export CSV" }: { href: string; label?: string }) {
  return (
    <ButtonLink href={href} variant="secondary" prefetch={false}>
      <Download size={15} aria-hidden />
      {label}
    </ButtonLink>
  );
}

/** A section of account lines with indentation and drill-down links to registers. */
export function LineRows<L extends ReportLine>({
  lines,
  base,
  from,
  to,
  columns,
  query,
  extra,
}: {
  lines: L[];
  base: string;
  from?: string;
  to?: string;
  columns?: string[];
  /** More to carry into each register link, such as the class filter. */
  query?: Record<string, string>;
  extra?: (line: L) => ReactNode;
}) {
  const q = new URLSearchParams();
  if (from) q.set("from", from);
  if (to) q.set("to", to);
  for (const [k, v] of Object.entries(query ?? {})) q.set(k, v);
  return (
    <>
      {lines.map((l) => (
        <tr key={l.id} className="border-b border-rule hover:bg-sunken/70">
          <td className="py-2 pr-3" style={{ paddingLeft: `${l.depth * 1.25}rem` }}>
            <Link
              href={`${base}/accounts/${l.id}?${q}`}
              className={`hover:underline ${l.hasChildren ? "font-medium text-ink" : "text-ink"}`}
            >
              {l.name}
            </Link>
          </td>
          {columns?.map((m) => (
            <td key={m} className="whitespace-nowrap py-2 pr-3 text-right">
              <Money cents={l.columns?.[m] ?? 0} blankZero />
            </td>
          ))}
          <td
            className={`whitespace-nowrap py-2 pr-3 text-right ${l.hasChildren ? "font-medium" : ""}`}
          >
            <Money cents={l.totalCents} />
          </td>
          {extra?.(l)}
        </tr>
      ))}
    </>
  );
}

export function SectionHead({ label, span }: { label: string; span: number }) {
  return (
    <tr>
      <th
        colSpan={span}
        scope="colgroup"
        className="border-b border-rule-strong pb-1.5 pt-6 text-left text-[0.9375rem] font-semibold text-ink"
      >
        {label}
      </th>
    </tr>
  );
}

export function TotalRow({
  label,
  cents,
  columns,
  strong,
  extra,
}: {
  label: string;
  cents: number;
  columns?: { key: string; cents: number }[];
  strong?: boolean;
  extra?: ReactNode;
}) {
  return (
    <tr
      className={`border-b ${strong ? "border-rule-strong font-semibold" : "border-rule font-medium"}`}
    >
      <td className="py-2.5 pr-3">{label}</td>
      {columns?.map((c) => (
        <td key={c.key} className="whitespace-nowrap py-2.5 pr-3 text-right">
          <Money cents={c.cents} />
        </td>
      ))}
      <td className="whitespace-nowrap py-2.5 pr-3 text-right">
        <Money cents={cents} />
      </td>
      {extra}
    </tr>
  );
}

/** Accounts with nothing to show are hidden unless asked for. */
export function withoutEmpty<L extends ReportLine>(lines: L[], showEmpty: boolean): L[] {
  if (showEmpty) return lines;
  return lines.filter(
    (l) => l.totalCents !== 0 || Object.values(l.columns ?? {}).some((v) => v !== 0),
  );
}

export function EmptyToggle({
  href,
  hidden,
  showing,
}: {
  href: string;
  hidden: number;
  showing: boolean;
}) {
  if (!showing && hidden === 0) return null;
  return (
    <Link
      href={href}
      className="text-sm font-medium text-signal-ink underline"
      aria-pressed={showing}
    >
      {showing
        ? "Hide empty accounts"
        : `Show ${hidden} empty ${hidden === 1 ? "account" : "accounts"}`}
    </Link>
  );
}
