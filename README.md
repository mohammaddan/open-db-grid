# OpenDBGrid

<p align="center">
  <img src="resources/icon.png" width="128" height="128" alt="OpenDBGrid Logo" />
</p>

A modern, fast, cross-platform **database GUI client & data grid** for PostgreSQL, MySQL and SQLite,
with a driver abstraction that makes adding SQL Server a matter of implementing one interface.

Think TablePlus + DataGrip + VS Code: dense, keyboard-first, fast, and safe around production data.

```
Open app → select connection → browse schema → write SQL → execute → edit cells → save
```

<p align="center">
  <img src="resources/image.png" alt="OpenDBGrid Screenshot" width="100%" />
</p>

---

## 1. Architecture overview

Clean layering — no database logic in UI components:

```
┌──────────────────────────────────────────────────────────┐
│ Renderer (React 19 + zustand + CodeMirror 6)             │
│   components/ state/ lib/        no SQL, no credentials  │
└──────────────▲───────────────────────────────────────────┘
               │ typed IPC via contextBridge (window.api)
┌──────────────┴───────────────────────────────────────────┐
│ Main process                                             │
│   services/   ConnectionService · QueryService ·          │
│               ExplorerService · HistoryService ·          │
│               TransactionService · SettingsService        │
│   persistence/ JsonStore · CredentialStore (safeStorage)  │
│   database/   DatabaseDriver ◄── PostgresDriver           │
│                              ◄── MysqlDriver              │
│                              ◄── SqliteDriver             │
│               driverRegistry (future drivers plug in here)│
└──────────────▲───────────────────────────────────────────┘
               │ pg Pool / mysql2 pool / ssh2 tunnel / one process per open file
          PostgreSQL 9.6+ · MySQL 8 · SQLite 3
```

Key decisions:

- **The renderer never touches SQL text for internal operations** (metadata, browse-data) and never
  sees credentials. Explorer/browse actions go over IPC as *typed sources* (`ExploreSource`,
  `BrowseTarget`); the main process builds the catalog SQL.
- **`DatabaseDriver` is the single seam.** Connect/test/execute/cursor-page/cancel/explain/export/
  metadata/transactions/save-edits are all interface methods. `MysqlDriver` implements the same
  contract; the shared SQL helpers (splitter, classifier, filters, keyset paging, edit planner)
  take a dialect.
- **Long-lived cursors, not long-lived transactions:** streaming SELECTs use server-side cursors
  (`DECLARE … CURSOR` + `FETCH FORWARD n`), each fetch on a short checkout from the pool. Cursor
  sessions idle-timer out and are re-`DECLARE`d on demand, so a half-scrolled million-row result
  never pins a connection or holds snapshots open.
- **Cancellation stays inside the driver:** a protocol `CancelRequest` is sent outside the pool
  by the Postgres driver; the service layer just calls `cancel(sessionKey)`.
- **SQL classification is ergonomics, not security.** UI pre-flight blocking is a convenience; the
  real read-only guarantee is the *engine* connection setting (see §5).

## 2. Project structure

```
src/
  shared/                     # contracts shared by all layers (no node/browser deps)
    models/                   # connection, result, explorer, history, settings, editor, txn
    ipc/                      # channel names + typed request/response contract
    sql/                      # splitter (quotes/$$/nested comments), classifier,
                              # formatter (sql-formatter wrapper), edit planner
  main/
    database/
      DatabaseDriver.ts       # the driver abstraction
      PostgresDriver.ts       # pg implementation: cursors, cancel, explain, export, txns
      SqliteDriver.ts         # SQLite: SqliteProcess (one process, one job at a time),
                              # sqliteWorker (what runs in it), sqliteMetadata
      metadata.ts             # catalog queries (schemas/tables/views/funcs/seqs/types/…)
      errors.ts               # PG error → QueryErrorInfo (sqlstate/position/detail/hint)
      ssh.ts                  # ssh2 tunnel
      sqliteDesign.ts         # table designer for SQLite: load, check (planning: shared/design/sqliteDesign.ts)
      sqliteSnapshot.ts       # schema diff for SQLite: read a file (comparing: shared/diff/sqliteDiff.ts)
      postgresExport.ts       # streaming CSV/TSV/JSON export, all engines
      exportFile.ts           # a file that appears only when complete
      exportClipboard.ts      # the clipboard as an export's target
      exportTables.ts         # several tables, a file each, from one snapshot
      postgresImport.ts       # streaming CSV/JSON import via COPY FROM STDIN
      driverRegistry.ts
    services/                 # app services (one per domain)
    persistence/              # JsonStore, CredentialStore (safeStorage), secretCrypto
    ipc.ts                    # all IPC handlers
    index.ts                  # app bootstrap
  preload/                    # contextBridge — typed window.api
  renderer/src/
    components/               # ConnectionSidebar, ExplorerPanel, SqlEditor, ResultTable,
                              # CellEditor, CommandPalette, dialogs, toolbar, status bar
    state/                    # zustand stores (connections, editor, explorer, settings, ui)
    lib/                      # shortcuts registry, completions, api wrapper, clipboard
    styles/                   # dark/light theme, dense IDE design system
tests/
  unit/                       # splitter, classifier, planner, formatter, errors, store,
                              # secretCrypto, services — 67 tests
  integration/                # driver, readonly, edits, metadata — 37 tests vs real PG
scripts/
  dev-postgres.sh             # disposable dockerized PG 16 for integration tests
  dev-mysql.sh                # disposable dockerized MySQL 8.4 for integration tests
  full-app-check.js           # headless boot check (API bridge + React mount)
compose.yaml
```

## 3. Technologies

| Area | Choice |
|---|---|
| Shell / build | Electron 41, electron-vite 5, TypeScript 5.7 (strict), Vite 7 |
| UI | React 19, zustand 5, lucide-react, react-resizable-panels |
| Editor | CodeMirror 6 (`lang-sql` PostgreSQL / MySQL / SQLite dialects, autocomplete, lint) |
| Results grid | **react-data-grid** (virtualized, editable) |
| DB drivers | `pg` (node-postgres), `mysql2`, Node's built-in `node:sqlite` |
| Formatting | `sql-formatter` (postgresql / mysql / sqlite dialects) |
| SSH tunnel | `ssh2` |
| DnD | `@dnd-kit` |
| Tests | Vitest 4 (unit + real PostgreSQL, MySQL and SQLite integration) |

## 4. How database connectivity works

### PostgreSQL

- **Options:** host, port, database, user, password, SSL mode (`disable`/`prefer`/`require`/
  `verify-ca`/`verify-full` + root cert), connect timeout, optional **SSH tunnel** (password or
  key auth) — all captured in the connection form with a live **Test Connection** (latency shown).
- **Connect:** tunnel (if configured) → `pg.Pool` per connection with
  `default_transaction_read_only` injected via server options for read-only connections
  (see §5). Password is fetched from the credential store at connect time and never serialized
  over IPC to the renderer.
- **Execution:** statements are split with a quote/dollar-quote/nested-comment-aware splitter.
  SELECT/`RETURNING` results stream through a **server-side cursor** (first page ~500 rows, more
  on demand — a million-row query never loads into memory and the UI stays interactive).
  DML/DDL run directly and report `rowsAffected`.
- **Cancel:** driver sends the protocol's `CancelRequest`, which takes no connection slot and so
  works on a full server; the running fetch aborts with SQLSTATE `57014` and the pool stays usable.
- **Disconnect:** running queries are cancelled and every connection is closed; a reconnect waits
  for that, so one saved connection never holds more than *pool size* server connections.
- **Errors:** PG fields (`SQLSTATE`, `position`, `detail`, `hint`, `context`) are surfaced in the
  result pane; `position` is underlined in the editor.

### MySQL

Pick **MySQL** as the engine in the connection form (port 3306; the database is optional, since
every database the user can see is listed). Tested against MySQL 8.4; MariaDB is untested.

- **Connect:** host, port, user, password, SSL mode (`prefer` falls back to plain TCP when the
  server has no TLS; `verify-*` checks the certificate), SSH tunnel. Test Connection shows the
  server version. `LOAD DATA LOCAL` is turned off, so a server can never read your files. Without
  TLS, MySQL 8's default login may ask the client to accept the server's key; the app does so only
  when the database host is this machine (or the far end of the SSH tunnel), because over a network
  someone in between could use it to read the password. Elsewhere, use SSL mode `require`.
- **Explorer:** databases → tables, views, functions, procedures; columns, indexes, foreign keys,
  constraints and triggers; table search; the structure view shows the server's own
  `SHOW CREATE TABLE`.
- **Scripts:** the splitter knows backticks, `#` and `-- ` comments, backslash escapes,
  `/*! … */` executable comments and `DELIMITER` lines; a `CREATE PROCEDURE/FUNCTION/TRIGGER/EVENT`
  body (`BEGIN … END`) stays one statement even without `DELIMITER`. Format uses the MySQL dialect.
- **Results** stream on a connection of their own, paused between pages (MySQL has no scrollable
  cursors); a page behind the stream re-runs the query and skips to it. **Stop** sends
  `KILL QUERY` from a separate connection. `CALL` shows the last result set and says how many came
  back. Errors read like the `mysql` client (`ERROR 1064 (42000): …`) and the editor marks the spot.
- **`USE db`** carries over to later statements: the driver sets each pooled connection to the
  chosen database before use. It applies to every tab on that connection, and the title bar
  keeps showing the configured database. Other session state (`SET`, user variables, temporary
  tables, `LOCK TABLES`) lasts for that statement only, unless you are inside a transaction
  (Begin Txn), which keeps one connection. `SET autocommit` is refused for the same reason: use
  Begin Txn or `START TRANSACTION`.
- **Transactions:** Begin / Commit / Rollback, also typed as `START TRANSACTION`, `COMMIT`,
  `ROLLBACK`. DDL commits an open transaction in MySQL, even DDL that then fails, and a deadlock
  rolls it all back; the app notices either and says which. Inside a
  transaction a result is read into memory (up to 100,000 rows) because the transaction's one
  connection must stay free for the next statement.
- **Table tabs:** filters, keyset paging by the primary key (or a unique NOT NULL key), server-side
  sort with NULLs placed as in PostgreSQL, cell edits, adding and deleting rows on tables with a
  primary key (new rows are read back by key, `AUTO_INCREMENT` included), CSV/JSON/TSV export.
  Binary values show as `0x…` and are not editable.
- **Import** (CSV, TSV, JSON, JSON lines into an existing table, append or replace) uses the same
  dialog as PostgreSQL. Rows go in as multi-row `INSERT`s of up to 1,000 rows in one transaction
  (a savepoint inside yours), so a failed or stopped import adds nothing; `LOAD DATA LOCAL` stays
  off. It runs in strict mode (`STRICT_ALL_TABLES`, the session's own mode is restored after), so a
  value that doesn't fit is an error even on servers that would store 0 with a warning. Errors
  name the file line, also for errors MySQL reports without a row (NULL into NOT NULL, duplicate
  keys, foreign keys). `true`/`false` fill BOOLEAN columns, digits fill BIT columns and
  `0x…` fills binary columns, as the grid shows them; a JSON key that is missing takes the column
  default. Replace deletes with `DELETE` (it is refused while other tables' rows reference the
  rows). InnoDB moves `AUTO_INCREMENT` past imported ids by itself.
- **Query plans:** Explain uses `EXPLAIN FORMAT=TREE` and Explain Analyze `EXPLAIN ANALYZE`
  (MySQL 8.0.18+), shown in the same plan view as PostgreSQL plans: steps, cost or own time, rows
  per loop against estimates, and hotspots (a filtered table scan that discards most rows, a sort
  of many rows MySQL can't read in index order (filesort), a temporary table, a nested loop's
  inner side run many times, estimates far off). Explain Analyze runs the statement
  inside a transaction (or savepoint) that is rolled back. A single-table `UPDATE` or `DELETE`,
  which the tree format can't show, comes from the classic `EXPLAIN` with row estimates only.
  `EXPLAIN ANALYZE …` typed in the editor shows as a plan too, and tree plans pasted from the
  `mysql` client open with **Open Query Plan from Clipboard**.
- **Table designer** (MySQL 8.0.16+): the same dialog as for PostgreSQL, with MySQL's types,
  `AUTO_INCREMENT`, `ON UPDATE` (typed after the default), unique keys, FULLTEXT and SPATIAL
  indexes and index lengths. MySQL can't roll back a table change, but one `ALTER TABLE` is all or
  nothing, so every change goes into one. A second FULLTEXT index, or a foreign key added again
  under the name just dropped, needs a statement of its own: the review says so, and if a later
  statement fails the error says what stays. A changed column is written back with its whole
  definition from `SHOW CREATE TABLE`, so character set, `INVISIBLE`, SRID and the rest are kept.
  Changes run in strict mode, so a value that doesn't fit a new type stops the change instead of
  being cut; decimals can still be rounded. It is refused while a transaction is open, which the
  change would otherwise commit. Engine and collation are shown, not edited; MySQL can't rename
  checks and foreign keys.
- **Schema diff** (MySQL 8.0.16+): right-click a database → **Compare with…**, or *Compare Schemas…*
  in the palette. It compares tables, views, functions, procedures, triggers and events of two
  databases, on one connection or two. Not counted as differences: `AUTO_INCREMENT` counters,
  `DEFINER`, column order, names of checks and foreign keys, and the database's own name in code
  (`shop.orders` becomes `shop_copy.orders`; text in strings is left alone, dynamic SQL too).
  Untick what you want to leave as it is, then **Apply** runs the rest from the dialog. MySQL
  commits every statement by itself, so if one fails the dialog lists what was applied, what failed
  and what did not run, and compares again. A changed trigger, routine or event has to be dropped
  first; if creating the new one fails, the old one is put back, or its code is shown when your
  account may not create it. Each keeps the `sql_mode` (events
  also the time zone) it was written under, and you become its definer. Applying is refused if the
  target changed since the comparison, while a transaction is open, and on read-only connections.
  *Copy script* gives a script for the `mysql` client. MySQL hides triggers, events and routines
  from accounts without the privilege for them: the dialog says so, and what only the other side has
  is then not listed and never dropped. A foreign key's columns change at both ends or not at all.
  Different storage engines, partitions and
  virtual/stored columns are listed for you to do by hand.

### SQLite

Pick **SQLite** as the engine and **Browse…** to a file; there is no host, user or password.

**Schema diff**: right-click a file's `main` → **Compare with…** and pick the other file's connection. It
compares tables, indexes, views and triggers. Not counted as differences: comments, spacing, quoting,
column order, constraint names, and whether a key stands with its column or below the list. Untick what
you want to leave as it is, then **Apply** the rest or **Open in editor** as a script. Everything runs in one
transaction: if a statement fails, or a view, trigger or foreign key would break, nothing is changed.
A simple new column is added in place; any other change to a table, dropping a column too, rebuilds it as the table
designer does, with the source's own definition. What only the target has (tables, columns, keys, checks,
indexes, views, triggers) stays unless you tick *Drop what only the target has*. A key or check that the source has in
another version (the same name, or the same kind on the same columns) is replaced, and the notes say so. Columns keep their
place and new ones come last. Applying is refused if the
target's structure changed since the comparison, while a transaction is open, and on read-only connections.
Virtual tables (full-text search, R-Tree) and definitions the app can't read with certainty are named but not compared.
A missing file is an error, never silently created: **New file…** makes an empty database, and
never replaces a file that is there. The SQLite version is the one inside Electron (3.51).

- **Processes:** SQLite runs in processes of its own, so a slow query never freezes the window.
  One runs everything that may write, and everything while a transaction is open. Up to four
  read-only ones run queries, table pages and exports, and end when idle.
- **Stop** ends the process that runs the statement. The file stays whole: SQLite undoes a
  half-written change the next time it is opened, which the app does at once. Stopping a
  statement *inside an open transaction* rolls that transaction back, and the app says so.
  With `journal_mode` MEMORY, SQLite could not undo a half-written change, so Stop is refused there.
- **Busy files:** if another program has the file locked, a statement waits up to 5 seconds and then
  says so. A Commit that meets a lock keeps your transaction open, so you can try again. No result
  keeps the file locked while you look at it.
- **Results** show 64-bit integers exactly and BLOBs as `0x…`. Pages past those read along with the first
  run the query again. Table tabs page by primary key, or by `rowid` for tables without one, and
  sort NULLs last as elsewhere in the app.
- **Editing rows** works by primary key or `rowid` (shown as the first column). A number typed into a
  column without a type is stored as a number if the cell held one. BLOB and generated columns can't be edited.
- **Filters:** `=` finds a number stored as a number or as text. *contains* and the like ignore case for
  ASCII letters only.
- **Transactions:** Begin/Commit/Rollback, and **One transaction** also covers table changes. It refuses
  `VACUUM`, `DETACH` and PRAGMAs that SQLite ignores inside a transaction (such as
  `foreign_keys`) before anything runs. `ATTACH`, temporary tables and PRAGMA settings last until you
  disconnect or stop a statement in the writing process.
- **Import** (CSV, TSV, JSON, JSON Lines into an existing table, append or replace) runs in a process of
  its own, so other tabs can go on reading; other changes to the file have to wait. Past about 256 MB of
  changes it locks readers out too until it ends (not with `journal_mode` WAL). Inside your
  open transaction it joins that and undoes only itself when it fails or is stopped. An error names the
  line, and for a foreign key the missing row; in a table that refers to itself, a row must come after the
  one it refers to. An `id` column is filled from the file. SQLite takes text into number columns: the
  import does so too, and tells you how many values and where the first one is. In a column without a
  type `42` becomes a number and `007` stays text.
- **Query plans:** Explain shows SQLite's steps as a tree, marking full scans, sorts, and temporary structures
  and indexes. SQLite gives no costs, row counts or times, and has no Explain Analyze. A plan
  copied from the `sqlite3` shell opens too.
- **Foreign keys** are enforced (as if `PRAGMA foreign_keys = ON`); other programs may not do so.
- **Errors** mark their place in the editor when SQLite's message is enough to find it.

## 5. How read-only mode works (three layers)

1. **Engine guarantee (the real one):** read-only connections set
   `default_transaction_read_only=on` on the server options of every pooled client. PostgreSQL
   itself rejects INSERT/UPDATE/DELETE/TRUNCATE/DROP/ALTER/CREATE with `42501
   cannot execute … in a read-only transaction` — even if SQL arrives by any other path through
   this connection. Transactions are begun `READ ONLY` as well.
2. **Driver pre-flight:** the driver rejects obviously-mutating statements before they are sent,
   with a clear explanation. This is a UX guard, not the security boundary.
3. **UI status:** sidebar dot, tab badge, status-bar `READ ONLY` chip, and read-only result grids.
   Integration tests verify layer 1 *at the engine* (writes actually fail with 42501).

On **MySQL**, every pooled connection runs `SET SESSION TRANSACTION READ ONLY` as it opens and
transactions start `READ ONLY`; MySQL 8 then refuses writes and DDL alike
(`ERROR 1792 (25006)`). The driver also refuses `SET … READ WRITE` on such a connection.

On **SQLite**, the file itself is opened read-only (`mode=ro`), so SQLite refuses every write to it. The
driver also blocks `VACUUM INTO` and temporary tables, which would write elsewhere. After a crash of
another program, a file may need a repair that only a read-write connection can do; the app says so.

## 6. How result editing works

- **Safety plan first.** After each SELECT, the main process builds a `SafeEditPlan`: it resolves
  the single underlying table and its primary key from the catalog (CTEs/joins/aggregates/views/
  computed columns → plan rejected with an explicit reason; the grid renders read-only). Never
  guesses a target row.
- **Pending-changes model.** Cell edits (double-click; type-aware editors for boolean/numeric/
  date-time/JSON/long text; `NULL` support; Enter confirms, Esc cancels) accumulate in a diff
  panel: `name: John → John Smith`. Nothing is written until **Save Changes**.
- **Save.** Per edited row, a fully **parameterized** `UPDATE "schema"."table" SET "col"=$1, …
  WHERE "pk"=$n` executes through the driver (zero string concatenation); `rowsAffected === 1`
  is verified per row. Optionally the whole batch runs in one transaction (Commit/Rollback from
  the toolbar; transaction state always visible).

## 7. How connections/groups/tags are persisted

- All app data lives as JSON in the OS user-data dir (`app.getPath('userData')`), written
  atomically (temp file + rename) by `JsonStore`: connections, groups (unlimited nesting), tags,
  colors, UI prefs, workspace state, history, saved queries.
- **Passwords are never in that file.** `CredentialStore` encrypts via Electron
  `safeStorage` (macOS Keychain / Windows DPAPI / libsecret) and stores only `{cipher, blob, iv}`
  against a `secretId`; if no OS keychain is available the store is in-memory only and the user is
  told — there is no plaintext fallback. A password is on disk as soon as its connection is saved.
  On Linux desktops Chromium doesn't recognise (niri, sway, Hyprland, i3, …) the app asks for the
  Secret Service keyring itself; `--password-store=…` overrides that. The abstraction is mockable (unit-tested).
- Recent connections, expanded tree state, and per-tab state (SQL, connection, results, scroll)
  are part of the same persisted workspace.

## 8. Installing and running the app

**Install (Linux x64)** from the [latest release](https://github.com/mohammaddan/open-db-grid/releases/latest):

- **AppImage** (`OpenDBGrid-<version>-x86_64.AppImage`): make it executable and run it. It updates
  itself: new versions download in the background and install when you click
  *Restart to update* in the status bar. Requires FUSE (present on most desktop distros).
- **.deb** (`opendbgrid_<version>_amd64.deb`): `sudo apt install ./opendbgrid_<version>_amd64.deb`.
  The app tells you when a new version is out; install it the same way.

Update checks can be turned off in **Settings → Updates**. What changed in each version is in
[CHANGELOG.md](CHANGELOG.md) and on its release page.

**From source:**

```bash
npm install
npm run dev          # dev mode (electron-vite)
npm run build        # production bundles in out/
npm run build:deb    # build Ubuntu/Debian .deb package in dist/
npm run build:linux  # build .deb and .AppImage packages in dist/
npm start            # run the built app
npm run typecheck    # both tsconfig.node.json + tsconfig.web.json
```

On first run, use the sidebar (**New Connection**, `Ctrl+Shift+N`) — host/port/user/password,
SSL, SSH tunnel, read-only flag, color, tags, group; for SQLite just the file. Double-click a table in the explorer to
browse its data; `Ctrl+Enter` executes SQL in the active tab.

**Query plans**: **Explain** (`Ctrl+Shift+E`) and **Explain Analyze** (`Ctrl+Shift+A`) show the plan
as a tree: each step's own time (or cost) as a bar and a share of the total, actual vs estimated
rows, loops, and the selected step's details (filters, index conditions, buffers). Hotspots are
flagged: slow steps, row estimates off by 10× or more, full scans whose filter discards most
rows, sorts/hashes that spill to disk, and nested loops with many iterations. Parallel workers
are counted once. Analyze of INSERT/UPDATE/DELETE runs in a transaction that is rolled back. A
typed `EXPLAIN …` (text or JSON) gets the same tree, **Text** shows the plain plan, and the
command palette's **Open Query Plan from Clipboard** opens a plan copied from psql, logs or
another tool.

**Import data**: right-click a table in the explorer → **Import Data…** (or the command palette
with a table tab open). CSV/TSV, JSON arrays and JSON Lines; the delimiter, header row and BOM
are detected, columns are matched by name and can be remapped or skipped. Rows are streamed
into the table with `COPY` in one transaction — if any row fails, nothing is added and the
error names the file line and column. Inside an open transaction the import joins it. Imported
ids move the table's sequence forward. About 1M rows in 2 s on a local server.

**Rows that exist already**: besides adding rows or deleting the old ones first, an import can
**update rows that exist and add new ones**, or **skip rows that exist**. The primary key or a unique
key says which row is which. Only the columns imported from the file change; other columns, and rows
that are not in the file, stay as they are. A NULL or empty cell overwrites the old value unless you
tick **NULL in the file keeps the old value**; a key that a JSON object doesn't have never does. The
summary counts rows added, updated, already the same and skipped. A row without a key, or the same key
twice in the file, stops the import and names the lines. The file is loaded into a temporary table
first, then matched in the same transaction, so a failed row or **Stop** changes nothing. This needs the
`TEMP` privilege on PostgreSQL and `CREATE TEMPORARY TABLES` on MySQL, where the table must also have
transactions (not MyISAM).

**New table from a file**: right-click a schema, a database or its Tables folder → **New Table from
File…** (or the command palette). The app reads the whole CSV, TSV or JSON file and suggests a table
name, and for each column the narrowest type that changes no value: whole number, decimal, floating
point, true/false, date, date and time (with zone on PostgreSQL) or text. JSON can be
chosen for a column but isn't suggested: a database may reorder its keys and drop repeated ones. `00123`, `+49…`,
numbers with more digits than the type holds and dates like `03/04/2025` stay text, and the dialog
names the line that made a column text. Rename or skip columns, change types, choose the primary key
(suggested when an `id` column only goes up), and read the `CREATE TABLE` before anything runs.
**Create and import** is all or nothing: after a failed row or **Stop** there is no new table. An
existing table is never replaced. PostgreSQL and SQLite do it in one transaction, or inside yours;
MySQL saves `CREATE TABLE` at once, so the app drops the table it made when the import fails, and
refuses while a transaction is open, because it would be committed.

**Table designer**: **Edit** in a table's structure view, right-click a table → **Edit Table…**,
or right-click a schema / its Tables folder → **New Table…** (both are in the command palette
too). Add, rename and drop columns; change a type (with an optional `USING` conversion),
default, NOT NULL or comment; add primary keys, unique, check and foreign-key constraints;
create, rename and drop indexes (unique, method, partial `WHERE`). **Review SQL** shows exactly
what will run, with warnings for changes that lock or rewrite a large table. **Apply** runs it
in one transaction — a failure changes nothing and names the statement — or **Open in editor**
copies it as a script. A rename is always a `RENAME`, never a drop and re-add, and nothing uses
`CASCADE`. Applying refuses if someone changed the table since the designer loaded it, and gives
up after a few seconds (adjustable) if another session holds a lock on the table. On a table
with rows, new indexes can be built `CONCURRENTLY` and new foreign keys checked after the
commit, so writes are blocked only briefly. Inside an open transaction the change joins it.
Drops and type changes follow Settings → Safety; read-only connections cannot change tables.

On SQLite the designer also reorders columns. Names, simple new columns and unused columns change in
place; anything else rebuilds the table (a new one is made, the rows copied, the old one replaced), and
the review says so. A rebuild keeps indexes, triggers, `rowid` values, the `AUTOINCREMENT` counter and comments in the
definition, and leaves rows of other tables that refer to it alone. Before saving, the app counts the rows and
checks foreign keys, views and triggers: if the change would break one, nothing is changed. A rebuild copies every row
(about as much free disk space as the table), cannot run inside an open transaction, and drops the table's `ANALYZE` statistics.
Views, virtual tables and definitions the app can't read with certainty are not changed.

**Schema diff** (PostgreSQL; for MySQL and SQLite see §4): right-click a schema → **Compare with…**, or *Compare Schemas…* in the palette.
Pick a target (the schema to change) and a source (what it should look like), on one connection or
two, and see every table, view, materialized view, function, sequence and enum type that differs,
side by side as SQL. The migration script makes the target match: one transaction in dependency
order, with views, triggers and foreign keys taken off a changing column and put back. What only the
target has is left alone, its drops listed as comments, unless you tick *Drop what only the target
has*. Nothing runs from the dialog: the script opens in an editor tab on the target connection,
where the usual safety checks apply (dropping a column now counts as destructive there too, as
in the designer). Differences PostgreSQL cannot change in place (a removed enum
value, a new generated expression) are listed for you to do by hand.

**One transaction**: the **One txn** button next to Run All (per tab; the default is in
Settings → Editor, or toggle it from the palette) runs a script (or a selection of several statements) as one transaction: every
statement is committed together, or nothing if one fails, and the error names the statement.
Inside your open transaction it runs under a savepoint, so a failure undoes only the script.
Put a `-- @block` line before a statement to start a block: a failed block is undone on its own,
the run stops there, and the blocks before it wait in an open transaction for you to commit or
roll back from the toolbar. Statements PostgreSQL refuses in a transaction (`CREATE INDEX
CONCURRENTLY`, `VACUUM`, `CREATE DATABASE`, …) are named before anything runs, and a script with
its own `BEGIN`/`COMMIT` runs as written. Locks are held until the script ends.

On MySQL this covers changes to data only. MySQL commits at once on `CREATE`, `ALTER`, `DROP`,
`TRUNCATE`, `LOCK TABLES` and the like, so a script with one of those (temporary tables aside) is refused
before anything runs. A procedure or prepared statement can still end the transaction from inside: the
script stops there and the app says that changes may be saved. Changes to tables without transactions
(MyISAM) can't be undone, and a failed run says so. After a deadlock MySQL undoes the whole
transaction, also what you did in it before the script. While a script runs in your open transaction,
your other tabs on that connection wait for it; if that transaction is then gone, what waited is not run. A `SELECT` in a script is read to its end.

**Production tint**: while the active tab runs on a production connection, a band in the
connection's color crosses the top of the window, a frame goes around it, and the title bar and
status bar say PRODUCTION (red when the connection keeps the default color). Production tabs keep
a colored top edge. A `prod` or `production` tag tints the window too, though only the
Production box makes risky statements ask first. Read-only connections get a quiet READ-ONLY
label. Settings → Appearance switches between band and frame, band only, or off. Below 1380px the
less-used toolbar buttons show only their icons.

**Keyset paging**: table tabs order their rows by the table's key (the primary key, or a unique
index on NOT NULL columns), so every page holds the same rows each time and nothing is repeated
or skipped when the table changes between pages. Next, previous, first and last start from the
key of the page next to them, so page 20,000 of a large table loads as fast as page 1; a page
you jump to without having seen the ones near it uses OFFSET once, still in key order. Clicking
a column header sorts the whole table on the server (NULLs last ascending, first descending; the
key breaks ties), not only the rows on screen. The footer says how pages are ordered, or
"no key: pages use OFFSET" for tables and views without a key.

**Exports** (CSV, TSV, JSON) from a query tab hold the whole result, not only the loaded rows. From a table tab
you choose: **all rows**, with the tab's filters and sort, or this page only. The rows come from one read, so changes
made meanwhile neither repeat nor skip any. The toolbar shows the progress and a Stop button. The file appears only
when it is complete: a stopped or failed export leaves nothing, and a file of that name stays as it was. Inside
your open transaction an export includes its uncommitted changes, and the transaction's other statements, Commit too, wait
until it ends. There, a MySQL query tab exports its first 100,000 rows and says how many are missing; a table tab
has them all. SQLite can't interrupt a sort inside a transaction, so Stop waits for it; and
while it exports, saving changes to the same file may have to wait and fail as busy (not with `journal_mode` WAL).

**Copy to the clipboard**: tick rows in the grid, click CSV, JSON or TSV and choose **Copy to clipboard**: only the
selected rows are copied, as the grid shows them (column order, sort and unsaved changes). With nothing ticked, the menu
offers all rows, up to 50 MB; stopped, failed or too large, the clipboard keeps what it had.

**Export Tables…** (right-click a schema, a database or its Tables folder, or the command palette) saves several tables into
a folder, one file each, named after the table (`a/b` becomes `a_b.csv`; names that differ only in case get a number). Views and
PostgreSQL partitions are listed but not ticked. All tables are read as of the same moment, in one read-only
transaction, so it is refused while your own transaction is open. MySQL tables without transactions (MyISAM) can't be
read that way; the summary names them. If files with those names exist, nothing is written until you agree to replace them. A
table that can't be read, or stays locked for 5 seconds, is left out and named, and the others go on; a full disk or a lost
connection ends the export. Stop keeps the files that are finished. While it runs on PostgreSQL, `TRUNCATE`, `DROP` and `ALTER`
of the chosen tables wait for it, as with `pg_dump`. It saves rows only: no table definitions and no `INSERT` scripts.

In CSV and TSV an empty cell is
NULL and `""` is empty text, as in PostgreSQL's own CSV, so the app's import brings back what was exported;
Settings → Results can write the word `NULL` instead, which is imported as text. PostgreSQL values are the
server's own text (arrays `{1,2}`, bytea `\x00ff`), binary values of MySQL and SQLite `0x…`. Limits: a NULL in
a file with a single column is a blank line, which the import skips; MySQL geometry can't be imported; MySQL
rounds FLOAT when it prints it; a SQLite column without a type turns the text `42` into a number;
inside a MySQL transaction, a JSON `null` is exported as NULL and very large numbers inside JSON may lose digits.

**Suggestions** in the query editor: after a table's name or alias and a dot (`p.` in `select p. from parcel p`) the
menu lists that table's columns with their types, read from the database when needed, so the explorer doesn't have to be
opened first. After `FROM`, `JOIN`, `INTO` and `UPDATE` it searches the
database's tables. Elsewhere it lists the columns of all tables in the query, the aliases, tables (from the third
letter) and keywords. After a schema and a dot it lists the schema's tables and views. Columns of subqueries and CTEs
aren't suggested. The letters only have to come in order: `walletshipm` finds `walletorder_shipment`.
`Enter` or `Tab` takes the chosen suggestion.

**Settings** (`Ctrl+,`, the gear in the toolbar, or the command palette): editor font and tab
size, rows per page, the "load more" row limit and NULL in exports, SQL formatting with a live preview, safety
confirmations, keyboard shortcuts, theme and updates. Changes apply immediately.

**Keyboard shortcuts** (Settings → Shortcuts): every command is listed with its keys. Click **+**
and press a combination to add one; a key another command uses asks before moving it, and keys
needed for typing or editing (plain letters, Ctrl+C/V/X/Z…) are refused. Shortcuts work in the
SQL editor too; the editor keeps its own text keys (find, comment, move line…) unless you give
one to a command. Only your changes are saved, so new default keys still arrive with updates.
Hints in the toolbar, tooltips and command palette always show the keys in effect.

## 9. Running the tests

```bash
npm run test:unit                    # 470 unit tests (no external deps)

npm run db:up                        # dockerized PostgreSQL 16 on 127.0.0.1:54329
npm run db:mysql:up                  # dockerized MySQL 8.4 on 127.0.0.1:33069
npm run test:integration             # 600 tests: 207 PostgreSQL, 194 MySQL, 199 SQLite
npm run db:down
npm run db:mysql:down

npm test                             # everything (integration auto-skips without a database;
                                     #   override with ODG_TEST_PG_URL / ODG_TEST_MYSQL_URL,
                                     #   REQUIRE_PG=1 / REQUIRE_MYSQL=1 fail instead of skipping)
```

The SQLite tests need no server, but Node 24: the version Electron runs.

Integration coverage: connect/test, cursor paging (10k rows), keyset paging of table tabs (1M rows, sort, composite keys), cancellation, read-only enforcement
*at the engine*, safe-edit save + transaction commit/rollback, row insert/delete, export
correctness, import (100k typed rows, error lines, cancel, sequences, transactions), query plans (text/JSON
parity, parallel timing, spill and scan hotspots), catalog metadata, error `SQLSTATE` reporting, table-open and query-result
performance (background counts, connection-pool limits). MySQL: explorer and structure, streamed
paging forward and back, `KILL QUERY` (also on `SLEEP`), pooled-connection reuse, `CALL` result sets, `USE`, error codes and positions,
read-only enforcement by the server, transactions, implicit commits (failed DDL too), deadlocks, keyset
paging and sort, filters (a `?` in values and names), edits with `AUTO_INCREMENT` read-back, export,
import (100k typed rows, error lines with and without a row from MySQL, foreign keys, JSON, strict
mode on lenient sessions, cancel inside a transaction), query plans (tree, ANALYZE, classic fallback, rollback of ANALYZE), and the table designer (a
comment-only change on every kind of column leaves the rest of the table's DDL identical, combined changes, failure
without strict mode, partial failure, stale tables, open transactions, lock timeout, cancel), and the schema diff (apply the plan, compare again,
find nothing: whole databases, foreign keys whose columns change type, collations, trigger order, stored `sql_mode`; left-out
objects, a limited account, a failure halfway, a changed target). SQLite, on real temporary files: missing,
junk and new files, read-only, files locked by another program, stopping (a query, a waiting statement, inside a
transaction, halfway through a 300k-row update), paging over mixed types and NULLs, tables without `rowid` or primary key, edits, export,
import (100k typed rows, error lines, triggers that end the transaction, stopping with and without a transaction), query plans, and the table designer (14 kinds of tables rebuilt
exactly as they were, child rows, counters, triggers and views kept, refused changes that leave the file as it was, stale
tables, locks, Stop, open transactions, attached and temporary tables), and the schema diff (apply, compare again, find nothing: 22 kinds of change
and random pairs of files, rows and counters kept, refused changes, full-text tables, attached files).

Headless sanity check (CI): `xvfb-run -a electron scripts/full-app-check.js --no-sandbox` —
verifies the real main process boots, the IPC bridge is present, and React mounts.

## 10. Keyboard shortcuts

Defaults below; change them in Settings → Shortcuts. The command palette (`Ctrl+Shift+P`)
lists every action with its current keys.

| Action | Keys |
|---|---|
| Execute current statement | `Ctrl+Enter` |
| Execute entire script | `Ctrl+Shift+Enter` |
| Execute selected SQL | `Ctrl+Alt+Enter` |
| EXPLAIN selected statement | `Ctrl+Shift+E` |
| EXPLAIN ANALYZE | `Ctrl+Shift+A` |
| Format SQL | `Ctrl+Shift+F` |
| New query tab | `Ctrl+T` |
| Close tab | `Ctrl+W` |
| Command palette | `Ctrl+Shift+P` |
| Search connections | `Ctrl+F` (sidebar) |
| New connection | `Ctrl+Shift+N` |
| Refresh explorer | `Ctrl+Shift+R` |
| Query history | `Ctrl+Shift+H` |
| Begin / Commit / Rollback | toolbar + palette |
| Edit table / New table / Compare schemas | palette + explorer menu |
| Settings | `Ctrl+,` |

## 11. Known limitations

- **MySQL:** query results don't link foreign-key cells to their tables (table tabs do). MariaDB is untested.
- MySQL session state (`SET`, user variables, temporary tables) lasts one statement outside a
  transaction, or one script with **One txn**; see §4.
- **Not yet for SQLite** (hidden for SQLite connections): Explain Analyze. Encrypted files (SQLCipher), extensions and files over SSH are not supported.
- SQL Server awaits a driver implementation (the interface is ready).
- SSH tunnels support password + key-file auth (no agent forwarding or 2FA prompts yet).
- Query cancellation is statement-level; `pg_terminate_backend` is not
  exposed.
- Import reads UTF-8 CSV/TSV/JSON, one file at a time; no Excel files. Updating existing rows needs a
  primary or unique key on whole columns, and never deletes rows that the file doesn't have. Two rows that
  swap a unique value (each takes the other's email) are refused as a duplicate. A new table from a file gets no foreign keys or auto-increment.
- On MySQL, quitting the app (or a crash of it or the server) while a table is created from a file
  can leave the new table behind, empty: quitting waits at most 4 seconds for the cleanup.
- Safe editing requires a single source table with a discoverable PK; CTEs/joins/aggregates/views
  render read-only with an explicit reason rather than being guessed.
- Results are page-cached in the renderer (rows fetched so far, up to the limit in Settings →
  Results); unbounded scrolling relies on the cursor + "Load more" rather than one continuous
  infinite scroll.
- Each connection keeps at most *pool size − 2* query results on an open cursor. Older ones
  release their connection; "Load more" on them re-runs the query with `OFFSET`, so a query
  without `ORDER BY` may return rows in a different order.
- Large unfiltered tables (≥ 200k rows) show an estimated total (≈) from table statistics.
- Jumping to a very deep page of a huge table is slow (`OFFSET` paging).
- The table designer covers columns, keys, checks and indexes; partitions, triggers, policies,
  storage options and, except on SQLite, column order are not edited there.
- The schema diff matches by name, so a renamed table or column shows as one removed and one added.
  It compares databases of one engine, not MySQL with PostgreSQL, and never the rows in them. For PostgreSQL it does not compare partitions, row security policies, domains, composite types, aggregates,
  foreign tables, privileges or owners, and needs PostgreSQL 10 or later.
- Linux builds only (AppImage, .deb); macOS and Windows packages are not published yet.
- Single-window workspace (no detachable result panes).

## 12. Recommended next features

1. **Excel files** for import and export.
2. **macOS and Windows packages** (signed), using the same auto-update pipeline.
