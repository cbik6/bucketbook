import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback } from "@/components/app-shell";
import { loadBookForPage } from "@/server/guards";
import { ContactsPage } from "../_documents/contacts-page";

export const metadata: Metadata = { title: "Vendors" };

async function Content({ params }: PageProps<"/books/[bookId]/vendors">) {
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId);
  return <ContactsPage book={book} role="vendor" />;
}

export default function Page(props: PageProps<"/books/[bookId]/vendors">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <Content {...props} />
    </Suspense>
  );
}
