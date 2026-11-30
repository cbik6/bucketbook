"use client";

import { Archive, ArchiveRestore, Pencil, Plus } from "lucide-react";
import Link from "next/link";
import { useId, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/ui/button";
import { FormError, SelectInput, TextInput } from "@/components/ui/field";
import { CLASS_NAME_MAX, classAndDescendants } from "@/lib/classes";
import { formatDay } from "@/lib/dates";
import type { ClassRow } from "@/server/classes/service";
import {
  type ClassResult,
  createClassAction,
  mergeClassesAction,
  updateClassAction,
} from "./actions";

/** The Classes page: add, rename, nest, merge and archive classes. */
export function ClassesManager({
  bookId,
  classes,
  canEdit,
}: {
  bookId: string;
  classes: ClassRow[];
  canEdit: boolean;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const active = classes.filter((c) => !c.archived);
  const archived = classes.filter((c) => c.archived);
  return (
    <div className="flex flex-col gap-6">
      {canEdit ? <AddClass bookId={bookId} classes={active} /> : null}
      {classes.length === 0 ? (
        <p className="max-w-prose text-sm text-ink-muted">
          No classes yet. Add one for each property, location or line of business you want to report
          on separately. Put a class under another to group them, like each unit under its building.
        </p>
      ) : (
        <>
          <ClassList
            label="Classes"
            rows={active}
            all={classes}
            bookId={bookId}
            canEdit={canEdit}
            editing={editing}
            setEditing={setEditing}
          />
          {archived.length ? (
            <details className="group">
              <summary className="cursor-pointer text-sm font-medium text-ink-muted">
                Archived ({archived.length})
              </summary>
              <div className="mt-3">
                <ClassList
                  label="Archived classes"
                  rows={archived}
                  all={classes}
                  bookId={bookId}
                  canEdit={canEdit}
                  editing={editing}
                  setEditing={setEditing}
                />
              </div>
            </details>
          ) : null}
        </>
      )}
    </div>
  );
}

function useAction() {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string>();
  const runAction = (fn: () => Promise<ClassResult>, onOk?: () => void) =>
    start(async () => {
      const r = await fn();
      if (r.ok) {
        setError(undefined);
        if (r.message) toast.success(r.message);
        onOk?.();
      } else setError(r.error);
    });
  return { pending, error, runAction };
}

/** A parent class list: classes in tree order, indented. */
function ParentOptions({ rows }: { rows: ClassRow[] }) {
  return (
    <>
      {rows.map((c) => (
        <option key={c.id} value={c.id}>
          {"  ".repeat(c.depth)}
          {c.name}
        </option>
      ))}
    </>
  );
}

function AddClass({ bookId, classes }: { bookId: string; classes: ClassRow[] }) {
  const uid = useId();
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const { pending, error, runAction } = useAction();
  return (
    <form
      className="flex flex-col gap-2 rounded-xl border border-rule p-4"
      onSubmit={(e) => {
        e.preventDefault();
        runAction(
          () => createClassAction(bookId, { name, parentClassId: parent || null }),
          () => setName(""),
        );
      }}
    >
      <h2 className="text-sm font-semibold text-ink">Add a class</h2>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <label className="flex flex-col gap-1.5 text-[0.8125rem] font-medium text-ink">
          Name
          <TextInput
            id={`${uid}-name`}
            value={name}
            maxLength={CLASS_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            placeholder="For example 12 Maple St"
            autoComplete="off"
          />
        </label>
        <label className="flex flex-col gap-1.5 text-[0.8125rem] font-medium text-ink">
          <span>
            Inside <span className="font-normal text-ink-muted">(optional)</span>
          </span>
          <SelectInput
            id={`${uid}-parent`}
            value={parent}
            onChange={(e) => setParent(e.target.value)}
          >
            <option value="">No parent class</option>
            <ParentOptions rows={classes} />
          </SelectInput>
        </label>
        <Button type="submit" variant="primary" pending={pending} pendingLabel="Adding">
          <Plus size={16} aria-hidden />
          Add class
        </Button>
      </div>
      {error ? <FormError message={error} /> : null}
    </form>
  );
}

type ListProps = {
  label: string;
  rows: ClassRow[];
  all: ClassRow[];
  bookId: string;
  canEdit: boolean;
  editing: string | null;
  setEditing: (id: string | null) => void;
};

function ClassList({ label, rows, ...p }: ListProps) {
  if (rows.length === 0) return null;
  return (
    <ul aria-label={label} className="flex flex-col border-t border-rule">
      {rows.map((row) => (
        <ClassItem key={row.id} row={row} {...p} />
      ))}
    </ul>
  );
}

function ClassItem({
  row,
  all,
  bookId,
  canEdit,
  editing,
  setEditing,
}: Omit<ListProps, "label" | "rows"> & { row: ClassRow }) {
  const open = editing === row.id;
  const base = `/books/${bookId}`;
  const ledgerHref = `${base}/ledger?${new URLSearchParams({ range: "all", class: row.id })}`;
  const plHref = `${base}/reports/profit-loss?${new URLSearchParams({ range: "ytd", class: row.id })}`;
  return (
    <li className="border-b border-rule py-3">
      <div
        className="flex items-center gap-4"
        style={{ paddingLeft: `${row.archived ? 0 : row.depth * 1.25}rem` }}
      >
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-ink">{row.archived ? row.label : row.name}</p>
          <p className="flex flex-wrap gap-x-2 text-[0.8125rem] text-ink-muted">
            {row.entryCount ? (
              <Link href={ledgerHref} className="text-signal-ink underline underline-offset-2">
                {row.lineCount === 1 ? "1 line" : `${row.lineCount} lines`}
                {row.entryCount !== row.lineCount
                  ? ` in ${row.entryCount === 1 ? "1 entry" : `${row.entryCount} entries`}`
                  : ""}
              </Link>
            ) : (
              <span>Not used yet</span>
            )}
            {row.lastUsed ? <span>Last {formatDay(row.lastUsed)}</span> : null}
            {row.ruleCount ? (
              <span>{row.ruleCount === 1 ? "Set by 1 rule" : `Set by ${row.ruleCount} rules`}</span>
            ) : null}
            <Link href={plHref} className="text-signal-ink underline underline-offset-2">
              Profit and Loss
            </Link>
          </p>
        </div>
        {canEdit ? (
          <IconButton
            size="sm"
            aria-label={`Edit ${row.name}`}
            aria-expanded={open}
            title="Rename, move, merge or archive"
            onClick={() => setEditing(open ? null : row.id)}
          >
            <Pencil size={15} aria-hidden />
          </IconButton>
        ) : null}
      </div>
      {open ? (
        <ClassEditor row={row} bookId={bookId} all={all} onClose={() => setEditing(null)} />
      ) : null}
    </li>
  );
}

function ClassEditor({
  row,
  bookId,
  all,
  onClose,
}: {
  row: ClassRow;
  bookId: string;
  all: ClassRow[];
  onClose: () => void;
}) {
  const uid = useId();
  const [name, setName] = useState(row.name);
  const [parent, setParent] = useState(row.parentClassId ?? "");
  const [into, setInto] = useState("");
  const { pending, error, runAction } = useAction();
  // A class can't go inside itself or its own sub-classes.
  const inside = new Set(classAndDescendants(all, row.id));
  const parents = all.filter((c) => !c.archived && !inside.has(c.id));
  const others = all.filter((c) => !inside.has(c.id));
  const intoRow = others.find((c) => c.id === into);
  return (
    <div className="mt-3 flex flex-col gap-4 rounded-xl border border-rule bg-surface p-4">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          runAction(
            () => updateClassAction(bookId, row.id, { name, parentClassId: parent || null }),
            onClose,
          );
        }}
      >
        <label className="flex min-w-[12rem] flex-1 flex-col gap-1.5 text-[0.8125rem] font-medium text-ink">
          Name
          <TextInput
            id={`${uid}-rename`}
            value={name}
            maxLength={CLASS_NAME_MAX}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
          />
        </label>
        <label className="flex min-w-[12rem] flex-1 flex-col gap-1.5 text-[0.8125rem] font-medium text-ink">
          Inside
          <SelectInput
            id={`${uid}-parent`}
            value={parent}
            onChange={(e) => setParent(e.target.value)}
          >
            <option value="">No parent class</option>
            <ParentOptions rows={parents} />
          </SelectInput>
        </label>
        <Button type="submit" variant="secondary" pending={pending} pendingLabel="Saving">
          Save
        </Button>
      </form>

      {others.length ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!into) return;
            runAction(() => mergeClassesAction(bookId, row.id, into), onClose);
          }}
        >
          <label className="flex min-w-[14rem] flex-1 flex-col gap-1.5 text-[0.8125rem] font-medium text-ink">
            Merge into another class
            <SelectInput id={`${uid}-merge`} value={into} onChange={(e) => setInto(e.target.value)}>
              <option value="">Choose a class</option>
              {others.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                  {c.archived ? " (archived)" : ""}
                </option>
              ))}
            </SelectInput>
          </label>
          <Button type="submit" variant="secondary" disabled={!into} pending={pending}>
            Merge
          </Button>
          {intoRow ? (
            <p className="basis-full text-[0.8125rem] text-ink-muted">
              Every line in {row.name}, in every version of its entries, moves to {intoRow.name},
              along with its sub-classes and rules. {row.name} is then removed. This changes past
              reports by class.
            </p>
          ) : null}
        </form>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t border-rule pt-3">
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            runAction(() => updateClassAction(bookId, row.id, { archived: !row.archived }), onClose)
          }
        >
          {row.archived ? (
            <>
              <ArchiveRestore size={14} aria-hidden />
              Restore
            </>
          ) : (
            <>
              <Archive size={14} aria-hidden />
              Archive
            </>
          )}
        </Button>
        <span className="text-[0.8125rem] text-ink-muted">
          {row.archived
            ? "Archived classes can't be picked for new lines."
            : "Archiving hides it from the class lists; lines that have it keep it."}
        </span>
        <Button size="sm" variant="ghost" onClick={onClose} className="ml-auto">
          Close
        </Button>
      </div>
      {error ? <FormError message={error} /> : null}
    </div>
  );
}
