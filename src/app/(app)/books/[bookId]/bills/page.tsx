import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { DocListPage } from "../_documents/pages";

export const metadata: Metadata = { title: "Bills" };

async function Content({ params, searchParams }: PageProps<"/books/[bookId]/bills">) {
  // Per-user page: always render at request time, never at build time.
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId);
  return <DocListPage book={book} kind="bill" sp={await searchParams} />;
}

export default function Page(props: PageProps<"/books/[bookId]/bills">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
