import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { DocFormPage } from "../../../_documents/pages";

export const metadata: Metadata = { title: "Edit invoice" };

async function Content({ params }: PageProps<"/books/[bookId]/invoices/[docId]/edit">) {
  await connection();
  const { bookId, docId } = await params;
  const { book } = await loadBookForPage(bookId, "editor");
  return <DocFormPage book={book} kind="invoice" documentId={docId} />;
}

export default function Page(props: PageProps<"/books/[bookId]/invoices/[docId]/edit">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
