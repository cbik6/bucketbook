"use client";

import { Plus, X } from "lucide-react";
import Link from "next/link";
import { useActionState, useEffect, useId, useState } from "react";
import { AccountPicker } from "@/components/account-picker";
import { Button, IconButton, buttonClass } from "@/components/ui/button";
import { Field, FormError, SelectInput, TextInput, inputClass } from "@/components/ui/field";
import type { AccountOptionGroup } from "@/lib/account-options";
import { todayIso } from "@/lib/dates";
import { formatQuantity } from "@/lib/documents";
import type { ActionState } from "@/server/action-state";

type Kind = "quantity" | "value" | "opening";

const KINDS: { id: Kind; label: string; hint: string }[] = [
  {
    id: "quantity",
    label: "Count or loss",
    hint: "Units lost, damaged or found in a count. Units taken out are costed like a sale.",
  },
  {
    id: "value",
    label: "Change in value",
    hint: "Write stock down (or up) without changing how many you have.",
  },
  {
    id: "opening",
    label: "Opening stock",
    hint: "What you already had on a date, and what it cost. Offsets Opening Balance Equity.",
  },
];

export type AdjustItem = { id: string; name: string; unit: string | null; onHandMilli: number };

type Line = { key: number; itemId: string; quantity: string; unitCost: string; value: string };
let nextKey = 1;
const blank = (itemId = ""): Line => ({
  key: nextKey++,
  itemId,
  quantity: "",
  unitCost: "",
  value: "",
});

export function AdjustmentForm({
  action,
  items,
  groups,
  initialItemId,
  cancelHref,
}: {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  items: AdjustItem[];
  groups: AccountOptionGroup[];
  initialItemId?: string;
  cancelHref: string;
}) {
  const uid = useId();
  const [state, formAction, pending] = useActionState(action, {});
  const [kind, setKind] = useState<Kind>("quantity");
  const [date, setDate] = useState("");
  const [accountId, setAccountId] = useState("");
  const [memo, setMemo] = useState("");
  const [lines, setLines] = useState<Line[]>(() => [blank(initialItemId)]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the server can't know the viewer's time zone
    setDate((d) => d || todayIso());
  }, []);
  const update = (key: number, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const err = (f: string) => (state.field === f ? state.error : undefined);
  const payload = JSON.stringify({
    kind,
    adjustmentDate: date,
    accountId: kind === "opening" ? "" : accountId,
    memo,
    lines: lines.map(({ itemId, quantity, unitCost, value }) => ({
      itemId,
      quantity: kind === "value" ? "" : quantity,
      unitCost: kind === "value" ? "" : unitCost,
      value: kind === "value" ? value : "",
    })),
  });

  return (
    <form action={formAction} className="flex max-w-3xl flex-col gap-6" noValidate>
      <input type="hidden" name="payload" value={payload} />
      <FormError message={state.field ? undefined : state.error} />

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-[0.8125rem] font-medium text-ink">What kind</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {KINDS.map((k) => (
            <label
              key={k.id}
              className={`flex cursor-pointer flex-col gap-1 rounded-xl border px-4 py-3 text-sm transition-colors duration-150 ${
                kind === k.id
                  ? "border-[var(--focus)] bg-signal-soft"
                  : "border-rule hover:border-ink-muted"
              }`}
            >
              <span className="flex items-center gap-2 font-medium">
                <input
                  type="radio"
                  name={`${uid}-kind`}
                  value={k.id}
                  checked={kind === k.id}
                  onChange={() => setKind(k.id)}
                  className="size-4 accent-[var(--signal)]"
                />
                {k.label}
              </span>
              <span className="text-[0.8125rem] text-ink-muted">{k.hint}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
        <Field label="Date" htmlFor={`${uid}-date`} error={err("adjustmentDate")}>
          <TextInput
            id={`${uid}-date`}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            className="tabular"
            invalid={Boolean(err("adjustmentDate"))}
          />
        </Field>
        {kind === "opening" ? (
          <Field label="Offset to" htmlFor={`${uid}-account`}>
            <TextInput id={`${uid}-account`} value="Opening Balance Equity" readOnly disabled />
          </Field>
        ) : (
          <Field
            label="Account for the difference"
            htmlFor={`${uid}-account`}
            error={err("accountId")}
            hint="An expense like Shrinkage or Cost of Goods Sold."
          >
            <AccountPicker
              id={`${uid}-account`}
              value={accountId}
              onChange={setAccountId}
              groups={groups}
              order="out"
              invalid={Boolean(err("accountId"))}
            />
          </Field>
        )}
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-[0.8125rem] font-medium text-ink">Items</legend>
        {err("lines") ? (
          <p className="text-[0.8125rem] text-negative" role="alert">
            {err("lines")}
          </p>
        ) : null}
        <div className="hidden grid-cols-[minmax(0,2fr)_8rem_8rem_2.25rem] gap-2 px-0.5 text-xs text-ink-muted lg:grid">
          <span>Item</span>
          {kind === "value" ? (
            <span className="col-span-2 text-right">Change in value</span>
          ) : (
            <>
              <span className="text-right">{kind === "opening" ? "Quantity" : "Change"}</span>
              <span className="text-right">
                {kind === "opening" ? "Cost each" : "Cost each, if found"}
              </span>
            </>
          )}
          <span />
        </div>
        <ol className="flex flex-col gap-3 lg:gap-2">
          {lines.map((l, i) => {
            const item = items.find((x) => x.id === l.itemId);
            const n = i + 1;
            return (
              <li
                key={l.key}
                className="grid grid-cols-2 gap-2 rounded-xl border border-rule p-3 lg:grid-cols-[minmax(0,2fr)_8rem_8rem_2.25rem] lg:items-start lg:rounded-none lg:border-0 lg:p-0"
              >
                <div className="col-span-2 flex flex-col gap-1 lg:col-span-1">
                  <SelectInput
                    aria-label={`Line ${n} item`}
                    value={l.itemId}
                    onChange={(e) => update(l.key, { itemId: e.target.value })}
                  >
                    <option value="">Choose an item</option>
                    {items.map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                  </SelectInput>
                  {item ? (
                    <span className="tabular px-0.5 text-xs text-ink-muted">
                      {formatQuantity(item.onHandMilli)}
                      {item.unit ? ` ${item.unit}` : ""} on hand now
                    </span>
                  ) : null}
                </div>
                {kind === "value" ? (
                  <input
                    aria-label={`Line ${n} change in value`}
                    className={`${inputClass} tabular text-right lg:col-span-2`}
                    value={l.value}
                    inputMode="decimal"
                    placeholder="-25.00"
                    onChange={(e) => update(l.key, { value: e.target.value })}
                  />
                ) : (
                  <>
                    <input
                      aria-label={
                        kind === "opening" ? `Line ${n} quantity` : `Line ${n} change in quantity`
                      }
                      className={`${inputClass} tabular text-right`}
                      value={l.quantity}
                      inputMode="decimal"
                      placeholder={kind === "opening" ? "Quantity" : "-2"}
                      onChange={(e) => update(l.key, { quantity: e.target.value })}
                    />
                    <input
                      aria-label={`Line ${n} cost per unit`}
                      className={`${inputClass} tabular text-right`}
                      value={l.unitCost}
                      inputMode="decimal"
                      placeholder={kind === "opening" ? "Cost each" : "Optional"}
                      onChange={(e) => update(l.key, { unitCost: e.target.value })}
                    />
                  </>
                )}
                <IconButton
                  aria-label={`Remove line ${n}`}
                  size="sm"
                  onClick={() =>
                    setLines((ls) => (ls.length > 1 ? ls.filter((x) => x.key !== l.key) : ls))
                  }
                  className="justify-self-end"
                >
                  <X size={15} aria-hidden />
                </IconButton>
              </li>
            );
          })}
        </ol>
        <div>
          <Button size="sm" variant="ghost" onClick={() => setLines((ls) => [...ls, blank()])}>
            <Plus size={15} aria-hidden />
            Add an item
          </Button>
        </div>
        <p className="max-w-prose text-[0.8125rem] text-ink-muted">
          {kind === "quantity"
            ? "A negative quantity takes units out at their cost by the book's method; a positive one adds units at the cost you give, or the current cost if you leave it blank."
            : kind === "value"
              ? "A negative amount writes the stock down. Under FIFO the change is spread over the stock on hand by value."
              : "Add opening stock dated before the first purchase or sale it should come before."}
        </p>
      </fieldset>

      <Field label="Memo" htmlFor={`${uid}-memo`} optional error={err("memo")}>
        <TextInput
          id={`${uid}-memo`}
          value={memo}
          maxLength={500}
          onChange={(e) => setMemo(e.target.value)}
          placeholder={kind === "quantity" ? "Year-end count" : undefined}
        />
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending} className={buttonClass("primary")}>
          Post adjustment
        </button>
        <Link href={cancelHref} className={buttonClass("ghost")}>
          Cancel
        </Link>
      </div>
    </form>
  );
}
