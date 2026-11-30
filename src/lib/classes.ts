/**
 * Classes (rental properties, locations, departments, product lines) as a
 * tree, for pickers, labels and the Profit and Loss by class. Pure helpers,
 * shared by the server and the browser.
 */

export type ClassLike = {
  id: string;
  name: string;
  parentClassId: string | null;
  sortOrder: number;
  archivedAt: Date | string | null;
};

/** The filter value for lines without a class. */
export const UNCLASSIFIED = "none";

export const CLASS_NAME_MAX = 100;

export type ClassOption = {
  id: string;
  name: string;
  /** Name with its parents, "Rentals: Maple St", so every option starts flush. */
  label: string;
  depth: number;
  /** Archived: shown only when already in use, and not pickable for new lines. */
  disabled: boolean;
};

function childrenMap<T extends ClassLike>(rows: T[]): Map<string | null, T[]> {
  const ids = new Set(rows.map((r) => r.id));
  const out = new Map<string | null, T[]>();
  for (const r of rows) {
    // A parent that isn't in the list (it shouldn't happen) puts the class at the top.
    const key = r.parentClassId && ids.has(r.parentClassId) ? r.parentClassId : null;
    const list = out.get(key) ?? [];
    list.push(r);
    out.set(key, list);
  }
  for (const list of out.values()) {
    list.sort(
      (a, b) =>
        a.sortOrder - b.sortOrder ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
  }
  return out;
}

/** Every class in tree order (parents before their children), with depth. */
export function classTree<T extends ClassLike>(rows: T[]): (T & { depth: number })[] {
  const children = childrenMap(rows);
  const out: (T & { depth: number })[] = [];
  const seen = new Set<string>();
  const visit = (r: T, depth: number) => {
    if (seen.has(r.id)) return;
    seen.add(r.id);
    out.push({ ...r, depth });
    for (const c of children.get(r.id) ?? []) visit(c, depth + 1);
  };
  for (const r of children.get(null) ?? []) visit(r, 0);
  return out;
}

/** The class's name with its parents' names in front: ["Rentals", "Maple St"]. */
export function classPath(rows: ClassLike[], id: string): string[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = byId.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.unshift(cur.name);
    cur = cur.parentClassId ? byId.get(cur.parentClassId) : undefined;
  }
  return out;
}

/** id -> "Rentals: Maple St", for showing a line's class. */
export function classLabels(rows: ClassLike[]): Map<string, string> {
  return new Map(rows.map((r) => [r.id, classPath(rows, r.id).join(": ")]));
}

/**
 * Choices for a class picker. Archived classes are left out unless listed in
 * `keepIds` (classes already on an entry being edited), and then can't be
 * picked for anything else.
 */
export function classOptions(rows: ClassLike[], keepIds: (string | null)[] = []): ClassOption[] {
  const keep = new Set(keepIds.filter(Boolean));
  const archivedAbove = new Set<string>();
  const tree = classTree(rows);
  for (const r of tree) {
    if (r.archivedAt || (r.parentClassId && archivedAbove.has(r.parentClassId))) {
      archivedAbove.add(r.id);
    }
  }
  return tree
    .filter((r) => !archivedAbove.has(r.id) || keep.has(r.id))
    .map((r) => ({
      id: r.id,
      name: r.name,
      label: classPath(rows, r.id).join(": "),
      depth: r.depth,
      disabled: archivedAbove.has(r.id),
    }));
}

/** The class and every class under it. */
export function classAndDescendants(rows: ClassLike[], id: string): string[] {
  const children = childrenMap(rows);
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (cid: string) => {
    if (seen.has(cid)) return;
    seen.add(cid);
    out.push(cid);
    for (const c of children.get(cid) ?? []) visit(c.id);
  };
  if (rows.some((r) => r.id === id)) visit(id);
  return out;
}

/** True when putting `id` under `parentId` would put a class inside itself. */
export function wouldMakeLoop(rows: ClassLike[], id: string, parentId: string | null): boolean {
  if (!parentId) return false;
  return classAndDescendants(rows, id).includes(parentId);
}

export type ClassColumn = { key: string; label: string };

/**
 * The columns of a Profit and Loss split by class. Without a filter: one per
 * top-level class (its sub-classes roll up into it) and Unclassified. Filtered
 * to a class: one per sub-class, plus the class itself for lines tagged with
 * it directly. `key` maps a line's class to its column.
 */
export function classColumns(
  rows: ClassLike[],
  filterId: string | null,
): { columns: ClassColumn[]; key: (classId: string | null) => string | null } {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const tree = classTree(rows);
  const ids = new Set(rows.map((r) => r.id));
  const parentOf = (r: ClassLike) =>
    r.parentClassId && ids.has(r.parentClassId) ? r.parentClassId : null;

  if (!filterId || !byId.has(filterId)) {
    const tops = tree.filter((r) => parentOf(r) === null);
    return {
      columns: [
        ...tops.map((r) => ({ key: r.id, label: r.name })),
        { key: UNCLASSIFIED, label: "Unclassified" },
      ],
      key: (classId) => {
        if (!classId || !byId.has(classId)) return UNCLASSIFIED;
        let cur = byId.get(classId)!;
        const seen = new Set<string>();
        while (parentOf(cur) && !seen.has(cur.id)) {
          seen.add(cur.id);
          cur = byId.get(parentOf(cur)!)!;
        }
        return cur.id;
      },
    };
  }

  const filter = byId.get(filterId)!;
  const subs = tree.filter((r) => parentOf(r) === filterId);
  return {
    columns: [
      {
        key: filterId,
        label: subs.length ? `${filter.name} (not in a sub-class)` : filter.name,
      },
      ...subs.map((r) => ({ key: r.id, label: r.name })),
    ],
    key: (classId) => {
      if (!classId) return null;
      let cur = byId.get(classId);
      const seen = new Set<string>();
      while (cur && !seen.has(cur.id)) {
        if (cur.id === filterId) return filterId;
        if (parentOf(cur) === filterId) return cur.id;
        seen.add(cur.id);
        cur = parentOf(cur) ? byId.get(parentOf(cur)!) : undefined;
      }
      return null;
    },
  };
}

/** Income and expense lines are the ones a class usually belongs on. */
export function wantsClass(accountType: string | undefined): boolean {
  return accountType === "income" || accountType === "expense";
}
