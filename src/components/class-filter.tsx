"use client";

import { useId } from "react";
import { type ClassOption, UNCLASSIFIED } from "@/lib/classes";
import { buttonClass } from "./ui/button";
import { SelectInput } from "./ui/field";

/**
 * A report's class filter: all classes, one class (with its sub-classes), or
 * lines without a class. A plain GET form like the date range, so the view
 * stays in the URL; choosing a class applies it straight away.
 */
export function ClassFilter({
  basePath,
  value,
  options,
  keep = {},
}: {
  basePath: string;
  /** A class id, "none", or "" for all. */
  value: string;
  options: ClassOption[];
  keep?: Record<string, string | undefined>;
}) {
  const id = useId();
  return (
    <form method="get" action={basePath} className="flex flex-wrap items-end gap-2">
      {Object.entries(keep).map(([k, v]) =>
        v && k !== "class" ? <input key={k} type="hidden" name={k} value={v} /> : null,
      )}
      <label htmlFor={id} className="flex w-60 flex-col gap-1 text-xs text-ink-muted">
        Class
        <SelectInput
          id={id}
          name="class"
          defaultValue={value}
          onChange={(e) => e.currentTarget.form?.requestSubmit()}
        >
          <option value="">All classes</option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {"  ".repeat(o.depth)}
              {o.name}
              {o.disabled ? " (archived)" : ""}
            </option>
          ))}
          <option value={UNCLASSIFIED}>Unclassified</option>
        </SelectInput>
      </label>
      <noscript>
        <button type="submit" className={buttonClass("secondary", "md")}>
          Apply
        </button>
      </noscript>
    </form>
  );
}
