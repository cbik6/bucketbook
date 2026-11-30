import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { ItemFormPage } from "../item-pages";

export const metadata: Metadata = { title: "New item" };

async function Content({ params }: PageProps<"/books/[bookId]/items/new">) {
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId, "editor");
  return <ItemFormPage book={book} />;
}

export default function Page(props: PageProps<"/books/[bookId]/items/new">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
