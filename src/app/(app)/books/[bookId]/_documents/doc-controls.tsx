"use client";

import { useActionState, useEffect, useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button, buttonClass } from "@/components/ui/button";
import { Field, FormError, SelectInput, TextInput } from "@/components/ui/field";
import { todayIso } from "@/lib/dates";
import type { DocKind } from "@/lib/documents";
import { formatCents } from "@/lib/money";
import type { ActionState } from "@/server/action-state";
import {
  deleteDraftAction,
  recordPaymentAction,
  voidDocumentAction,
  voidPaymentAction,
} from "./actions";

const plain = (cents: number) => formatCents(cents, { showSymbol: false });

/** Record a payment on this document (money received for an invoice, paid for a bill). */
export function PaymentForm({
  bookId,
  kind,
  documentId,
  payeeId,
  balanceCents,
  minDate,
  accounts,
}: {
  bookId: string;
  kind: DocKind;
  documentId: string;
  payeeId: string;
  balanceCents: number;
  minDate: string;
  accounts: { id: string; name: string }[];
}) {
  const uid = useId();
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    recordPaymentAction.bind(null, bookId),
    {},
  );
  const [date, setDate] = useState("");
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [amount, setAmount] = useState(plain(balanceCents));
  const [reference, setReference] = useState("");
  useEffect(() => {
    const t = todayIso();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the server can't know the viewer's time zone
    setDate((d) => d || (t < minDate ? minDate : t));
  }, [minDate]);
  useEffect(() => {
    if (state.success) toast.success(state.success);
  }, [state]);
  const payload = JSON.stringify({
    kind: kind === "invoice" ? "received" : "made",
    payeeId,
    paymentDate: date,
    accountId,
    reference,
    applications: [{ documentId, amount }],
  });
  return (
    <form action={formAction} className="flex flex-col gap-4" noValidate>
      <input type="hidden" name="payload" value={payload} />
      <FormError message={state.error} />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Date" htmlFor={`${uid}-date`}>
          <TextInput
            id={`${uid}-date`}
            type="date"
            value={date}
            min={minDate}
            onChange={(e) => setDate(e.target.value)}
            className="tabular"
          />
        </Field>
        <Field label="Amount" htmlFor={`${uid}-amount`}>
          <TextInput
            id={`${uid}-amount`}
            value={amount}
            inputMode="decimal"
            onChange={(e) => setAmount(e.target.value)}
            className="tabular text-right"
          />
        </Field>
        <Field label={kind === "invoice" ? "Deposited to" : "Paid from"} htmlFor={`${uid}-account`}>
          <SelectInput
            id={`${uid}-account`}
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
          >
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </SelectInput>
        </Field>
        <Field label="Reference" htmlFor={`${uid}-ref`} optional>
          <TextInput
            id={`${uid}-ref`}
            value={reference}
            maxLength={100}
            placeholder="Check number"
            onChange={(e) => setReference(e.target.value)}
            autoComplete="off"
          />
        </Field>
      </div>
      <div>
        <Button type="submit" variant="primary" pending={pending} pendingLabel="Recording">
          Record payment
        </Button>
      </div>
      <p className="max-w-prose text-[0.8125rem] text-ink-muted">
        Payments that come through a connected bank are easier to record from For review: the
        deposit or withdrawal is offered as a payment of this {kind}, so it&apos;s counted once. If
        you record it here first, the bank transaction is offered as already recorded.
      </p>
    </form>
  );
}

/** Void a posted invoice or bill: reverses its entry on a date you pick. */
export function VoidForm({
  bookId,
  documentId,
  label,
  minDate,
  reconciledNote,
  movesStock,
}: {
  bookId: string;
  documentId: string;
  label: string;
  minDate: string;
  reconciledNote?: string;
  /** It moved inventory: voided on its own date, as if it never happened. */
  movesStock?: boolean;
}) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    voidDocumentAction.bind(null, bookId, documentId),
    {},
  );
  useEffect(() => {
    if (state.success) toast.success(state.success);
  }, [state]);
  if (!open) {
    return (
      <Button variant="danger" onClick={() => setOpen(true)}>
        Void {label}
      </Button>
    );
  }
  return (
    <form
      action={formAction}
      className="flex max-w-xl flex-col gap-3 rounded-xl border border-rule p-4"
    >
      <FormError message={state.error} />
      {movesStock ? (
        <>
          <input type="hidden" name="voidDate" value={minDate} />
          <p className="text-sm text-ink">
            This {label} moved inventory, so voiding reverses it on its own date, as if it never
            happened: its stock comes out of the stock ledger, and later sales are recosted. It
            stays on the list, marked void.
          </p>
        </>
      ) : (
        <>
          <p className="text-sm text-ink">
            Voiding posts a reversal of its entry, so it stops counting from that date. It stays on
            the list, marked void.
          </p>
          <Field label="Void as of" htmlFor={`${uid}-date`}>
            <TextInput
              id={`${uid}-date`}
              name="voidDate"
              type="date"
              defaultValue={minDate}
              min={minDate}
              className="tabular max-w-[12rem]"
            />
          </Field>
        </>
      )}
      {reconciledNote ? (
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            name="confirmReconciled"
            className="mt-0.5 size-4 accent-[var(--signal)]"
          />
          <span>{reconciledNote} Void it anyway.</span>
        </label>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" variant="danger" pending={pending} pendingLabel="Voiding">
          Void {label}
        </Button>
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Keep it
        </Button>
      </div>
    </form>
  );
}

export function VoidPaymentButton({ bookId, paymentId }: { bookId: string; paymentId: string }) {
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [needsTick, setNeedsTick] = useState<string>();
  const run = (confirmReconciled: boolean) =>
    start(async () => {
      const r = await voidPaymentAction(bookId, paymentId, confirmReconciled);
      if (r.error && r.field === "confirmReconciled") setNeedsTick(r.error);
      else if (r.error) toast.error(r.error);
      else {
        toast.success(r.success ?? "Voided.");
        setConfirming(false);
      }
    });
  if (needsTick) {
    return (
      <span className="flex flex-wrap items-center gap-2 text-[0.8125rem]">
        <span className="text-ink-muted">{needsTick}</span>
        <Button size="sm" variant="danger" pending={pending} onClick={() => run(true)}>
          Void anyway
        </Button>
      </span>
    );
  }
  return confirming ? (
    <span className="flex items-center gap-1">
      <Button
        size="sm"
        variant="danger"
        pending={pending}
        pendingLabel="Voiding"
        onClick={() => run(false)}
      >
        Void payment
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
        Keep
      </Button>
    </span>
  ) : (
    <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
      Void
    </Button>
  );
}

export function DeleteDraftButton({
  bookId,
  kind,
  documentId,
}: {
  bookId: string;
  kind: DocKind;
  documentId: string;
}) {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      className={buttonClass("danger")}
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = await deleteDraftAction(bookId, kind, documentId);
          if (r?.error) toast.error(r.error);
        })
      }
    >
      Delete draft
    </button>
  );
}
