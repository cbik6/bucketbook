"use client";

import { Combobox } from "@base-ui/react/combobox";
import { Check, ChevronDown, Search } from "lucide-react";
import { useMemo } from "react";
import { ITEM_TYPE_LABELS, type ItemType } from "@/lib/inventory";

export type ItemPickerOption = {
  id: string;
  name: string;
  sku: string | null;
  type: ItemType;
  archived: boolean;
};

type Entry = {
  /** An item id, or "" for a line without one. */
  value: string;
  label: string;
  sku: string | null;
  type: ItemType | null;
  disabled: boolean;
};

const NONE = "No item";

/**
 * A searchable list of the book's items, in the same style as the account and
 * class lists, with "No item" first for a free-text line. Search matches the
 * name or the SKU. Archived items only appear when a line already has one.
 */
export function ItemPicker({
  label,
  value,
  onChange,
  options,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: ItemPickerOption[];
  disabled?: boolean;
}) {
  const entries = useMemo<Entry[]>(
    () => [
      { value: "", label: NONE, sku: null, type: null, disabled: false },
      ...options
        .filter((o) => !o.archived || o.id === value)
        .map((o) => ({
          value: o.id,
          label: o.name,
          sku: o.sku,
          type: o.type,
          disabled: o.archived && o.id !== value,
        })),
    ],
    [options, value],
  );
  const selected = entries.find((e) => e.value === value) ?? entries[0]!;

  return (
    <Combobox.Root
      items={entries}
      value={selected}
      onValueChange={(item) => {
        if (item) onChange((item as Entry).value);
      }}
      itemToStringLabel={(item: Entry) => item.label}
      isItemEqualToValue={(a: Entry, b: Entry) => a.value === b.value}
      filter={(item: Entry, q: string) => {
        const needle = q.trim().toLowerCase();
        if (!needle) return true;
        return (
          item.label.toLowerCase().includes(needle) ||
          Boolean(item.sku?.toLowerCase().includes(needle))
        );
      }}
      disabled={disabled}
    >
      <Combobox.Trigger
        aria-label={label}
        className="flex h-10 w-full min-w-0 items-center gap-2 rounded-lg border border-rule-strong/70 bg-surface px-3 text-left text-sm text-ink transition-colors duration-150 hover:border-rule-strong disabled:cursor-not-allowed disabled:opacity-60 data-[popup-open]:border-[var(--focus)]"
      >
        <span className={`min-w-0 flex-1 truncate ${selected.value ? "" : "text-ink-muted"}`}>
          {selected.value ? selected.label : NONE}
        </span>
        <ChevronDown size={15} aria-hidden className="shrink-0 text-ink-muted" />
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={4} align="start" className="z-50 outline-none">
          <Combobox.Popup className="flex max-h-[min(22rem,var(--available-height))] w-[max(var(--anchor-width),17rem)] max-w-[calc(100vw-2rem)] origin-[var(--transform-origin)] flex-col overflow-hidden rounded-xl border border-rule bg-surface shadow-[var(--shadow-float)] outline-none transition-[scale,opacity] duration-150 ease-out data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0">
            <div className="relative border-b border-rule p-2">
              <Search
                size={15}
                aria-hidden
                className="pointer-events-none absolute left-4.5 top-1/2 -translate-y-1/2 text-ink-faint"
              />
              <Combobox.Input
                aria-label="Search items"
                placeholder="Search items or SKUs"
                className="h-9 w-full rounded-md border border-rule bg-paper pl-8 pr-2 text-sm text-ink outline-none placeholder:text-ink-faint focus:border-[var(--focus)]"
              />
            </div>
            <Combobox.Empty className="px-3 py-4 text-sm text-ink-muted empty:hidden">
              No item matches.
            </Combobox.Empty>
            <Combobox.List className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5 empty:hidden">
              {(item: Entry) => (
                <Combobox.Item
                  key={item.value || "none"}
                  value={item}
                  disabled={item.disabled}
                  className="flex min-h-9 cursor-default select-none items-center gap-2 rounded-md px-2.5 text-sm text-ink outline-none data-[disabled]:text-ink-faint data-[highlighted]:bg-sunken"
                >
                  <span className={`min-w-0 flex-1 truncate ${item.value ? "" : "text-ink-muted"}`}>
                    {item.label}
                    {item.sku ? (
                      <span className="ml-1.5 text-xs text-ink-muted">{item.sku}</span>
                    ) : null}
                  </span>
                  {item.type ? (
                    <span className="shrink-0 text-xs text-ink-muted">
                      {item.disabled ? "Archived" : ITEM_TYPE_LABELS[item.type]}
                    </span>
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
