"use client";

import Link from "next/link";
import { useActionState, useId, useState } from "react";
import { AccountPicker } from "@/components/account-picker";
import { buttonClass } from "@/components/ui/button";
import { Field, FormError, SelectInput, TextInput, inputClass } from "@/components/ui/field";
import type { AccountOptionGroup } from "@/lib/account-options";
import { ITEM_TYPES, ITEM_TYPE_LABELS, type ItemType } from "@/lib/inventory";
import type { ActionState } from "@/server/action-state";

export type ItemFormInitial = {
  name: string;
  sku: string;
  description: string;
  type: ItemType;
  unit: string;
  salePrice: string;
  purchaseCost: string;
  incomeAccountId: string;
  expenseAccountId: string;
  inventoryAccountId: string;
  preferredVendorId: string;
};

const TYPE_HINTS: Record<ItemType, string> = {
  inventory:
    "Stock you count. Bills add it to Inventory Asset at cost; invoices move its cost to Cost of Goods Sold as it sells.",
  non_inventory: "Things you buy or sell without keeping count, like supplies or parts for a job.",
  service: "Work you do for customers, or pay others to do.",
};

/** Only the account types that make sense for each picker. */
const only = (groups: AccountOptionGroup[], types: AccountOptionGroup["type"][]) =>
  groups.filter((g) => types.includes(g.type));

export function ItemForm({
  action,
  initial,
  groups,
  vendors,
  defaults,
  lockedType,
  cancelHref,
}: {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  initial: ItemFormInitial;
  groups: AccountOptionGroup[];
  vendors: { id: string; name: string }[];
  /** The book's Cost of Goods Sold and Inventory Asset, when they exist yet. */
  defaults: { cogs: string | null; inventory: string | null };
  /** The item has stock movements: it stays an inventory item on the same account. */
  lockedType: boolean;
  cancelHref: string;
}) {
  const uid = useId();
  const [state, formAction, pending] = useActionState(action, {});
  const [v, setV] = useState(initial);
  const set = (patch: Partial<ItemFormInitial>) => setV((x) => ({ ...x, ...patch }));
  const inventory = v.type === "inventory";
  const err = (f: string) => (state.field === f ? state.error : undefined);
  const chooseType = (type: ItemType) => {
    if (type === "inventory") {
      set({
        type,
        expenseAccountId: v.expenseAccountId || defaults.cogs || "",
        inventoryAccountId: v.inventoryAccountId || defaults.inventory || "",
      });
    } else set({ type });
  };
  const payload = JSON.stringify({
    ...v,
    inventoryAccountId: inventory ? v.inventoryAccountId : "",
  });

  return (
    <form action={formAction} className="flex max-w-2xl flex-col gap-6" noValidate>
      <input type="hidden" name="payload" value={payload} />
      <FormError message={state.field ? undefined : state.error} />

      <fieldset className="flex flex-col gap-2" disabled={lockedType}>
        <legend className="mb-2 text-[0.8125rem] font-medium text-ink">Type</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {ITEM_TYPES.map((t) => (
            <label
              key={t}
              className={`flex cursor-pointer flex-col gap-1 rounded-xl border px-4 py-3 text-sm transition-colors duration-150 ${
                v.type === t
                  ? "border-[var(--focus)] bg-signal-soft"
                  : "border-rule hover:border-ink-muted"
              }`}
            >
              <span className="flex items-center gap-2 font-medium">
                <input
                  type="radio"
                  name={`${uid}-type`}
                  value={t}
                  checked={v.type === t}
                  onChange={() => chooseType(t)}
                  className="size-4 accent-[var(--signal)]"
                />
                {ITEM_TYPE_LABELS[t]}
              </span>
              <span className="text-[0.8125rem] text-ink-muted">{TYPE_HINTS[t]}</span>
            </label>
          ))}
        </div>
        {lockedType ? (
          <p className="text-[0.8125rem] text-ink-muted">
            This item has stock movements, so it stays an inventory item on the same account.
          </p>
        ) : null}
        {err("type") ? (
          <p className="text-[0.8125rem] text-negative" role="alert">
            {err("type")}
          </p>
        ) : null}
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <Field label="Name" htmlFor={`${uid}-name`} error={err("name")}>
          <TextInput
            id={`${uid}-name`}
            value={v.name}
            maxLength={200}
            onChange={(e) => set({ name: e.target.value })}
            invalid={Boolean(err("name"))}
            autoComplete="off"
            required
          />
        </Field>
        <Field label="SKU" htmlFor={`${uid}-sku`} optional error={err("sku")}>
          <TextInput
            id={`${uid}-sku`}
            value={v.sku}
            maxLength={50}
            onChange={(e) => set({ sku: e.target.value })}
            invalid={Boolean(err("sku"))}
            autoComplete="off"
          />
        </Field>
        <Field
          label="Unit"
          htmlFor={`${uid}-unit`}
          optional
          error={err("unit")}
          hint="Each, box, hour"
        >
          <TextInput
            id={`${uid}-unit`}
            value={v.unit}
            maxLength={20}
            onChange={(e) => set({ unit: e.target.value })}
            autoComplete="off"
          />
        </Field>
      </div>

      <Field
        label="Description"
        htmlFor={`${uid}-desc`}
        optional
        error={err("description")}
        hint="Filled in as the line's description on invoices and bills."
      >
        <textarea
          id={`${uid}-desc`}
          value={v.description}
          maxLength={500}
          rows={2}
          onChange={(e) => set({ description: e.target.value })}
          className={`${inputClass} h-auto py-2`}
        />
      </Field>

      <section className="flex flex-col gap-4 border-t border-rule pt-5">
        <h2 className="text-sm font-semibold">Selling it</h2>
        <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
          <Field label="Sale price" htmlFor={`${uid}-price`} optional error={err("salePrice")}>
            <TextInput
              id={`${uid}-price`}
              value={v.salePrice}
              inputMode="decimal"
              placeholder="0.00"
              className="tabular text-right"
              onChange={(e) => set({ salePrice: e.target.value })}
              invalid={Boolean(err("salePrice"))}
            />
          </Field>
          <Field
            label="Income account"
            htmlFor={`${uid}-income`}
            optional
            error={err("incomeAccountId")}
          >
            <AccountPicker
              id={`${uid}-income`}
              value={v.incomeAccountId}
              onChange={(id) => set({ incomeAccountId: id })}
              groups={only(groups, ["income"])}
              noneLabel="Pick on each invoice"
              invalid={Boolean(err("incomeAccountId"))}
            />
          </Field>
        </div>
      </section>

      <section className="flex flex-col gap-4 border-t border-rule pt-5">
        <h2 className="text-sm font-semibold">Buying it</h2>
        <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
          <Field label="Cost" htmlFor={`${uid}-cost`} optional error={err("purchaseCost")}>
            <TextInput
              id={`${uid}-cost`}
              value={v.purchaseCost}
              inputMode="decimal"
              placeholder="0.00"
              className="tabular text-right"
              onChange={(e) => set({ purchaseCost: e.target.value })}
              invalid={Boolean(err("purchaseCost"))}
            />
          </Field>
          <Field
            label={inventory ? "Cost of goods sold account" : "Expense account"}
            htmlFor={`${uid}-expense`}
            optional={!inventory}
            error={err("expenseAccountId")}
            hint={
              inventory
                ? "Where its cost goes when it sells."
                : "Filled in on bill lines for this item."
            }
          >
            <AccountPicker
              id={`${uid}-expense`}
              value={v.expenseAccountId}
              onChange={(id) => set({ expenseAccountId: id })}
              groups={only(groups, inventory ? ["expense"] : ["expense", "asset", "liability"])}
              order={inventory ? "chart" : "out"}
              noneLabel={inventory ? undefined : "Pick on each bill"}
              placeholder={inventory ? "Cost of Goods Sold (added when you save)" : undefined}
              invalid={Boolean(err("expenseAccountId"))}
            />
          </Field>
        </div>
        {inventory ? (
          <Field
            label="Inventory account"
            htmlFor={`${uid}-inventory`}
            error={err("inventoryAccountId")}
            hint="Where its value sits until it sells. Usually Inventory Asset."
          >
            <AccountPicker
              id={`${uid}-inventory`}
              value={v.inventoryAccountId}
              onChange={(id) => set({ inventoryAccountId: id })}
              groups={only(groups, ["asset"])}
              placeholder="Inventory Asset (added when you save)"
              disabled={lockedType}
              invalid={Boolean(err("inventoryAccountId"))}
            />
          </Field>
        ) : null}
        <Field
          label="Preferred vendor"
          htmlFor={`${uid}-vendor`}
          optional
          error={err("preferredVendorId")}
        >
          <SelectInput
            id={`${uid}-vendor`}
            value={v.preferredVendorId}
            onChange={(e) => set({ preferredVendorId: e.target.value })}
            className="max-w-sm"
          >
            <option value="">None</option>
            {vendors.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </SelectInput>
        </Field>
      </section>

      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={pending} className={buttonClass("primary")}>
          Save item
        </button>
        <Link href={cancelHref} className={buttonClass("ghost")}>
          Cancel
        </Link>
      </div>
    </form>
  );
}
