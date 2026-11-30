import { describe, expect, it } from "vitest";
import {
  addDays,
  agingBucket,
  allocateProRata,
  formatQuantity,
  lineAmount,
  parseDocLines,
  parseQuantity,
  spreadPayments,
  statusFor,
  termsLabel,
} from "@/lib/documents";

describe("quantities", () => {
  it("parses up to three decimals into thousandths", () => {
    expect(parseQuantity("2")).toBe(2000);
    expect(parseQuantity("1.5")).toBe(1500);
    expect(parseQuantity("0.125")).toBe(125);
    expect(parseQuantity(".5")).toBe(500);
    expect(parseQuantity("")).toBe(1000);
    expect(parseQuantity("-1")).toBe(-1000);
    expect(() => parseQuantity("1.2345")).toThrow();
    expect(() => parseQuantity("0")).toThrow(/zero/);
    expect(() => parseQuantity("abc")).toThrow();
  });

  it("formats thousandths back to short text", () => {
    expect(formatQuantity(2000)).toBe("2");
    expect(formatQuantity(1500)).toBe("1.5");
    expect(formatQuantity(125)).toBe("0.125");
    expect(formatQuantity(-2500)).toBe("-2.5");
  });
});

describe("line amounts", () => {
  it("rounds half away from zero, like Postgres", () => {
    expect(lineAmount(1500, 4050)).toBe(6075);
    expect(lineAmount(1000, 333)).toBe(333);
    expect(lineAmount(333, 150)).toBe(50); // 49.95 rounds to 50
    expect(lineAmount(500, 1)).toBe(1); // 0.5 rounds up
    expect(lineAmount(500, -1)).toBe(-1); // -0.5 rounds away from zero
    expect(lineAmount(1000, -2500)).toBe(-2500);
  });

  it("parses typed lines and skips blank ones", () => {
    const r = parseDocLines([
      { description: "Design", quantity: "2", unitPrice: "125", accountId: "a" },
      { description: "", quantity: "", unitPrice: "", accountId: "" },
      { description: "Discount", quantity: "1", unitPrice: "-25", accountId: "a" },
    ]);
    expect(r.problems).toEqual([]);
    expect(r.totalCents).toBe(22500);
    expect(r.parsed).toHaveLength(2);
    const bad = parseDocLines([{ description: "X", quantity: "1", unitPrice: "1", accountId: "" }]);
    expect(bad.problems[0]).toMatchObject({ index: 0, message: "Pick an account." });
  });
});

describe("terms and status", () => {
  it("labels terms and adds days across months", () => {
    expect(termsLabel(0)).toBe("Due on receipt");
    expect(termsLabel(30)).toBe("Net 30");
    expect(termsLabel(null)).toBe("Custom due date");
    expect(addDays("2026-01-31", 30)).toBe("2026-03-02");
  });

  it("derives the status from what is paid", () => {
    expect(statusFor(1000, 0)).toBe("open");
    expect(statusFor(1000, 1)).toBe("partial");
    expect(statusFor(1000, 1000)).toBe("paid");
  });
});

describe("aging buckets", () => {
  it("counts days past the due date", () => {
    const asOf = "2026-06-30";
    expect(agingBucket("2026-07-01", asOf)).toBe("current");
    expect(agingBucket("2026-06-30", asOf)).toBe("current");
    expect(agingBucket("2026-06-29", asOf)).toBe("d1_30");
    expect(agingBucket("2026-05-31", asOf)).toBe("d1_30"); // 30 days
    expect(agingBucket("2026-05-30", asOf)).toBe("d31_60"); // 31 days
    expect(agingBucket("2026-05-01", asOf)).toBe("d31_60"); // 60 days
    expect(agingBucket("2026-04-30", asOf)).toBe("d61_90"); // 61 days
    expect(agingBucket("2026-04-01", asOf)).toBe("d61_90"); // 90 days
    expect(agingBucket("2026-03-31", asOf)).toBe("d90_plus"); // 91 days
  });
});

describe("spreading payments over lines", () => {
  it("splits in whole cents that add up exactly", () => {
    expect(allocateProRata(33333, [60000, 40000])).toEqual([20000, 13333]);
    expect(allocateProRata(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(allocateProRata(0, [5, 5])).toEqual([0, 0]);
    for (const amount of [1, 7, 99, 12345, 100000]) {
      const parts = allocateProRata(amount, [333, 333, 334]);
      expect(parts.reduce((n, p) => n + p, 0)).toBe(amount);
    }
  });

  it("handles a negative (discount) line", () => {
    const parts = allocateProRata(5000, [10000, -2000]);
    expect(parts).toEqual([6250, -1250]);
    expect(allocateProRata(8000, [10000, -2000])).toEqual([10000, -2000]);
  });

  it("refuses weights that don't add up to more than zero", () => {
    expect(() => allocateProRata(10, [5, -5])).toThrow();
  });

  it("is cumulative, so a fully paid document pays each line exactly", () => {
    const lines = [3333, 3333, 3334];
    const spread = spreadPayments(lines, [
      { date: "2026-01-01", amountCents: 1 },
      { date: "2026-01-02", amountCents: 1 },
      { date: "2026-01-03", amountCents: 9998 },
    ]);
    const sums = lines.map((_, i) => spread.reduce((n, s) => n + s.perLine[i]!, 0));
    expect(sums).toEqual(lines);
    for (const s of spread) {
      expect(s.perLine.reduce((n, v) => n + v, 0)).toBe([1, 1, 9998][spread.indexOf(s)]);
    }
  });

  it("takes a voided payment back exactly", () => {
    const spread = spreadPayments(
      [700, 300],
      [
        { date: "2026-01-01", amountCents: 333 },
        { date: "2026-02-01", amountCents: -333 },
      ],
    );
    expect(spread[0]!.perLine).toEqual([233, 100]);
    expect(spread[1]!.perLine).toEqual([-233, -100]);
  });
});
