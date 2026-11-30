/**
 * Pure inventory costing: FIFO and moving average, replayed over an item's
 * stock movements in order. Money is integer cents and quantities are
 * thousandths (1.5 units is 1500), like invoice and bill lines.
 *
 * The replay is the single source of every cost: the server stores what it
 * returns and posts the journal lines from it, so running it again on the same
 * movements always gives the same cents. Rounding is half away from zero, and
 * the leftover cents always stay with the stock that is left: taking the last
 * unit out of a layer (FIFO) or out of the item (average) takes exactly the
 * value that remains, so nothing is ever lost or made up.
 */

import { allocateProRata } from "./documents";

// BigInt constants (the build targets ES2017, which has no 1n literals).
const B0 = BigInt(0);
const B1 = BigInt(1);
const B2 = BigInt(2);

export const INVENTORY_METHODS = ["fifo", "average"] as const;
export type InventoryMethod = (typeof INVENTORY_METHODS)[number];
export const isInventoryMethod = (v: unknown): v is InventoryMethod =>
  v === "fifo" || v === "average";

export const METHOD_LABELS: Record<InventoryMethod, string> = {
  fifo: "FIFO (first in, first out)",
  average: "Average cost",
};

export const ITEM_TYPES = ["inventory", "non_inventory", "service"] as const;
export type ItemType = (typeof ITEM_TYPES)[number];
export const ITEM_TYPE_LABELS: Record<ItemType, string> = {
  inventory: "Inventory",
  non_inventory: "Non-inventory",
  service: "Service",
};
export const isItemType = (v: unknown): v is ItemType =>
  typeof v === "string" && (ITEM_TYPES as readonly string[]).includes(v);

/**
 * opening: stock you already had on a date. purchase: a bill line.
 * sale: an invoice line. adjustment: a count, shrinkage, damage or revaluation.
 */
export const MOVEMENT_KINDS = ["opening", "purchase", "sale", "adjustment"] as const;
export type MovementKind = (typeof MOVEMENT_KINDS)[number];

export const MOVEMENT_LABELS: Record<MovementKind, string> = {
  opening: "Opening stock",
  purchase: "Purchase",
  sale: "Sale",
  adjustment: "Adjustment",
};

/** a * b / c, rounded half away from zero, exact for any safe integers. */
export function mulDivRound(a: number, b: number, c: number): number {
  if (c === 0) throw new Error("Division by zero.");
  const num = BigInt(a) * BigInt(b);
  const den = BigInt(c);
  const negative = num < B0 !== den < B0;
  const n = num < B0 ? -num : num;
  const d = den < B0 ? -den : den;
  let q = n / d;
  if ((n % d) * B2 >= d) q += B1;
  return Number(negative ? -q : q);
}

/** The cost of one whole unit, in cents (rounded), from a value and a quantity in thousandths. */
export function unitCostCents(valueCents: number, quantityMilli: number): number | null {
  if (quantityMilli <= 0) return null;
  return mulDivRound(valueCents, 1000, quantityMilli);
}

/**
 * One movement, in replay order.
 *
 * - quantityMilli > 0 adds stock. With `fixedCostCents` it comes in at that
 *   total value (a bill line, opening stock, a count that found units at a
 *   cost you gave). Without, it comes in at the current unit cost (or the
 *   last one, when nothing is on hand).
 * - quantityMilli < 0 takes stock out at the cost the method gives
 *   (`fixedCostCents` must be null).
 * - quantityMilli = 0 changes the value only, by `fixedCostCents`
 *   (a write-down is negative). There has to be stock to revalue.
 */
export type EngineMovement = {
  quantityMilli: number;
  fixedCostCents: number | null;
};

export type EngineRow = {
  /** Signed: what this movement added to (positive) or took from (negative) the value. */
  costCents: number;
  quantityAfterMilli: number;
  valueAfterCents: number;
};

export type EngineProblem = {
  /** The movement that can't happen. */
  index: number;
  reason: "short" | "nothing_to_revalue" | "below_zero";
  /** On hand just before it, in thousandths. */
  onHandMilli: number;
};

export type EngineResult =
  { rows: EngineRow[]; problem: null } | { rows: EngineRow[]; problem: EngineProblem };

type Layer = { q: number; v: number };

/**
 * Replays movements under a costing method. Stock never goes below zero:
 * the first movement that would take out more than is on hand (or revalue
 * stock that isn't there, or push its value below zero) stops the replay and
 * is reported, with the rows costed so far.
 */
export function replayCosts(method: InventoryMethod, movements: EngineMovement[]): EngineResult {
  const rows: EngineRow[] = [];
  // FIFO keeps layers oldest first; average keeps one running total.
  const layers: Layer[] = [];
  let qty = 0;
  let value = 0;
  // The last unit cost seen, as a value and quantity pair, for stock found while none is on hand.
  let last: Layer | null = null;

  const stop = (index: number, reason: EngineProblem["reason"]): EngineResult => ({
    rows,
    problem: { index, reason, onHandMilli: qty },
  });

  for (let i = 0; i < movements.length; i += 1) {
    const m = movements[i]!;
    if (!Number.isSafeInteger(m.quantityMilli)) throw new Error("Quantity must be an integer.");
    if (m.fixedCostCents !== null && !Number.isSafeInteger(m.fixedCostCents)) {
      throw new Error("Cost must be whole cents.");
    }
    let cost: number;
    if (m.quantityMilli > 0) {
      if (m.fixedCostCents !== null) {
        if (m.fixedCostCents < 0) throw new Error("Stock can't come in below zero cost.");
        cost = m.fixedCostCents;
      } else if (qty > 0) {
        cost = mulDivRound(value, m.quantityMilli, qty);
      } else if (last && last.q > 0) {
        cost = mulDivRound(last.v, m.quantityMilli, last.q);
      } else {
        cost = 0;
      }
      if (method === "fifo") layers.push({ q: m.quantityMilli, v: cost });
      qty += m.quantityMilli;
      value += cost;
      last = { q: m.quantityMilli, v: cost };
    } else if (m.quantityMilli < 0) {
      if (m.fixedCostCents !== null) throw new Error("Stock going out is costed by the method.");
      const want = -m.quantityMilli;
      if (want > qty) return stop(i, "short");
      if (method === "average") {
        // Taking everything takes exactly what is left, so no cents linger.
        cost = want === qty ? value : mulDivRound(value, want, qty);
        if (qty > 0) last = { q: qty, v: value };
      } else {
        cost = 0;
        let left = want;
        while (left > 0) {
          const layer = layers[0]!;
          last = { q: layer.q, v: layer.v };
          if (layer.q <= left) {
            cost += layer.v;
            left -= layer.q;
            layers.shift();
          } else {
            const part = mulDivRound(layer.v, left, layer.q);
            cost += part;
            layer.v -= part;
            layer.q -= left;
            left = 0;
          }
        }
      }
      qty -= want;
      value -= cost;
      cost = -cost;
    } else {
      const change = m.fixedCostCents ?? 0;
      if (qty <= 0) return stop(i, "nothing_to_revalue");
      if (value + change < 0) return stop(i, "below_zero");
      if (method === "fifo") {
        const total = layers.reduce((n, l) => n + l.v, 0);
        // Spread over the layers by their value, or by quantity when they hold none.
        const weights = total > 0 ? layers.map((l) => l.v) : layers.map((l) => l.q);
        const shares = allocateProRata(change, weights);
        if (layers.some((l, k) => l.v + shares[k]! < 0)) return stop(i, "below_zero");
        layers.forEach((l, k) => {
          l.v += shares[k]!;
        });
      }
      value += change;
      cost = change;
    }
    rows.push({ costCents: cost, quantityAfterMilli: qty, valueAfterCents: value });
  }
  return { rows, problem: null };
}

/** Sorts movements into replay order: by date, stock in before stock out, then as entered. */
export type OrderKey = {
  date: string;
  quantityMilli: number;
  kind: MovementKind;
  /** When the source (document or adjustment) was first saved, as sortable text. */
  sourceCreatedAt: string;
  sourceId: string;
  lineNumber: number;
};

const phase = (m: OrderKey) =>
  m.kind === "opening" ? 0 : m.quantityMilli > 0 ? 1 : m.quantityMilli === 0 ? 2 : 3;

export function compareMovements(a: OrderKey, b: OrderKey): number {
  return (
    a.date.localeCompare(b.date) ||
    phase(a) - phase(b) ||
    a.sourceCreatedAt.localeCompare(b.sourceCreatedAt) ||
    a.sourceId.localeCompare(b.sourceId) ||
    a.lineNumber - b.lineNumber
  );
}
