import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { DocFormPage } from "../../_documents/pages";

export const metadata: Metadata = { title: "New invoice" };

async function Content({ params }: PageProps<"/books/[bookId]/invoices/new">) {
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId, "editor");
  return <DocFormPage book={book} kind="invoice" />;
}

export default function Page(props: PageProps<"/books/[bookId]/invoices/new">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
