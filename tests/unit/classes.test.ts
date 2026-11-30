import { describe, expect, it } from "vitest";
import {
  type ClassLike,
  UNCLASSIFIED,
  classAndDescendants,
  classColumns,
  classLabels,
  classOptions,
  classTree,
  wantsClass,
  wouldMakeLoop,
} from "@/lib/classes";
import { parseDraftLines } from "@/lib/ledger-math";
import { evaluateRules, ruleActionsSchema } from "@/lib/rules";

const c = (
  id: string,
  name: string,
  parentClassId: string | null = null,
  archived = false,
): ClassLike => ({
  id,
  name,
  parentClassId,
  sortOrder: 0,
  archivedAt: archived ? new Date("2026-01-01") : null,
});

const rows = [
  c("shop", "Shop"),
  c("rent", "Rentals"),
  c("oak", "Oak Ave", "rent"),
  c("maple", "Maple St", "rent"),
  c("a", "Unit A", "maple"),
  c("old", "Old Barn", null, true),
  c("loft", "Loft", "old"),
];

describe("class tree", () => {
  it("orders parents before children, siblings by name", () => {
    expect(classTree(rows).map((r) => [r.name, r.depth])).toEqual([
      ["Old Barn", 0],
      ["Loft", 1],
      ["Rentals", 0],
      ["Maple St", 1],
      ["Unit A", 2],
      ["Oak Ave", 1],
      ["Shop", 0],
    ]);
  });

  it("labels each class with its parents", () => {
    expect(classLabels(rows).get("a")).toBe("Rentals: Maple St: Unit A");
  });

  it("leaves archived classes (and those under them) out of pickers unless kept", () => {
    expect(classOptions(rows).map((o) => o.id)).toEqual(["rent", "maple", "a", "oak", "shop"]);
    const kept = classOptions(rows, ["loft"]);
    expect(kept.find((o) => o.id === "loft")).toMatchObject({
      label: "Old Barn: Loft",
      disabled: true,
    });
  });

  it("finds descendants and refuses loops", () => {
    expect(classAndDescendants(rows, "rent").sort()).toEqual(["a", "maple", "oak", "rent"]);
    expect(classAndDescendants(rows, "missing")).toEqual([]);
    expect(wouldMakeLoop(rows, "rent", "a")).toBe(true);
    expect(wouldMakeLoop(rows, "rent", "rent")).toBe(true);
    expect(wouldMakeLoop(rows, "a", "shop")).toBe(false);
    expect(wouldMakeLoop(rows, "a", null)).toBe(false);
  });
});

describe("class columns", () => {
  it("rolls sub-classes up into top-level columns, with Unclassified", () => {
    const { columns, key } = classColumns(rows, null);
    expect(columns.map((x) => x.label)).toEqual(["Old Barn", "Rentals", "Shop", "Unclassified"]);
    expect(key("a")).toBe("rent");
    expect(key("rent")).toBe("rent");
    expect(key(null)).toBe(UNCLASSIFIED);
    expect(key("gone")).toBe(UNCLASSIFIED);
  });

  it("splits a filtered class into its own lines and each sub-class", () => {
    const { columns, key } = classColumns(rows, "rent");
    expect(columns).toEqual([
      { key: "rent", label: "Rentals (not in a sub-class)" },
      { key: "maple", label: "Maple St" },
      { key: "oak", label: "Oak Ave" },
    ]);
    expect(key("a")).toBe("maple");
    expect(key("rent")).toBe("rent");
    expect(key("shop")).toBeNull();
    expect(classColumns(rows, "oak").columns).toEqual([{ key: "oak", label: "Oak Ave" }]);
  });
});

describe("classes on lines and rules", () => {
  it("carries a line's class through parsing, and leaves it off when blank", () => {
    const { parsed } = parseDraftLines([
      { accountId: "x", debit: "5", credit: "", memo: "", classId: "maple" },
      { accountId: "y", debit: "", credit: "5", memo: "", classId: "" },
    ]);
    expect(parsed[0]!.classId).toBe("maple");
    expect("classId" in parsed[1]!).toBe(false);
  });

  it("lets a rule set only a class, the first matching rule winning", () => {
    const A = "00000000-0000-4000-8000-00000000000a";
    const B = "00000000-0000-4000-8000-00000000000b";
    expect(ruleActionsSchema.safeParse({ classId: A }).success).toBe(true);
    const rule = (id: string, priority: number, classId: string) => ({
      id,
      priority,
      enabled: true,
      conditions: {
        direction: "any" as const,
        text: { field: "any" as const, op: "contains" as const, value: "power" },
      },
      actions: { classId, transfer: false },
    });
    const out = evaluateRules([rule("2", 2, B), rule("1", 1, A)], {
      accountId: "acct",
      amountCents: -100,
      description: "POWER CO",
      payee: null,
    });
    expect(out.classId).toBe(A);
  });

  it("asks for a class on income and expense lines only", () => {
    expect(wantsClass("income")).toBe(true);
    expect(wantsClass("expense")).toBe(true);
    expect(wantsClass("asset")).toBe(false);
    expect(wantsClass(undefined)).toBe(false);
  });
});
