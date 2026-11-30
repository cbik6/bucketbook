"use client";

import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronDown, Search, Wand2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { ClassOption } from "@/lib/classes";

type Item = {
  /** A class id, or "" for no class. */
  value: string;
  label: string;
  name: string;
  depth: number;
  disabled: boolean;
  hint?: "rule";
};

const NONE = "No class";

/**
 * A searchable class list, in the same style as the account list: sub-classes
 * indented under their parents, "No class" first. Archived classes only
 * appear when a line already has one, and can't be picked again.
 */
export function ClassPicker({
  id,
  label,
  value,
  onChange,
  options,
  suggested,
  disabled,
  warn,
  size = "regular",
}: {
  id?: string;
  /** The accessible name, when no <label> points at `id`. */
  label?: string;
  value: string;
  onChange: (value: string) => void;
  options: ClassOption[];
  /** A class a rule suggests, shown with a rule mark. */
  suggested?: string | null;
  disabled?: boolean;
  /** Draws attention to a line that should have a class and doesn't. */
  warn?: boolean;
  size?: "regular" | "row";
}) {
  const [query, setQuery] = useState("");
  const items = useMemo<Item[]>(
    () => [
      { value: "", label: NONE, name: NONE, depth: 0, disabled: false },
      ...options.map((o) => ({
        value: o.id,
        label: o.label,
        name: o.name,
        depth: o.depth,
        disabled: o.disabled && o.id !== value,
        hint: suggested === o.id ? ("rule" as const) : undefined,
      })),
    ],
    [options, value, suggested],
  );
  const selected = items.find((i) => i.value === value) ?? items[0]!;
  const searching = query.trim().length > 0;

  return (
    <Combobox.Root
      items={items}
      value={selected}
      onValueChange={(item) => {
        if (item) onChange((item as Item).value);
      }}
      onInputValueChange={setQuery}
      itemToStringLabel={(item: Item) => item.label}
      isItemEqualToValue={(a: Item, b: Item) => a.value === b.value}
      filter={(item: Item, q: string) => {
        const needle = q.trim().toLowerCase();
        if (!needle) return true;
        return item.label.toLowerCase().includes(needle);
      }}
      disabled={disabled}
    >
      <Combobox.Trigger
        id={id}
        aria-label={label}
        className={`flex w-full min-w-0 items-center gap-2 rounded-lg border bg-surface px-3 text-left text-sm text-ink transition-colors duration-150 hover:border-rule-strong disabled:cursor-not-allowed disabled:opacity-60 data-[popup-open]:border-[var(--focus)] ${
          size === "row" ? "h-10 lg:h-9 lg:text-[0.8125rem]" : "h-10"
        } ${warn ? "border-dashed border-field-border" : "border-rule-strong/70"}`}
      >
        <span className={`min-w-0 flex-1 truncate ${selected.value ? "" : "text-ink-muted"}`}>
          {selected.value ? selected.label : NONE}
        </span>
        <ChevronDown size={15} aria-hidden className="shrink-0 text-ink-muted" />
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={4} align="start" className="z-50 outline-none">
          <Combobox.Popup className="flex max-h-[min(22rem,var(--available-height))] w-[max(var(--anchor-width),15rem)] max-w-[calc(100vw-2rem)] origin-[var(--transform-origin)] flex-col overflow-hidden rounded-xl border border-rule bg-surface shadow-[var(--shadow-float)] outline-none transition-[scale,opacity] duration-150 ease-out data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0">
            <div className="relative border-b border-rule p-2">
              <Search
                size={15}
                aria-hidden
                className="pointer-events-none absolute left-4.5 top-1/2 -translate-y-1/2 text-ink-faint"
              />
              <Combobox.Input
                aria-label="Search classes"
                placeholder="Search classes"
                className="h-9 w-full rounded-md border border-rule bg-paper pl-8 pr-2 text-sm text-ink outline-none placeholder:text-ink-faint focus:border-[var(--focus)]"
              />
            </div>
            <Combobox.Empty className="px-3 py-4 text-sm text-ink-muted empty:hidden">
              No class matches.
            </Combobox.Empty>
            <Combobox.List className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5 empty:hidden">
              {(item: Item) => (
                <Combobox.Item
                  key={item.value || "none"}
                  value={item}
                  disabled={item.disabled}
                  style={{ paddingLeft: `${0.625 + (searching ? 0 : item.depth) * 0.875}rem` }}
                  className="flex min-h-9 cursor-default select-none items-center gap-2 rounded-md pr-2.5 text-sm text-ink outline-none data-[disabled]:text-ink-faint data-[highlighted]:bg-sunken"
                >
                  <span className={`min-w-0 flex-1 truncate ${item.value ? "" : "text-ink-muted"}`}>
                    {searching ? item.label : item.name}
                  </span>
                  {item.hint === "rule" ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-ink-muted">
                      <Wand2 size={12} aria-hidden />
                      Rule
                    </span>
                  ) : item.disabled ? (
                    <span className="shrink-0 text-xs text-ink-faint">Archived</span>
                  ) : null}
                  {selected.value === item.value ? (
                    <Check size={14} aria-hidden className="shrink-0 text-signal-ink" />
                  ) : null}
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}
