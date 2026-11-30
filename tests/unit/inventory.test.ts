import { describe, expect, it } from "vitest";
import {
  type EngineMovement,
  type InventoryMethod,
  compareMovements,
  mulDivRound,
  replayCosts,
  unitCostCents,
} from "@/lib/inventory";

const buy = (quantityMilli: number, costCents: number): EngineMovement => ({
  quantityMilli,
  fixedCostCents: costCents,
});
const sell = (quantityMilli: number): EngineMovement => ({
  quantityMilli: -quantityMilli,
  fixedCostCents: null,
});
const found = (quantityMilli: number): EngineMovement => ({ quantityMilli, fixedCostCents: null });
const revalue = (cents: number): EngineMovement => ({ quantityMilli: 0, fixedCostCents: cents });

function costs(method: InventoryMethod, moves: EngineMovement[]) {
  const r = replayCosts(method, moves);
  expect(r.problem).toBeNull();
  return r.rows.map((x) => x.costCents);
}

describe("mulDivRound", () => {
  it("rounds half away from zero, like Postgres round()", () => {
    expect(mulDivRound(1, 1, 2)).toBe(1);
    expect(mulDivRound(-1, 1, 2)).toBe(-1);
    expect(mulDivRound(1, 1, 3)).toBe(0);
    expect(mulDivRound(2, 1, 3)).toBe(1);
    expect(mulDivRound(667, 1, 2)).toBe(334);
    expect(mulDivRound(-667, 1, 2)).toBe(-334);
    expect(mulDivRound(1000, 1, 3)).toBe(333);
    expect(mulDivRound(5, -1, 2)).toBe(-3);
  });

  it("is exact for large values", () => {
    expect(mulDivRound(9_007_199_254_740, 1000, 1000)).toBe(9_007_199_254_740);
    expect(mulDivRound(123_456_789_012, 999_999, 1_000_000)).toBe(123_456_665_555);
  });

  it("refuses to divide by zero", () => {
    expect(() => mulDivRound(1, 1, 0)).toThrow();
  });
});

describe("unitCostCents", () => {
  it("is the value per whole unit, rounded", () => {
    expect(unitCostCents(1000, 3000)).toBe(333);
    expect(unitCostCents(1000, 1500)).toBe(667);
    expect(unitCostCents(700, 2000)).toBe(350);
    expect(unitCostCents(1, 1)).toBe(1000);
    expect(unitCostCents(0, 0)).toBeNull();
    expect(unitCostCents(5, -1)).toBeNull();
  });
});

describe("FIFO", () => {
  it("takes the oldest layers first", () => {
    // 10 at $3, 10 at $4. Sell 15: $30 + 5 x $4 = $50. Sell 3: $12.
    expect(costs("fifo", [buy(10000, 3000), buy(10000, 4000), sell(15000), sell(3000)])).toEqual([
      3000, 4000, -5000, -1200,
    ]);
  });

  it("splits a layer in proportion, and the last of it takes exactly what's left", () => {
    // One layer: 3 units for $10.00.
    const rows = replayCosts("fifo", [buy(3000, 1000), sell(1000), sell(1000), sell(1000)]).rows;
    // 1000 x 1/3 = 333.33 -> 333; then 667 x 1/2 = 333.5 -> 334; then the last 333.
    expect(rows.map((r) => r.costCents)).toEqual([1000, -333, -334, -333]);
    expect(rows.at(-1)).toMatchObject({ quantityAfterMilli: 0, valueAfterCents: 0 });
  });

  it("crosses several layers in one sale", () => {
    // 1 at $1, 1 at $2, 1 at $3. Sell 2.5: $1 + $2 + half of $3 = $4.50.
    expect(
      costs("fifo", [buy(1000, 100), buy(1000, 200), buy(1000, 300), sell(2500), sell(500)]),
    ).toEqual([100, 200, 300, -450, -150]);
  });

  it("handles thousandths of a unit", () => {
    // 0.001 units at 1 cent, then 1 unit at $10.
    expect(costs("fifo", [buy(1, 1), buy(1000, 1000), sell(1), sell(999)])).toEqual([
      1, 1000, -1, -999,
    ]);
  });

  it("brings in units found at the current average of what's on hand", () => {
    // 2 at $1 and 2 at $3: average $2. Found 1: $2.00, as its own newest layer.
    // Selling 4 then takes the two oldest layers, $2 + $6.
    expect(costs("fifo", [buy(2000, 200), buy(2000, 600), found(1000), sell(4000)])).toEqual([
      200, 600, 200, -800,
    ]);
  });

  it("spreads a change in value over the layers by their value", () => {
    // Layers $21.00 (7 units) and $40.00 (10). Down $5.00: -172 and -328 (see the
    // integration test for the arithmetic). Then 10 sold: 1928 + 3/10 of 3672 = 3030.
    const rows = replayCosts("fifo", [
      buy(7000, 2100),
      buy(10000, 4000),
      revalue(-500),
      sell(10000),
    ]).rows;
    expect(rows.map((r) => r.costCents)).toEqual([2100, 4000, -500, -3030]);
    expect(rows.at(-1)).toMatchObject({ quantityAfterMilli: 7000, valueAfterCents: 2570 });
  });

  it("spreads a change over layers with no value by quantity", () => {
    // Free stock: 1 and 3 units at $0. Up $4.00: $1.00 and $3.00.
    expect(costs("fifo", [buy(1000, 0), buy(3000, 0), revalue(400), sell(1000)])).toEqual([
      0, 0, 400, -100,
    ]);
  });
});

describe("moving average", () => {
  it("costs at the running average, recomputed by each receipt", () => {
    expect(
      costs("average", [
        buy(10000, 3000),
        buy(10000, 4000),
        sell(15000), // 7000 x 15/20 = 5250
        sell(3000), // 1750 x 3/5 = 1050
        buy(8000, 4000), // 2 worth 700 + 8 worth 4000 = 10 worth 4700
        sell(4000), // 4700 x 4/10 = 1880
      ]),
    ).toEqual([3000, 4000, -5250, -1050, 4000, -1880]);
  });

  it("rounds each sale and leaves no cents behind", () => {
    // 3 units for $10.00: 333, then 667/2 = 333.5 -> 334, then the last 333.
    expect(costs("average", [buy(3000, 1000), sell(1000), sell(1000), sell(1000)])).toEqual([
      1000, -333, -334, -333,
    ]);
  });

  it("brings in found units at the average, or the last cost when none are on hand", () => {
    expect(
      costs("average", [buy(4000, 1000), found(2000), sell(6000), found(1000), sell(1000)]),
    ).toEqual([1000, 500, -1500, 250, -250]);
  });

  it("starts at zero cost when nothing has ever come in at a cost", () => {
    expect(costs("average", [found(1000), sell(1000)])).toEqual([0, -0]);
  });

  it("changes the value of what is on hand", () => {
    expect(costs("average", [buy(4000, 1000), revalue(-200), sell(2000)])).toEqual([
      1000, -200, -400,
    ]);
  });
});

describe("refusals", () => {
  for (const method of ["fifo", "average"] as const) {
    it(`${method}: stops at the first sale that would go below zero`, () => {
      const r = replayCosts(method, [buy(5000, 500), sell(3000), sell(3000), buy(10000, 100)]);
      expect(r.problem).toEqual({ index: 2, reason: "short", onHandMilli: 2000 });
      expect(r.rows).toHaveLength(2);
    });

    it(`${method}: refuses a change in value with nothing on hand`, () => {
      expect(replayCosts(method, [revalue(100)]).problem).toMatchObject({
        reason: "nothing_to_revalue",
      });
      expect(replayCosts(method, [buy(1000, 100), sell(1000), revalue(-1)]).problem).toMatchObject({
        reason: "nothing_to_revalue",
      });
    });

    it(`${method}: refuses taking the value below zero`, () => {
      expect(replayCosts(method, [buy(1000, 100), revalue(-101)]).problem).toMatchObject({
        index: 1,
        reason: "below_zero",
      });
      expect(replayCosts(method, [buy(1000, 100), revalue(-100)]).problem).toBeNull();
    });

    it(`${method}: refuses bad input`, () => {
      expect(() => replayCosts(method, [buy(1000, -1)])).toThrow();
      expect(() => replayCosts(method, [{ quantityMilli: -1000, fixedCostCents: 5 }])).toThrow();
      expect(() => replayCosts(method, [{ quantityMilli: 0.5, fixedCostCents: 5 }])).toThrow();
    });
  }
});

describe("invariants over random histories", () => {
  // A small deterministic generator, so a failure always reproduces.
  function rng(seed: number) {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) % 2147483648;
      return s / 2147483648;
    };
  }

  for (const method of ["fifo", "average"] as const) {
    it(`${method}: value is conserved, never negative, and zero with nothing on hand`, () => {
      for (let seed = 1; seed <= 200; seed += 1) {
        const rand = rng(seed);
        const moves: EngineMovement[] = [];
        let onHand = 0;
        for (let i = 0; i < 40; i += 1) {
          const roll = rand();
          if (roll < 0.45 || onHand === 0) {
            const q = 1 + Math.floor(rand() * 5000);
            moves.push(buy(q, Math.floor(rand() * 10000)));
            onHand += q;
          } else if (roll < 0.9) {
            const q = 1 + Math.floor(rand() * onHand);
            moves.push(sell(q));
            onHand -= q;
          } else if (roll < 0.95) {
            const q = 1 + Math.floor(rand() * 1000);
            moves.push(found(q));
            onHand += q;
          } else {
            moves.push(revalue(Math.floor(rand() * 500)));
          }
        }
        const r = replayCosts(method, moves);
        expect(r.problem, `seed ${seed}`).toBeNull();
        let q = 0;
        let v = 0;
        r.rows.forEach((row, i) => {
          q += moves[i]!.quantityMilli;
          v += row.costCents;
          expect(row.quantityAfterMilli).toBe(q);
          expect(row.valueAfterCents).toBe(v);
          expect(v).toBeGreaterThanOrEqual(0);
          if (q === 0) expect(v).toBe(0);
          if (moves[i]!.quantityMilli < 0) expect(row.costCents).toBeLessThanOrEqual(0);
        });
        // The same movements always give the same cents.
        expect(replayCosts(method, moves)).toEqual(r);
      }
    });
  }
});

describe("compareMovements", () => {
  const m = (
    date: string,
    quantityMilli: number,
    extra: Partial<Parameters<typeof compareMovements>[0]> = {},
  ) => ({
    date,
    quantityMilli,
    kind: "purchase" as const,
    sourceCreatedAt: "2026-01-01T00:00:00.000Z",
    sourceId: "a",
    lineNumber: 1,
    ...extra,
  });

  it("orders by date, then stock in before value changes before stock out", () => {
    const list = [
      m("2026-01-02", -1000, { kind: "sale" }),
      m("2026-01-02", 0, { kind: "adjustment" }),
      m("2026-01-02", 1000),
      m("2026-01-02", 1000, { kind: "opening" }),
      m("2026-01-01", -5000, { kind: "sale" }),
    ];
    const sorted = [...list].sort(compareMovements);
    expect(sorted.map((x) => [x.date, x.kind])).toEqual([
      ["2026-01-01", "sale"],
      ["2026-01-02", "opening"],
      ["2026-01-02", "purchase"],
      ["2026-01-02", "adjustment"],
      ["2026-01-02", "sale"],
    ]);
  });

  it("then in the order the sources were entered, and by line", () => {
    const a = m("2026-01-02", 1000, { sourceCreatedAt: "2026-02-01T00:00:00.000Z", sourceId: "z" });
    const b = m("2026-01-02", 1000, { sourceCreatedAt: "2026-01-15T00:00:00.000Z", sourceId: "y" });
    const c = m("2026-01-02", 1000, {
      sourceCreatedAt: "2026-01-15T00:00:00.000Z",
      sourceId: "y",
      lineNumber: 2,
    });
    expect([a, c, b].sort(compareMovements)).toEqual([b, c, a]);
  });
});
