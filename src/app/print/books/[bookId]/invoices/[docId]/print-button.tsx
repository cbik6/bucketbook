"use client";

import { Printer } from "lucide-react";
import { buttonClass } from "@/components/ui/button";

export function PrintButton() {
  return (
    <button type="button" className={buttonClass("primary", "sm")} onClick={() => window.print()}>
      <Printer size={15} aria-hidden />
      Print or save as PDF
    </button>
  );
}
