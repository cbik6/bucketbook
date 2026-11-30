"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { setItemArchivedAction, voidAdjustmentAction } from "./actions";

/** Archive an item (hidden from pickers; its history stays) or bring it back. */
export function ArchiveItemButton({
  bookId,
  itemId,
  archived,
}: {
  bookId: string;
  itemId: string;
  archived: boolean;
}) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="secondary"
      pending={pending}
      pendingLabel={archived ? "Restoring" : "Archiving"}
      onClick={() =>
        start(async () => {
          const r = await setItemArchivedAction(bookId, itemId, !archived);
          if (r.error) toast.error(r.error);
          else toast.success(r.success ?? "Saved.");
        })
      }
    >
      {archived ? "Restore item" : "Archive item"}
    </Button>
  );
}

/** Void an inventory adjustment, after a second click to confirm. */
export function VoidAdjustmentButton({
  bookId,
  adjustmentId,
}: {
  bookId: string;
  adjustmentId: string;
}) {
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
        Void
      </Button>
    );
  }
  return (
    <span className="inline-flex items-center gap-1">
      <Button
        size="sm"
        variant="danger"
        pending={pending}
        pendingLabel="Voiding"
        onClick={() =>
          start(async () => {
            const r = await voidAdjustmentAction(bookId, adjustmentId);
            if (r.error) toast.error(r.error);
            else toast.success(r.success ?? "Voided.");
            setConfirming(false);
          })
        }
      >
        Void it
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>
        Keep
      </Button>
    </span>
  );
}
