"use server";

import { revalidatePath } from "next/cache";
import { actionError } from "@/server/action-state";
import { requireUser } from "@/server/auth/session";
import { requireBookAccess } from "@/server/books/service";
import { createClass, mergeClasses, setClassTracking, updateClass } from "@/server/classes/service";
import { getDb } from "@/server/db/client";

export type ClassResult = { ok: boolean; error?: string; field?: string; message?: string };

async function run(
  bookId: string,
  role: "editor" | "owner",
  fn: (actor: { userId: string }) => Promise<string | void>,
): Promise<ClassResult> {
  try {
    const user = await requireUser();
    await requireBookAccess(getDb(), user.id, bookId, role);
    const message = await fn({ userId: user.id });
    // Class names show across the book: entries, registers, reports, pickers.
    revalidatePath(`/books/${bookId}`, "layout");
    return { ok: true, message: message || undefined };
  } catch (err) {
    const s = actionError(err);
    return { ok: false, error: s.error, field: s.field };
  }
}

export async function createClassAction(bookId: string, payload: unknown) {
  return run(bookId, "editor", async (actor) => {
    const c = await createClass(getDb(), actor, bookId, payload);
    return `Added ${c.name}.`;
  });
}

export async function updateClassAction(bookId: string, classId: string, payload: unknown) {
  return run(bookId, "editor", async (actor) => {
    await updateClass(getDb(), actor, bookId, classId, payload);
  });
}

export async function mergeClassesAction(bookId: string, fromId: string, intoId: string) {
  return run(bookId, "editor", async (actor) => {
    const r = await mergeClasses(getDb(), actor, bookId, fromId, intoId);
    return `Merged. ${r.entries === 1 ? "1 entry moved" : `${r.entries} entries moved`}.`;
  });
}

/** Book settings: class tracking on or off. Owners only, like the other book settings. */
export async function setClassTrackingAction(
  bookId: string,
  enabled: boolean,
  warnUnclassified: boolean,
) {
  return run(bookId, "owner", async (actor) => {
    const after = await setClassTracking(getDb(), actor, bookId, { enabled, warnUnclassified });
    return after.classTracking
      ? "Class tracking is on. Add your classes on the Classes page."
      : "Class tracking is off. Lines keep their classes.";
  });
}
