# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Any date, any time.** Journal entries, CSV and PDF statements, and review accept
  transactions from any date, including before the book was made. Books no longer have
  a start date.
- **Opening balances stay true.** Each account's opening balance is what it held on a
  date you choose (today by default; for a connected bank account, the bank's balance
  on the day you connected it). Add older transactions later and Bucketbook lowers or
  raises the opening amount to match, so the balance on that date, and today's, don't
  move. The Opening balances screen shows when an account opens earlier because of its
  older transactions.

- **Payees.** Each book keeps a list of who money goes to and comes from:
  - A name you type on a journal entry, or add a transaction under in review, joins the
    list, including the bank's own payee name ("Costco"); the raw description doesn't.
  - In review, click a transaction's name (or press P) to change its payee right on the
    row. The payee field suggests names as you type.
  - Review remembers the bank text you named, so the next "TACO BELL 998877 ..." comes in
    as Taco Bell, with Taco Bell's usual category.
  - **Setup > Payees** lists each payee with how often and how much it's used. Rename one
    and every entry shows the new name; merge duplicates; set a usual category; archive.
  - **Reports > Spending by payee** totals spending and income per payee for any range,
    with each payee's entries a click away, and exports to CSV.
  - Names you already typed or cleaned up on entries become your first payees.
- **Class tracking.** Tag lines with a class, like a rental property, a location, a
  department or a product line, and see the Profit and Loss for each one.
  - Turn it on in **Book settings > Classes**. It's off until you do, and turning it off
    hides classes everywhere; lines keep the classes they have.
  - **Setup > Classes** lists them with how often they're used. Put a class inside
    another (each unit under its building), rename, merge two into one, or archive.
  - Journal entry lines, the category and split lines in For review, and rules each get a
    searchable Class list. Entries, registers and the general ledger show each line's
    class.
  - **Reports > Profit and Loss by class** has a column for each class, one for lines
    without a class, and a Total that matches the plain Profit and Loss. The Profit and
    Loss, Spending trends, the general ledger and account registers can be filtered to one
    class (with the classes inside it) or to Unclassified, and every number still opens
    the lines behind it.
  - An optional reminder points out income and expense lines without a class. You can
    still post them.
  - CSV exports include the class filter and class columns, and the general ledger now
    exports to CSV with a Class column.
- **Invoices and bills.** Turn on **Book settings > Invoices, bills and reports** (on from
  the start in new Small Business books) for Invoices, Bills, Customers and Vendors.
  - Invoices and bills have line items (description, quantity, price, account, and a
    class when the book tracks classes), terms and a due date, and numbers that count up
    from a prefix you choose (INV-1001). Save a draft, or issue the invoice (enter the
    bill) to post it: Accounts Receivable against income, or expenses against Accounts
    Payable. Editing one saves a new version of its entry; voiding reverses it.
  - Record a payment on one, in part or in full. Or let the bank bring it: in For review,
    a deposit that matches an open invoice (or a withdrawal that matches a bill) is
    offered as "Payment of INV-1042", naming the customer first when the bank text does.
    The money is counted once: the payment clears Receivable instead of being income again.
  - A clean printable invoice, with your book's name and the sender details you set.
  - **Customers** and **Vendors** keep email, phone, address, terms and a usual account.
    They are payees too, so nothing is listed twice.
- **Cash or accrual reports.** Profit and Loss, Balance Sheet, Budget vs. Actuals and Net
  worth switch between accrual (the ledger as posted) and cash basis, where invoices and
  bills count when paid, spread over their lines. Each book has a default. Books without
  invoices or bills read the same either way.
- **A/R and A/P aging.** What customers owe you and what you owe vendors, as of any date,
  in columns of current, 1 to 30, 31 to 60, 61 to 90 and over 90 days late, with the open
  invoices or unpaid bills behind them and CSV exports.
- **Items and inventory.** Books with invoices and bills get **Items**: the products and
  services you buy and sell.
  - Pick an item on an invoice or bill line and it fills in the description, price and
    account. Lines without an item work as before.
  - **Inventory items** keep count. A bill adds them to Inventory Asset at cost; an invoice
    takes them out and posts their cost to Cost of Goods Sold, by **FIFO** or **average
    cost** (Book settings > Inventory, chosen before the first purchase). The cost carries
    the invoice line's class.
  - Enter a purchase or sale with an earlier date, or edit or void one, and every later
    sale is recosted: its cost of goods sold entry gets a new version, and the old one
    stays in its history.
  - Stock never goes below zero: a sale (or a change) that would run an item short on any
    date is refused, saying which date and how many were on hand.
  - **Adjust inventory** records counts, losses and damage (against an account you pick,
    like Shrinkage), write-downs, and the stock you already had (against Opening Balance
    Equity).
  - Each item's page lists its stock movements with the running quantity and value, linked
    to their invoices, bills and journal entries.
  - **Reports > Inventory valuation** as of any date ties to Inventory Asset on the Balance
    Sheet, and **Sales by item** shows quantity, revenue, cost of goods sold and margin.
    Both export to CSV.
  - The Profit and Loss shows Cost of goods sold as its own group, with **Gross profit**.
  - On cash basis, stock you buy stays an asset until it sells, even before the bill is
    paid, and its cost counts when it sells.
  - The Small Business chart has Inventory Asset and Cost of Goods Sold as system accounts;
    older books get them the first time an item needs them.
- **Rules from review, one click away.** Each transaction in review has a rule button
  beside Add (or press R) that opens a new rule filled in from it. Before, it was only
  inside the transaction's details.
- The version you're running is shown at the bottom of the account menu and in Book
  settings, with a link to what's new.

### Changed

- Opening balance entries are kept by Bucketbook, one per date, and can't be reversed by
  hand; change or clear the amounts on the Opening balances screen. Your existing
  opening balances carry over unchanged.
- Reports' "All dates" start from the book's first entry.
- SimpleFIN still brings in transactions only from the day an account was connected.

### Fixed

- A card payment from checking is offered as a transfer to the card even while the card
  still shows it as pending. Add it from checking, and the card's side links to the same
  entry on its own once it clears. Before, the payment had no match until the card side
  cleared, and was easy to add under the wrong category.
- The book switcher and the account menu close after you choose a book or People.
  They stayed open on the new page.
- The installer downloads the current images before starting. A machine with an older
  Bucketbook image from an earlier install started that old version, and the backup
  service failed with "bucketbook-backup: executable file not found".
- The installer no longer takes over an install that already exists elsewhere on the
  machine, or ignores books left in an earlier install's Docker volumes. It says where
  the existing install is and how to update it; `BUCKETBOOK_NEW=1` starts a new, empty
  install anyway.

## [1.0.2] - 2026-11-21

### Added

- **Nightly database backups.** A new `backup` service in `docker-compose.yml` saves the
  database every night at 02:00 as `backups/bucketbook-YYYY-MM-DD.sql.gz` and keeps the
  newest 14. Set `BACKUP_TIME` and `BACKUP_KEEP_DAYS` in `.env`. Each file is written
  under a temporary name, checked, and only then renamed, so a backup tool never copies
  half a file. A run missed while the machine was off happens when it comes back.
- **Backup status in the app.** Admins see the last backup and the schedule in Book
  settings, and a warning across the top of every book page if a backup failed or none
  ran for two days, with the commands to check and fix it.
- `/api/health` shows the last backup's status (`ok`, `failed`, `stale` or `none`),
  time and file. Back up any time with `docker compose exec backup bucketbook-backup now`.
- **Restore with one command:**
  `docker compose run --rm backup restore backups/<file>` loads the backup into a new
  database and swaps it in only once it loaded completely, after saving the database it
  replaces.
- `scripts/move-data.sh` moves the data of an install from 1.0.1 or earlier out of
  Docker volumes into the folder, checking the copy, and never removes the old volumes
  unless you say so.
- **How often banks sync, in Book settings.** A new Bank sync section sets how often the
  book's bank connections sync (once a day, twice a day, every 6 hours, every 4 hours,
  or manually, only when you press Sync now) and the time of the first sync. It replaces the
  daily sync time on the Bank connections page, which now says when the next syncs run
  and links there. Each book keeps the hour its connection used before.

### Changed

- **Everything Bucketbook keeps is now in its folder:** the database in
  `data/postgres`, receipts in `data/receipts`, and the nightly copies in `backups/`.
  Backing up the `bucketbook` folder (with Backrest, restic, Borg or anything else) now
  backs up Bucketbook. Before, the data was in Docker volumes that folder backups miss.
- The installer makes those folders. The containers set the owners they need on first
  start, so no `chmod` or `chown` is needed. Receipts keep the folder's group, so you
  can read them without `sudo`.
- The app image includes the Postgres 18 client tools, and the container starts as root
  only to set up the receipts folder before running the app as its own user.
- GitHub Actions workflows use the current versions of every action (Node.js 24), ahead
  of GitHub retiring Node.js 20.

### Fixed

- On People, each book's name shows beside its role menu again when inviting someone or
  changing their access. The menu had stretched across the row and hidden the name.

### Upgrading from 1.0.1 or earlier

Your data is kept: don't delete the `bucketbook` folder or its `.env`, and don't add
`-v` to `docker compose down`. The new `docker-compose.yml` needs the data moved first,
and stops with a message (nothing lost) until it is. In your `bucketbook` folder, run
once:

```bash
curl -fsSL https://raw.githubusercontent.com/cbik6/bucketbook/main/scripts/move-data.sh | sh
```

It backs up, updates `docker-compose.yml` and the images, copies and checks the data,
and starts Bucketbook on the new folders. See
[Upgrading from 1.0.1 or earlier](docs/backup-restore.md#upgrading-from-101-or-earlier).

## [1.0.1] - 2026-11-21

### Changed

- Bucketbook uses port 9951 everywhere: inside its container, on your machine for new
  installs, and for the dev server. Port 3000 clashed with too many other apps. Existing
  installs keep the port on the machine set in their `.env`.
- The installer checks the port before it writes anything. If 9951 is already in use it
  picks the next free port and says which; a port chosen with `BUCKETBOOK_PORT` that is
  in use stops the install with a clear message instead of a Docker error.

### Fixed

- Installs work again after a change merged following 1.0.0 pointed `docker-compose.yml`
  at port 9951 inside the container while the published app still listened on 3000.

### Upgrading from 1.0.0

Download the new `docker-compose.yml` into your `bucketbook` folder before pulling, since
the app's port inside its container changed:

```bash
curl -fsSLO https://raw.githubusercontent.com/cbik6/bucketbook/main/docker-compose.yml
docker compose pull
docker compose up -d
```

## [1.0.0] - 2026-11-20

The first public release: everything in the first-version plan, plus what daily use asked
for along the way.

### Added

- **For review, like a bank feed.** A card for each bank account shows how many
  transactions wait, the bank's balance and the balance in Bucketbook. The table has
  Spent and Received columns, a search box, and an Add or Match button on each row; add
  several at once with Add N. Details offer Categorize, Find match, Record as transfer,
  Split, receipts, Create a rule, Exclude and Undo.
- **Category guesses from your history.** Where no rule applies, review guesses the
  category and payee from the same store or similar words, marks it "From your history"
  and says why. The learning runs on your own server.
- **One searchable account list** everywhere an account is chosen, with suggestions and
  matches first and sub-accounts indented under their parents.
- **Parent accounts as headings only**, a setting on the chart of accounts.
- **Bank connections per book**, with a guided setup for each new bank account, opening
  balances taken from the bank, investment accounts that follow their value, and a fix
  for accounts the bank reports backwards. Transactions start the day an account is
  connected.
- **Import from CSV files and PDF statements**, read on your server, with a duplicate
  check and a check that the rows add up from the beginning to the ending balance.
- **Rules**, including one filled in from any transaction in review.
- **Buckets**: split a savings or checking account into goals, with an Unassigned bucket,
  goals with a suggested monthly amount, moving money, and allocation rules.
- **Reconciliation** against statements, with history, reports and undo.
- **Loans** with an amortization schedule; payments split into principal and interest.
- "Record a new balance" for accounts no bank reports, such as cash or a car's value.
- **Monthly budgets** with copy last month.
- **Reports**: Profit and Loss, Balance Sheet, Budget vs. Actuals, Bucket summary,
  Spending trends and Net worth, with drill-down and CSV export.
- **People**: invite others with a one-time link and give them an Owner, Editor or Viewer
  role in each book.
- Delete an archived book for good.
- Install on a phone's home screen; light and dark mode.
- "Try a demo book" and `npm run seed:demo`.
- A one-line installer, and multi-architecture images on the GitHub Container Registry.
- Security headers on every page.

## [0.3.0] - 2026-11-18

Phase 3: Bank data.

### Added

- Bank connections page: connect SimpleFIN with a Setup Token (or the demo bank), choose
  which book and account each bank account feeds, sync daily at a chosen hour or with
  Sync now, and compare each bank balance with the books.
- SimpleFIN sync that backfills from each book's start date in small windows within the
  bridge's daily request limit, dedupes by transaction id, holds pending charges until
  they clear, and flags likely duplicates for you to confirm.
- For review queue: approve with a category, split one transaction across accounts,
  match transfers between your accounts (including between books, posting a linked
  entry in each), match transactions to entries you already typed, exclude, and approve
  many at once. Keyboard: J and K to move, A to approve, X to select, E to exclude.
- Rules that suggest a category, payee and memo from the payee or description, amount,
  direction and account, in priority order, plus "Always use this category" while
  approving.
- CSV import with a column mapping saved per account, a preview, and duplicate checks.
- Receipts (photos and PDFs) on bank transactions and journal entries.
- Payee on journal entries.

### Changed

- Bank and transfer entries can be edited only in ways that keep the bank account's
  amount; reversing one sends its bank transactions back to review.

## [0.2.0] - 2026-11-17

Phase 2: Ledger.

### Added

- Manual journal entries with a multi-line entry screen: live debit and credit totals,
  automatic balancing amount on the next line, Enter to add a line, Ctrl+Enter to post,
  and a stacked layout on phones.
- Editing a posted entry saves a new version; every version stays viewable in the
  entry's history. Reversing posts a mirror-image entry on a date you choose.
- Opening balances screen that builds one entry offset to Opening Balance Equity.
- Account registers with a running balance, date ranges, and an option to include
  sub-accounts.
- General ledger by account with beginning balances, date range presets and custom
  ranges.
- Activity log showing every change to a book in plain language.
- Balances on the chart of accounts, with sub-accounts rolled into their parents.
- Changing a book's start date from Book settings.
- Database-level double entry: unbalanced entries and in-place edits of posted lines are
  refused by Postgres itself.
- `ledger_lines` view for querying the current ledger with SQL.

### Changed

- Clicking an account name now opens its register; the pencil button opens the editor.
- Accounts with transactions can no longer be deleted or change type, and need a zero
  balance before archiving.
- New "Balanced" look: felt-green navigation, a white page, Figtree type, green actions, and
  pastel colors reserved for buckets. Light and dark modes were rechecked for contrast.

## [0.1.0] - 2026-11-17

Phase 1: Foundation.

### Added

- Docker Compose install with two services (app and Postgres) and named volumes for the
  database and receipts. Health checks on both.
- Configuration through environment variables, validated at startup with clear error
  messages, and documented in `.env.example`.
- Database schema with readable table names and the first SQL migration. Migrations run
  automatically on every start.
- `/api/health` endpoint reporting database, migration and job queue status.
- Email and password sign-in. Sign-up closes once the owner account exists.
- First-run setup wizard: create the owner login, create the first book from a template,
  and skip the bank connection for now.
- Books: create, rename, archive and restore, plus a book switcher.
- Chart of accounts with Asset, Liability, Equity, Income and Expense types, detail types,
  optional account numbers, and unlimited nesting. Create, edit, archive, restore, and
  delete unused accounts.
- Starting charts of accounts: Household, Small Business (numbered), and Blank. Every book
  gets Opening Balance Equity and Retained Earnings as protected system accounts.
- Audit log of every change, written in the same transaction as the change.
- Encryption helper for stored bank credentials (used from Phase 3).
- Background job queue (pg-boss) running inside the app container, ready for bank sync.
- Light and dark themes that follow the system, with a manual toggle.
- Keyboard shortcuts on the chart of accounts: N for a new account, Escape to close the
  panel.
- Vitest unit and integration tests, and a Playwright test of the first-run flow.
