"use client";

import { Plus, X } from "lucide-react";
import Link from "next/link";
import { useActionState, useEffect, useId, useMemo, useState } from "react";
import { AccountPicker } from "@/components/account-picker";
import { ClassPicker } from "@/components/class-picker";
import { ItemPicker } from "@/components/item-picker";
import { Button, IconButton, buttonClass } from "@/components/ui/button";
import { Field, FormError, SelectInput, TextInput, inputClass } from "@/components/ui/field";
import type { AccountOptionGroup } from "@/lib/account-options";
import { todayIso } from "@/lib/dates";
import {
  DOC_LABELS,
  type DocKind,
  type DraftDocLine,
  TERMS_CHOICES,
  addDays,
  parseDocLines,
  termsLabel,
} from "@/lib/documents";
import { formatDay } from "@/lib/dates";
import { formatCents } from "@/lib/money";
import type { ActionState } from "@/server/action-state";
import type { ItemChoice } from "@/server/inventory/service";
import type { ClassSetup } from "@/server/ledger/page-data";

export type PartyChoice = {
  id: string;
  name: string;
  flagged: boolean;
  termsDays: number | null;
  defaultAccountId: string | null;
  archived: boolean;
};

type Line = DraftDocLine & { key: number };

let nextKey = 1;
const blank = (accountId = ""): Line => ({
  key: nextKey++,
  description: "",
  quantity: "1",
  unitPrice: "",
  accountId,
  classId: "",
  itemId: "",
});

/** Nothing typed yet (an account alone, filled in for you, doesn't count). */
const isEmpty = (l: DraftDocLine) => !l.description.trim() && !l.unitPrice.trim() && !l.itemId;

const priceText = (cents: number | null) =>
  cents === null ? "" : formatCents(cents, { showSymbol: false }).replace(/,/g, "");

/** Keeps one empty line at the end, so there's always somewhere to type. */
function withSpare(ls: Line[], accountId: string): Line[] {
  const last = ls[ls.length - 1];
  return last && isEmpty(last) ? ls : [...ls, blank(accountId)];
}

export type DocFormInitial = {
  payeeId: string;
  number: string;
  issueDate: string;
  termsDays: number | null;
  dueDate: string;
  memo: string;
  lines: DraftDocLine[];
};

export function DocForm({
  kind,
  action,
  parties,
  groups,
  accountIds,
  initial,
  defaultTermsDays,
  nextNumber,
  posted,
  reconciledNote,
  cancelHref,
  partiesHref,
  classes,
  items = [],
}: {
  kind: DocKind;
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  parties: PartyChoice[];
  groups: AccountOptionGroup[];
  /** Accounts that can be a line's default (income for invoices, expenses for bills). */
  accountIds: string[];
  initial?: DocFormInitial;
  defaultTermsDays: number;
  nextNumber: string;
  /** Already posted: saving makes a new version of its entry. */
  posted: boolean;
  reconciledNote?: string;
  cancelHref: string;
  partiesHref: string;
  /** The book's classes, when it tracks them: each line gets a Class picker. */
  classes?: ClassSetup | null;
  /** The book's items, when it has any: each line gets an Item picker. */
  items?: ItemChoice[];
}) {
  const uid = useId();
  const labels = DOC_LABELS[kind];
  const [state, formAction, pending] = useActionState(action, {});
  const [payeeId, setPayeeId] = useState(initial?.payeeId ?? "");
  const [number, setNumber] = useState(initial?.number ?? "");
  const [issueDate, setIssueDate] = useState(initial?.issueDate ?? "");
  const [termsDays, setTermsDays] = useState<number | null>(
    initial ? initial.termsDays : defaultTermsDays,
  );
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [memo, setMemo] = useState(initial?.memo ?? "");
  const [confirmReconciled, setConfirmReconciled] = useState(false);
  const party = parties.find((p) => p.id === payeeId);
  const defaultAccount =
    party?.defaultAccountId && accountIds.includes(party.defaultAccountId)
      ? party.defaultAccountId
      : "";
  const [lines, setLines] = useState<Line[]>(() =>
    withSpare(
      (initial?.lines ?? []).map((l) => ({ ...l, key: nextKey++ })),
      "",
    ),
  );

  // A new document is dated today in the viewer's own time zone.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the server can't know the viewer's time zone
    if (!initial) setIssueDate((d) => d || todayIso());
  }, [initial]);

  const parsed = useMemo(() => parseDocLines(lines.filter((l) => !isEmpty(l))), [lines]);
  const due = termsDays === null ? dueDate : issueDate ? addDays(issueDate, termsDays) : "";

  const choosePayee = (id: string) => {
    setPayeeId(id);
    const p = parties.find((x) => x.id === id);
    if (!p) return;
    if (!initial && p.termsDays !== null) setTermsDays(p.termsDays);
    const acct = p.defaultAccountId && accountIds.includes(p.defaultAccountId);
    if (acct) {
      setLines((ls) => ls.map((l) => (l.accountId ? l : { ...l, accountId: p.defaultAccountId! })));
    }
  };

  const update = (key: number, patch: Partial<DraftDocLine>) =>
    setLines((ls) =>
      withSpare(
        ls.map((l) => (l.key === key ? { ...l, ...patch } : l)),
        defaultAccount,
      ),
    );

  /** Picking an item fills in the line: its description, price and account. */
  const pickItem = (key: number, itemId: string) => {
    const item = items.find((x) => x.id === itemId);
    if (!item) {
      update(key, { itemId: "" });
      return;
    }
    const price = kind === "invoice" ? item.salePriceCents : item.purchaseCostCents;
    const account =
      kind === "invoice"
        ? item.incomeAccountId
        : item.type === "inventory"
          ? item.inventoryAccountId
          : item.expenseAccountId;
    setLines((ls) =>
      withSpare(
        ls.map((l) =>
          l.key === key
            ? {
                ...l,
                itemId,
                description: item.description || item.name,
                unitPrice: price === null ? l.unitPrice : priceText(price),
                accountId: account || l.accountId,
                quantity: l.quantity || "1",
              }
            : l,
        ),
        defaultAccount,
      ),
    );
  };
  const stockLine = (l: DraftDocLine) =>
    kind === "bill" && items.find((x) => x.id === l.itemId)?.type === "inventory";

  const remove = (key: number) =>
    setLines((ls) =>
      withSpare(
        ls.filter((l) => l.key !== key),
        defaultAccount,
      ),
    );

  const payload = JSON.stringify({
    payeeId,
    number,
    issueDate,
    termsDays,
    dueDate: due,
    memo,
    confirmReconciled,
    lines: lines
      .filter((l) => !isEmpty(l))
      // A line's class is kept even when the book has stopped tracking classes.
      .map(({ description, quantity, unitPrice, accountId, classId, itemId }) => ({
        description,
        quantity,
        unitPrice,
        accountId,
        classId: classId ?? "",
        itemId: itemId ?? "",
      })),
  });

  const flagged = parties.filter((p) => p.flagged && (!p.archived || p.id === payeeId));
  const others = parties.filter((p) => !p.flagged && (!p.archived || p.id === payeeId));

  return (
    <form action={formAction} className="flex flex-col gap-6" noValidate>
      <input type="hidden" name="payload" value={payload} />
      <FormError message={state.error} />
      {reconciledNote ? (
        <label className="flex items-start gap-2 rounded-xl border border-rule bg-sunken px-4 py-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-[var(--signal)]"
            checked={confirmReconciled}
            onChange={(e) => setConfirmReconciled(e.target.checked)}
          />
          <span>
            {reconciledNote} I understand that saving changes a balance that already matched the
            bank.
          </span>
        </label>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <Field
          label={labels.party}
          htmlFor={`${uid}-payee`}
          error={state.field === "payeeId" ? state.error : undefined}
          hint={
            <>
              Someone new?{" "}
              <Link href={partiesHref} className="text-signal-ink underline underline-offset-2">
                Add them on {kind === "invoice" ? "Customers" : "Vendors"}
              </Link>
              .
            </>
          }
        >
          <SelectInput
            id={`${uid}-payee`}
            value={payeeId}
            onChange={(e) => choosePayee(e.target.value)}
            invalid={state.field === "payeeId"}
          >
            <option value="">Choose a {labels.party.toLowerCase()}</option>
            {flagged.length ? (
              <optgroup label={kind === "invoice" ? "Customers" : "Vendors"}>
                {flagged.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
            {others.length ? (
              <optgroup label="Other payees">
                {others.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            ) : null}
          </SelectInput>
        </Field>
        <Field
          label={kind === "invoice" ? "Invoice number" : "Bill number"}
          htmlFor={`${uid}-number`}
          optional={!posted}
          error={state.field === "number" ? state.error : undefined}
          hint={
            posted
              ? undefined
              : kind === "invoice"
                ? `Leave blank for ${nextNumber}.`
                : `The vendor's number, or leave blank for ${nextNumber}.`
          }
        >
          <TextInput
            id={`${uid}-number`}
            value={number}
            maxLength={40}
            placeholder={nextNumber}
            onChange={(e) => setNumber(e.target.value)}
            invalid={state.field === "number"}
            autoComplete="off"
          />
        </Field>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field
          label={kind === "invoice" ? "Invoice date" : "Bill date"}
          htmlFor={`${uid}-date`}
          error={state.field === "issueDate" ? state.error : undefined}
        >
          <TextInput
            id={`${uid}-date`}
            type="date"
            value={issueDate}
            onChange={(e) => setIssueDate(e.target.value)}
            className="tabular"
            invalid={state.field === "issueDate"}
            required
          />
        </Field>
        <Field label="Terms" htmlFor={`${uid}-terms`}>
          <SelectInput
            id={`${uid}-terms`}
            value={termsDays === null ? "custom" : String(termsDays)}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "custom") {
                setDueDate(due);
                setTermsDays(null);
              } else setTermsDays(Number(v));
            }}
          >
            {[...new Set([...TERMS_CHOICES, ...(termsDays === null ? [] : [termsDays])])]
              .sort((a, b) => a - b)
              .map((d) => (
                <option key={d} value={d}>
                  {termsLabel(d)}
                </option>
              ))}
            <option value="custom">Pick a due date</option>
          </SelectInput>
        </Field>
        <Field
          label="Due date"
          htmlFor={`${uid}-due`}
          error={state.field === "dueDate" ? state.error : undefined}
          hint={termsDays !== null && due ? formatDay(due) : undefined}
        >
          {termsDays === null ? (
            <TextInput
              id={`${uid}-due`}
              type="date"
              value={dueDate}
              min={issueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className="tabular"
              invalid={state.field === "dueDate"}
            />
          ) : (
            <TextInput id={`${uid}-due`} type="date" value={due} readOnly disabled />
          )}
        </Field>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-2 text-[0.8125rem] font-medium text-ink">Lines</legend>
        {state.field === "lines" && state.error ? (
          <p className="text-[0.8125rem] text-negative" role="alert">
            {state.error}
          </p>
        ) : null}
        <div className="hidden grid-cols-[minmax(0,2fr)_5rem_7rem_minmax(0,1.4fr)_7rem_2.25rem] gap-2 px-0.5 text-xs text-ink-muted lg:grid">
          <span>{items.length ? "Item and description" : "Description"}</span>
          <span className="text-right">Qty</span>
          <span className="text-right">Price</span>
          <span>{kind === "invoice" ? "Income account" : "Expense account"}</span>
          <span className="text-right">Amount</span>
          <span />
        </div>
        <ol className="flex flex-col gap-3 lg:gap-2">
          {lines.map((l, i) => {
            const amount = parseDocLines([l]).parsed[0]?.amountCents;
            const n = i + 1;
            return (
              <li
                key={l.key}
                className="grid grid-cols-2 gap-2 rounded-xl border border-rule p-3 lg:grid-cols-[minmax(0,2fr)_5rem_7rem_minmax(0,1.4fr)_7rem_2.25rem] lg:items-center lg:rounded-none lg:border-0 lg:p-0"
              >
                <div className="col-span-2 flex flex-col gap-2 lg:col-span-1">
                  {items.length ? (
                    <ItemPicker
                      label={`Line ${n} item`}
                      value={l.itemId ?? ""}
                      onChange={(v) => pickItem(l.key, v)}
                      options={items}
                    />
                  ) : null}
                  <input
                    aria-label={`Line ${n} description`}
                    className={inputClass}
                    value={l.description}
                    maxLength={500}
                    placeholder="What it's for"
                    onChange={(e) => update(l.key, { description: e.target.value })}
                  />
                </div>
                <input
                  aria-label={`Line ${n} quantity`}
                  className={`${inputClass} tabular text-right`}
                  value={l.quantity}
                  inputMode="decimal"
                  onChange={(e) => update(l.key, { quantity: e.target.value })}
                />
                <input
                  aria-label={`Line ${n} price`}
                  className={`${inputClass} tabular text-right`}
                  value={l.unitPrice}
                  inputMode="decimal"
                  placeholder="0.00"
                  onChange={(e) => update(l.key, { unitPrice: e.target.value })}
                />
                <div className="col-span-2 flex flex-col gap-2 lg:col-span-1">
                  <AccountPicker
                    label={`Line ${n} account`}
                    value={l.accountId}
                    onChange={(v) => update(l.key, { accountId: v })}
                    groups={groups}
                    order={kind === "invoice" ? "in" : "out"}
                    // Stock bought on a bill always goes to the item's inventory account.
                    disabled={stockLine(l)}
                  />
                  {classes ? (
                    <ClassPicker
                      label={`Line ${n} class`}
                      value={l.classId ?? ""}
                      onChange={(v) => update(l.key, { classId: v })}
                      options={classes.options}
                      warn={classes.warnUnclassified && !l.classId && Boolean(l.unitPrice.trim())}
                    />
                  ) : null}
                </div>
                <span className="tabular self-center text-right text-sm">
                  {amount === undefined ? "" : formatCents(amount)}
                </span>
                <IconButton
                  aria-label={`Remove line ${n}`}
                  size="sm"
                  onClick={() => remove(l.key)}
                  className="justify-self-end"
                >
                  <X size={15} aria-hidden />
                </IconButton>
              </li>
            );
          })}
        </ol>
        <div className="flex items-center justify-between gap-3 pt-1">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setLines((ls) => [...ls, blank(defaultAccount)])}
          >
            <Plus size={15} aria-hidden />
            Add a line
          </Button>
          <p className="text-sm">
            <span className="text-ink-muted">Total </span>
            <span className="tabular text-base font-semibold">
              {formatCents(parsed.totalCents)}
            </span>
          </p>
        </div>
      </fieldset>

      <Field
        label={kind === "invoice" ? "Message on the invoice" : "Memo"}
        htmlFor={`${uid}-memo`}
        optional
      >
        <textarea
          id={`${uid}-memo`}
          value={memo}
          maxLength={1000}
          rows={2}
          onChange={(e) => setMemo(e.target.value)}
          className={`${inputClass} h-auto py-2`}
        />
      </Field>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          name="intent"
          value="issue"
          disabled={pending}
          className={buttonClass("primary")}
        >
          {posted ? "Save changes" : kind === "invoice" ? "Issue invoice" : "Enter bill"}
        </button>
        {posted ? null : (
          <button
            type="submit"
            name="intent"
            value="draft"
            disabled={pending}
            className={buttonClass("secondary")}
          >
            Save as draft
          </button>
        )}
        <Link href={cancelHref} className={buttonClass("ghost")}>
          Cancel
        </Link>
      </div>
      <p className="max-w-prose text-[0.8125rem] text-ink-muted">
        {posted
          ? `Saving records a new version of this ${labels.one.toLowerCase()}'s journal entry. The old version stays in its history.`
          : kind === "invoice"
            ? "Issuing posts it: Accounts Receivable goes up by the total, and each line's income account by its amount. Inventory items also move their cost from Inventory Asset to Cost of Goods Sold. A draft posts nothing."
            : "Entering posts it: each line's expense goes up by its amount (inventory items go to Inventory Asset and count as stock), and Accounts Payable by the total. A draft posts nothing."}
      </p>
    </form>
  );
}
