/**
 * Pure logic for invoices, bills and payments: line math, terms, status,
 * aging, and spreading payments over a document's lines for cash basis.
 * Money is integer cents; quantities are thousandths (1.5 is 1500).
 */

import { parseCents } from "./money";

// BigInt constants (the build targets ES2017, which has no 1n literals).
const B0 = BigInt(0);
const B1 = BigInt(1);
const B2 = BigInt(2);
const B1000 = BigInt(1000);

export type DocKind = "invoice" | "bill";
export type DocStatus = "draft" | "open" | "partial" | "paid" | "void";

export const DOC_LABELS: Record<DocKind, { one: string; many: string; party: string }> = {
  invoice: { one: "Invoice", many: "Invoices", party: "Customer" },
  bill: { one: "Bill", many: "Bills", party: "Vendor" },
};

export const STATUS_LABELS: Record<DocStatus, string> = {
  draft: "Draft",
  open: "Open",
  partial: "Partly paid",
  paid: "Paid",
  void: "Void",
};

export const MAX_QUANTITY_MILLI = 1_000_000_000_000; // a billion units

/**
 * Parses a quantity like "2", "1.5" or "0.125" into thousandths. More than
 * three decimal places is an error rather than a rounding decision.
 */
export function parseQuantity(input: string): number {
  let text = input.trim().replace(/,/g, "");
  if (text === "") return 1000;
  let negative = false;
  if (text.startsWith("-")) {
    negative = true;
    text = text.slice(1);
  }
  const m = /^(\d*)(?:\.(\d{0,3}))?$/.exec(text);
  if (!m || (m[1] === "" && !m[2])) throw new Error(`"${input}" isn't a quantity.`);
  const milli = Number(m[1] || "0") * 1000 + Number((m[2] ?? "").padEnd(3, "0"));
  if (!Number.isSafeInteger(milli) || milli > MAX_QUANTITY_MILLI) {
    throw new Error("That quantity is too large.");
  }
  if (milli === 0) throw new Error("The quantity can't be zero.");
  return negative ? -milli : milli;
}

/** Thousandths back to plain text: 1500 is "1.5", 2000 is "2". */
export function formatQuantity(milli: number): string {
  const sign = milli < 0 ? "-" : "";
  const abs = Math.abs(milli);
  const whole = Math.floor(abs / 1000);
  const frac = String(abs % 1000)
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${sign}${whole}${frac ? `.${frac}` : ""}`;
}

/**
 * Quantity times unit price, rounded half away from zero to the cent: the same
 * rule as Postgres's round(numeric), which the database checks it against.
 */
export function lineAmount(quantityMilli: number, unitPriceCents: number): number {
  const product = BigInt(quantityMilli) * BigInt(unitPriceCents);
  const negative = product < B0;
  const abs = negative ? -product : product;
  let q = abs / B1000;
  if ((abs % B1000) * B2 >= B1000) q += B1;
  const out = Number(negative ? -q : q);
  if (!Number.isSafeInteger(out)) throw new Error("That line is too large.");
  return out;
}

export type DraftDocLine = {
  description: string;
  quantity: string;
  unitPrice: string;
  accountId: string;
  /** The line's class, when the book tracks classes ("" or absent for none). */
  classId?: string;
  /** The product or service on the line ("" or absent for a free-text line). */
  itemId?: string;
};

export type ParsedDocLine = {
  description: string | null;
  quantityMilli: number;
  unitPriceCents: number;
  amountCents: number;
  accountId: string;
  classId: string | null;
  itemId: string | null;
};

export function isBlankDocLine(l: DraftDocLine): boolean {
  return !l.description.trim() && !l.unitPrice.trim() && !l.accountId && !l.itemId;
}

/** Parses typed lines, skipping blank ones; problems are reported by line number. */
export function parseDocLines(lines: DraftDocLine[]): {
  parsed: ParsedDocLine[];
  problems: { index: number; message: string }[];
  totalCents: number;
} {
  const parsed: ParsedDocLine[] = [];
  const problems: { index: number; message: string }[] = [];
  let total = 0;
  lines.forEach((l, index) => {
    if (isBlankDocLine(l)) return;
    let quantityMilli: number;
    let unitPriceCents: number;
    try {
      quantityMilli = parseQuantity(l.quantity);
    } catch (err) {
      problems.push({ index, message: (err as Error).message });
      return;
    }
    try {
      unitPriceCents = parseCents(l.unitPrice);
    } catch {
      problems.push({ index, message: "Enter a price, like 125 or 82.50." });
      return;
    }
    if (!l.accountId) {
      problems.push({ index, message: "Pick an account." });
      return;
    }
    let amountCents: number;
    try {
      amountCents = lineAmount(quantityMilli, unitPriceCents);
    } catch (err) {
      problems.push({ index, message: (err as Error).message });
      return;
    }
    total += amountCents;
    parsed.push({
      description: l.description.trim() || null,
      quantityMilli,
      unitPriceCents,
      amountCents,
      accountId: l.accountId,
      classId: l.classId || null,
      itemId: l.itemId || null,
    });
  });
  return { parsed, problems, totalCents: total };
}

/** Adds days to an ISO date. */
export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from one ISO date to another (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export const TERMS_CHOICES = [0, 7, 10, 15, 30, 45, 60, 90] as const;

export function termsLabel(days: number | null): string {
  if (days === null) return "Custom due date";
  if (days === 0) return "Due on receipt";
  return `Net ${days}`;
}

/** The status a posted document has with this much paid. */
export function statusFor(totalCents: number, paidCents: number): "open" | "partial" | "paid" {
  if (paidCents <= 0) return "open";
  if (paidCents >= totalCents) return "paid";
  return "partial";
}

/** Formats a document number from a prefix and a counter: INV- and 1001 make INV-1001. */
export function documentNumber(prefix: string, n: number): string {
  return `${prefix}${n}`;
}

// ---------------------------------------------------------------------------
// Aging
// ---------------------------------------------------------------------------

export const AGING_BUCKETS = [
  { id: "current", label: "Current" },
  { id: "d1_30", label: "1 to 30 days" },
  { id: "d31_60", label: "31 to 60 days" },
  { id: "d61_90", label: "61 to 90 days" },
  { id: "d90_plus", label: "Over 90 days" },
] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number]["id"];

/** Which column an open balance falls in: days past its due date, as of a date. */
export function agingBucket(dueDate: string, asOf: string): AgingBucket {
  const late = daysBetween(dueDate, asOf);
  if (late <= 0) return "current";
  if (late <= 30) return "d1_30";
  if (late <= 60) return "d31_60";
  if (late <= 90) return "d61_90";
  return "d90_plus";
}

// ---------------------------------------------------------------------------
// Spreading payments over lines (cash basis)
// ---------------------------------------------------------------------------

/**
 * Splits `amount` across weights in proportion, in whole cents that add up
 * exactly. Shares are rounded down, and the cents left over go to the largest
 * remainders (earlier lines first on a tie). Weights may be negative (a
 * discount line) as long as they add up to more than zero.
 */
export function allocateProRata(amount: number, weights: number[]): number[] {
  const total = weights.reduce((n, w) => n + w, 0);
  if (weights.length === 0) return [];
  if (total <= 0) throw new Error("Weights must add up to more than zero.");
  const a = BigInt(amount);
  const t = BigInt(total);
  const shares = weights.map((w) => {
    const num = a * BigInt(w);
    // Floor division that also works for negative numerators.
    let q = num / t;
    if (num % t !== B0 && num < B0 !== t < B0) q -= B1;
    return { q, rem: num - q * t };
  });
  let left = a - shares.reduce((n, s) => n + s.q, B0);
  const order = shares
    .map((s, i) => ({ i, rem: s.rem }))
    .sort((x, y) => (y.rem > x.rem ? 1 : y.rem < x.rem ? -1 : x.i - y.i));
  const out = shares.map((s) => s.q);
  for (const { i } of order) {
    if (left <= B0) break;
    out[i]! += B1;
    left -= B1;
  }
  return out.map(Number);
}

export type PaymentEvent = {
  /** When the money moved (or, for a voided payment, when it was taken back). */
  date: string;
  /** Positive when paid, negative when a payment is voided. */
  amountCents: number;
};

/**
 * How much of each line each payment event pays. The split is cumulative: the
 * share for an event is the split of everything paid so far minus the split
 * before it, so a document that ends fully paid has paid each line exactly.
 */
export function spreadPayments(
  lineAmounts: number[],
  events: PaymentEvent[],
): { date: string; perLine: number[] }[] {
  let paid = 0;
  let before = lineAmounts.map(() => 0);
  return events.map((e) => {
    paid += e.amountCents;
    const now = allocateProRata(paid, lineAmounts);
    const perLine = now.map((v, i) => v - before[i]!);
    before = now;
    return { date: e.date, perLine };
  });
}
