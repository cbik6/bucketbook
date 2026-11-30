import { PageHeader } from "@/components/app-shell";
import type { BookWithRole } from "@/server/books/service";
import { getDb } from "@/server/db/client";
import { entryFormAccounts, serverToday } from "@/server/ledger/page-data";
import { type ContactRole, listContacts } from "@/server/payees/service";
import { ContactsManager } from "./contacts-manager";

/** Customers or Vendors: payees you invoice or who bill you, with contact details. */
export async function ContactsPage({ book, role }: { book: BookWithRole; role: ContactRole }) {
  const today = serverToday();
  const [rows, groups] = await Promise.all([
    listContacts(getDb(), book.id, role, today),
    entryFormAccounts(book.id),
  ]);
  const want = role === "customer" ? "income" : "expense";
  return (
    <>
      <PageHeader
        title={role === "customer" ? "Customers" : "Vendors"}
        maxWidthClass="max-w-[60rem]"
        description={
          role === "customer"
            ? "People and businesses you invoice. They're payees too, so their payments are recognized in For review."
            : "Businesses that send you bills. They're payees too, so paying them from the bank is recognized in For review."
        }
      />
      <div className="box-content max-w-[60rem] px-5 pb-16 pt-6 lg:px-10">
        <ContactsManager
          bookId={book.id}
          role={role}
          rows={rows.map((r) => ({
            id: r.id,
            name: r.name,
            email: r.email ?? "",
            phone: r.phone ?? "",
            address: r.address ?? "",
            termsDays: r.termsDays,
            defaultAccountId: r.defaultAccountId ?? "",
            archived: Boolean(r.archivedAt),
            openCount: r.openCount,
            openCents: r.openCents,
            overdueCents: r.overdueCents,
          }))}
          groups={groups.filter((g) => g.type === want)}
          defaultTermsDays={book.defaultTermsDays}
          canEdit={book.role !== "viewer"}
        />
      </div>
    </>
  );
}
