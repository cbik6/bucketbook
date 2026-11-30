"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { type ActionState, actionError } from "@/server/action-state";
import { requireUser } from "@/server/auth/session";
import { requireBookAccess } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import { UserFacingError } from "@/server/errors";
import {
  createAdjustment,
  saveItem,
  setInventoryMethod,
  setItemArchived,
  voidAdjustment,
} from "@/server/inventory/service";

async function editor(bookId: string) {
  const user = await requireUser();
  await requireBookAccess(getDb(), user.id, bookId, "editor");
  return { userId: user.id };
}

function readPayload(formData: FormData): unknown {
  try {
    return JSON.parse(String(formData.get("payload") ?? "{}"));
  } catch {
    throw new UserFacingError("The form couldn't be read. Reload the page and try again.");
  }
}

export async function saveItemAction(
  bookId: string,
  itemId: string | null,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  let target: string;
  try {
    const actor = await editor(bookId);
    const item = await saveItem(getDb(), actor, bookId, itemId, readPayload(formData));
    target = item.id;
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  redirect(`/books/${bookId}/items/${target}?saved=1`);
}

export async function setItemArchivedAction(
  bookId: string,
  itemId: string,
  archived: boolean,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await setItemArchived(getDb(), actor, bookId, itemId, archived);
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  return { success: archived ? "Archived. It's hidden from the item lists." : "Restored." };
}

export async function createAdjustmentAction(
  bookId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await createAdjustment(getDb(), actor, bookId, readPayload(formData));
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  redirect(`/books/${bookId}/items/adjust?saved=1`);
}

export async function voidAdjustmentAction(
  bookId: string,
  adjustmentId: string,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await voidAdjustment(getDb(), actor, bookId, adjustmentId);
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  return { success: "Voided. Its entry is reversed and later sales are recosted." };
}

/** Book settings: FIFO or average, while the book has no stock movements. */
export async function setInventoryMethodAction(
  bookId: string,
  method: string,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await setInventoryMethod(getDb(), actor, bookId, method);
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  return { success: "Saved." };
}
