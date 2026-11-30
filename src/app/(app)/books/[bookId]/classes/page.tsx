import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { Suspense } from "react";
import { PageFallback, PageHeader } from "@/components/app-shell";
import { listClasses } from "@/server/classes/service";
import { getDb } from "@/server/db/client";
import { loadBookForPage } from "@/server/guards";
import { ClassesManager } from "./classes-manager";

export const metadata: Metadata = { title: "Classes" };

async function ClassesContent({ params }: PageProps<"/books/[bookId]/classes">) {
  await connection();
  const { bookId } = await params;
  const { book } = await loadBookForPage(bookId);
  const base = `/books/${book.id}`;
  return (
    <>
      <PageHeader
        title="Classes"
        maxWidthClass="max-w-[60rem]"
        description="Another way to slice the books, across your accounts: a rental property, a location, a department or a product line. Tag lines with a class, then see the Profit and Loss for one class or with a column for each."
      />
      <div className="box-content max-w-[60rem] px-5 pb-16 pt-6 lg:px-10">
        {book.classTracking ? (
          <ClassesManager
            bookId={book.id}
            classes={await listClasses(getDb(), book.id)}
            canEdit={book.role !== "viewer"}
          />
        ) : (
          <p className="max-w-prose text-sm text-ink-muted">
            Class tracking is off for this book.{" "}
            {book.role === "owner" ? (
              <>
                Turn it on in{" "}
                <Link
                  href={`${base}/settings#classes-heading`}
                  className="font-medium text-signal-ink underline"
                >
                  Book settings
                </Link>
                .
              </>
            ) : (
              "The book owner can turn it on in Book settings."
            )}
          </p>
        )}
      </div>
    </>
  );
}

export default function ClassesPage(props: PageProps<"/books/[bookId]/classes">) {
  return (
    <Suspense fallback={<PageFallback />}>
      <ClassesContent {...props} />
    </Suspense>
  );
}
