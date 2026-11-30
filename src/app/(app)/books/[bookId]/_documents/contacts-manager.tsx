"use client";

import { Pencil, Plus } from "lucide-react";
import Link from "next/link";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { AccountPicker } from "@/components/account-picker";
import { Money } from "@/components/money";
import { Button, IconButton } from "@/components/ui/button";
import { Field, FormError, SelectInput, TextInput, inputClass } from "@/components/ui/field";
import type { AccountOptionGroup } from "@/lib/account-options";
import { TERMS_CHOICES, termsLabel } from "@/lib/documents";
import { saveContactAction } from "./actions";

export type ContactView = {
  id: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  termsDays: number | null;
  defaultAccountId: string;
  archived: boolean;
  openCount: number;
  openCents: number;
  overdueCents: number;
};

export function ContactsManager({
  bookId,
  role,
  rows,
  groups,
  defaultTermsDays,
  canEdit,
}: {
  bookId: string;
  role: "customer" | "vendor";
  rows: ContactView[];
  groups: AccountOptionGroup[];
  defaultTermsDays: number;
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const word = role === "customer" ? "customer" : "vendor";
  const docs = role === "customer" ? "invoices" : "bills";
  return (
    <div className="flex flex-col gap-6">
      {canEdit ? (
        adding ? (
          <ContactForm
            bookId={bookId}
            role={role}
            groups={groups}
            defaultTermsDays={defaultTermsDays}
            onDone={() => setAdding(false)}
          />
        ) : (
          <div>
            <Button variant="primary" onClick={() => setAdding(true)}>
              <Plus size={16} aria-hidden />
              Add a {word}
            </Button>
          </div>
        )
      ) : null}
      {rows.length === 0 ? (
        <p className="max-w-prose text-sm text-ink-muted">
          No {word}s yet. Add one here, or pick any payee on a new {docs.slice(0, -1)} and they
          become a {word}.
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-rule border-y border-rule">
          {rows.map((r) =>
            editing === r.id ? (
              <li key={r.id} className="py-4">
                <ContactForm
                  bookId={bookId}
                  role={role}
                  groups={groups}
                  defaultTermsDays={defaultTermsDays}
                  contact={r}
                  onDone={() => setEditing(null)}
                />
              </li>
            ) : (
              <li key={r.id} className="flex flex-wrap items-start gap-x-6 gap-y-1 py-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-ink">
                    {r.name}
                    {r.archived ? (
                      <span className="ml-2 rounded bg-sunken px-1.5 text-xs font-normal text-ink-muted">
                        Archived
                      </span>
                    ) : null}
                  </p>
                  <p className="text-[0.8125rem] text-ink-muted">
                    {[r.email, r.phone, termsLabel(r.termsDays ?? defaultTermsDays)]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                </div>
                <div className="text-right">
                  <Link
                    href={`/books/${bookId}/${docs}?payee=${r.id}&status=${r.openCount ? "unpaid" : "all"}`}
                    className="hover:underline"
                  >
                    {r.openCount ? (
                      <>
                        <Money cents={r.openCents} /> open
                      </>
                    ) : (
                      <span className="text-ink-muted">Nothing open</span>
                    )}
                  </Link>
                  {r.overdueCents ? (
                    <p className="text-[0.8125rem] text-negative">
                      <Money cents={r.overdueCents} /> overdue
                    </p>
                  ) : null}
                </div>
                {canEdit ? (
                  <IconButton
                    size="sm"
                    aria-label={`Edit ${r.name}`}
                    onClick={() => setEditing(r.id)}
                  >
                    <Pencil size={15} aria-hidden />
                  </IconButton>
                ) : null}
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  );
}

function ContactForm({
  bookId,
  role,
  groups,
  defaultTermsDays,
  contact,
  onDone,
}: {
  bookId: string;
  role: "customer" | "vendor";
  groups: AccountOptionGroup[];
  defaultTermsDays: number;
  contact?: ContactView;
  onDone: () => void;
}) {
  const uid = useId();
  const [pending, start] = useTransition();
  const [error, setError] = useState<{ message?: string; field?: string }>({});
  const [name, setName] = useState(contact?.name ?? "");
  const [email, setEmail] = useState(contact?.email ?? "");
  const [phone, setPhone] = useState(contact?.phone ?? "");
  const [address, setAddress] = useState(contact?.address ?? "");
  const [terms, setTerms] = useState(
    contact?.termsDays === null || contact?.termsDays === undefined
      ? ""
      : String(contact.termsDays),
  );
  const [account, setAccount] = useState(contact?.defaultAccountId ?? "");
  const save = () =>
    start(async () => {
      const r = await saveContactAction(bookId, role, contact?.id ?? null, {
        name,
        email,
        phone,
        address,
        termsDays: terms,
        defaultAccountId: account || null,
      });
      if (r.error) setError({ message: r.error, field: r.field });
      else {
        toast.success(r.success ?? "Saved.");
        onDone();
      }
    });
  return (
    <form
      className="flex flex-col gap-4 rounded-xl border border-rule p-4"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <FormError message={error.field ? undefined : error.message} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Name"
          htmlFor={`${uid}-name`}
          error={error.field === "name" ? error.message : undefined}
        >
          <TextInput
            id={`${uid}-name`}
            value={name}
            maxLength={200}
            onChange={(e) => setName(e.target.value)}
            invalid={error.field === "name"}
            autoComplete="off"
            autoFocus
          />
        </Field>
        <Field
          label="Email"
          htmlFor={`${uid}-email`}
          optional
          error={error.field === "email" ? error.message : undefined}
        >
          <TextInput
            id={`${uid}-email`}
            type="email"
            value={email}
            maxLength={200}
            onChange={(e) => setEmail(e.target.value)}
            invalid={error.field === "email"}
          />
        </Field>
        <Field label="Phone" htmlFor={`${uid}-phone`} optional>
          <TextInput
            id={`${uid}-phone`}
            type="tel"
            value={phone}
            maxLength={50}
            onChange={(e) => setPhone(e.target.value)}
          />
        </Field>
        <Field label="Terms" htmlFor={`${uid}-terms`}>
          <SelectInput id={`${uid}-terms`} value={terms} onChange={(e) => setTerms(e.target.value)}>
            <option value="">The book&apos;s default ({termsLabel(defaultTermsDays)})</option>
            {TERMS_CHOICES.map((d) => (
              <option key={d} value={d}>
                {termsLabel(d)}
              </option>
            ))}
          </SelectInput>
        </Field>
        <Field label="Address" htmlFor={`${uid}-address`} optional>
          <textarea
            id={`${uid}-address`}
            value={address}
            maxLength={500}
            rows={3}
            onChange={(e) => setAddress(e.target.value)}
            className={`${inputClass} h-auto py-2`}
          />
        </Field>
        <Field
          label={role === "customer" ? "Usual income account" : "Usual expense account"}
          htmlFor={`${uid}-account`}
          optional
          hint={`Filled in on new ${role === "customer" ? "invoice" : "bill"} lines.`}
        >
          <AccountPicker
            id={`${uid}-account`}
            label={role === "customer" ? "Usual income account" : "Usual expense account"}
            value={account}
            onChange={setAccount}
            groups={groups}
            noneLabel="None"
          />
        </Field>
      </div>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" pending={pending} pendingLabel="Saving">
          {contact ? "Save" : `Add ${role}`}
        </Button>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
