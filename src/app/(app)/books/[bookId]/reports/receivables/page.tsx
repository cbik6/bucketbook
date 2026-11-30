import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { AgingReport } from "../aging-report";

export const metadata: Metadata = { title: "A/R aging" };

async function Content({ params, searchParams }: PageProps<"/books/[bookId]/reports/receivables">) {
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId);
  return <AgingReport book={book} kind="invoice" sp={await searchParams} />;
}

export default function Page(props: PageProps<"/books/[bookId]/reports/receivables">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
