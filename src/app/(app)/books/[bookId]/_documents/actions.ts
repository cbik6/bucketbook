"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { DocKind } from "@/lib/documents";
import { type ActionState, actionError } from "@/server/action-state";
import { requireUser } from "@/server/auth/session";
import { requireBookAccess } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import {
  createDocument,
  deleteDraft,
  recordPayment,
  updateDocument,
  voidDocument,
  voidPayment,
} from "@/server/documents/service";
import { UserFacingError } from "@/server/errors";
import { type ContactRole, saveContact } from "@/server/payees/service";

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

const segment = (kind: DocKind) => (kind === "invoice" ? "invoices" : "bills");

export async function saveDocumentAction(
  bookId: string,
  kind: DocKind,
  documentId: string | null,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  let target: string;
  try {
    const actor = await editor(bookId);
    const payload = readPayload(formData) as Record<string, unknown>;
    const issue = formData.get("intent") !== "draft";
    const doc = documentId
      ? await updateDocument(getDb(), actor, bookId, documentId, { ...payload, issue })
      : await createDocument(getDb(), actor, bookId, kind, { ...payload, issue });
    target = doc.id;
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  redirect(`/books/${bookId}/${segment(kind)}/${target}?saved=1`);
}

export async function deleteDraftAction(
  bookId: string,
  kind: DocKind,
  documentId: string,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await deleteDraft(getDb(), actor, bookId, documentId);
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  redirect(`/books/${bookId}/${segment(kind)}`);
}

export async function voidDocumentAction(
  bookId: string,
  documentId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await voidDocument(getDb(), actor, bookId, documentId, {
      voidDate: String(formData.get("voidDate") ?? ""),
      confirmReconciled: formData.get("confirmReconciled") === "on",
    });
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  return { success: "Voided. The entry is reversed." };
}

export async function recordPaymentAction(
  bookId: string,
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    await recordPayment(getDb(), actor, bookId, readPayload(formData));
  } catch (err) {
    return actionError(err);
  }
  revalidatePath(`/books/${bookId}`, "layout");
  return { success: "Payment recorded." };
}

export async function voidPaymentAction(
  bookId: string,
  paymentId: string,
  confirmReconciled: boolean,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    const r = await voidPayment(getDb(), actor, bookId, paymentId, { confirmReconciled });
    revalidatePath(`/books/${bookId}`, "layout");
    return {
      success: r.returnedToReview
        ? "Payment voided. Its bank transaction is back in For review."
        : "Payment voided.",
    };
  } catch (err) {
    return actionError(err);
  }
}

export async function saveContactAction(
  bookId: string,
  role: ContactRole,
  payeeId: string | null,
  payload: unknown,
): Promise<ActionState> {
  try {
    const actor = await editor(bookId);
    const row = await saveContact(getDb(), actor, bookId, role, payeeId, payload);
    revalidatePath(`/books/${bookId}`, "layout");
    return { success: payeeId ? "Saved." : `Added ${row.name}.` };
  } catch (err) {
    return actionError(err);
  }
}
