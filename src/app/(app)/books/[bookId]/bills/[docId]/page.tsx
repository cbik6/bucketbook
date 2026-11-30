import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { DocDetailPage } from "../../_documents/pages";

export const metadata: Metadata = { title: "Bill" };

async function Content({ params, searchParams }: PageProps<"/books/[bookId]/bills/[docId]">) {
  await connection();
  const { bookId, docId } = await params;
  const { book } = await loadBookForPage(bookId);
  return <DocDetailPage book={book} kind="bill" documentId={docId} sp={await searchParams} />;
}

export default function Page(props: PageProps<"/books/[bookId]/bills/[docId]">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
