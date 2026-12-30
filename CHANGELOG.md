# Changelog

What changed in each version. The release pages on GitHub are filled from this file:
every version needs its own `## [version] - date` section before it is tagged.

## [0.36.5] - 2026-12-30

### Added
- **Tab picks a suggestion:** in the query editor, `Tab` now inserts the chosen suggestion, like `Enter`. With no menu open it still indents.

### Fixed
- **Find/replace colours:** the find/replace panel in the query editor now follows the theme, and so do the marked matches.
- **Text fields on light themes:** a text field no longer turns dark blue while you type in it.

## [0.36.4] - 2026-12-30

### Changed
- **Suggestions match skipped letters:** `walletshipm` now suggests `walletorder_shipment`. The letters only have to come in order, in upper or lower case, and closer names come first. Works on PostgreSQL, MySQL and SQLite.
- **Tables anywhere in a query:** the menu suggests tables from the third letter wherever you type, not only after `FROM`, `JOIN`, `INTO` and `UPDATE`.

## [0.36.3] - 2026-12-30

### Fixed
- **Column suggestions through aliases:** typing `p.` in `select p. from parcel p` now lists the columns of `parcel` with their types, also in joins, subqueries, `UPDATE` and `DELETE`. The table no longer has to be opened in the explorer first. Works on PostgreSQL, MySQL and SQLite.
- **Table suggestions:** after `FROM`, `JOIN`, `INTO` and `UPDATE` the menu searches the database's tables, and after a schema and a dot it lists that schema's tables and views.
- Pressing Enter after a new alias such as `w` keeps the alias instead of inserting a keyword.
- Names that need quotes, such as `"createdAt"` in PostgreSQL, are inserted with them.

### Good to know
- Columns of subqueries and CTEs are not suggested yet.
- A column added a moment ago can take up to 15 seconds to appear.
- Typing in the editor can open a closed connection, as the explorer does.

## [0.36.2] - 2026-12-30

### Fixed
- **Click anywhere in the query editor:** the empty area below the text is now clickable, and a click there puts the cursor at the end of the last row.
- **Long queries scroll:** a query longer than the editor was cut off and could not be scrolled.
- **Suggestion menu colours:** the menu now follows the theme, instead of a light grey box on every theme.

## [0.36.1] - 2026-12-29

### Changed
- **Copy the selected rows:** tick rows in the grid, then click CSV, JSON or TSV and choose **Copy to clipboard**. Only those rows are copied, with the grid's column order, sorting and unsaved changes. Before, the whole result was copied.
- With nothing ticked, the menu still offers all rows, or only this page of a large table, and now says which.

## [0.36.0] - 2026-12-29

### Added
- **Update existing rows on import:** **Import Data…** can now update rows that are in the table already and add the new ones, or skip the ones that exist. Works with CSV, TSV and JSON files on PostgreSQL, MySQL and SQLite.
- You choose the primary key or a unique key that says which row is which. Only the columns you import change, and rows that are not in the file stay as they are.
- An empty cell overwrites the old value unless you tick **NULL in the file keeps the old value**.
- The summary counts rows added, updated, already the same and skipped.
- A row without a key, or the same key twice in the file, stops the import and names the lines. A failed row or Stop changes nothing.

### Good to know
- The table needs a primary key or a unique key on whole columns.
- PostgreSQL needs the `TEMP` privilege and MySQL `CREATE TEMPORARY TABLES`. MySQL tables without transactions (MyISAM) are refused.
- Two rows that swap a unique value, such as each taking the other's email, are refused as a duplicate.

## [0.35.0] - 2026-12-29

### Added
- **Create a table from a file:** right-click a schema, a database or its Tables folder and choose **New Table from File…**, or use the command palette. Works with CSV, TSV and JSON files on PostgreSQL, MySQL and SQLite.
- The app reads the whole file and suggests a table name, column types and a primary key. You can rename or skip columns, change types and the key, and read the `CREATE TABLE` before anything runs.
- Values that a type would change stay text, such as `00123`, very long numbers and dates like `03/04/2025`. When a single value made a column text, the dialog names its line.
- It is all or nothing: after a failed row or Stop there is no new table. An existing table is never replaced.

### Fixed
- SQLite could show a table's old column names after another program had made the table again.
- Very long numbers in JSON files were rounded on import.

### Good to know
- MySQL saves `CREATE TABLE` at once, so the app removes the table it made when the import fails. It can't start while your own transaction is open, and quitting the app in the middle can leave the new table behind, empty.
- JSON can be chosen as a column type on PostgreSQL and MySQL but isn't suggested, because a database may reorder its keys.

## [0.34.0] - 2026-12-29

### Added
- **Export several tables at once:** right-click a schema, a database or its Tables folder and choose **Export Tables…**. Pick the tables, CSV, TSV or JSON, and a folder; each table gets its own file.
- All tables are read as of the same moment. Files that exist are replaced only after you agree, a table that can't be read is named and skipped, and Stop keeps the files that are finished.
- **Copy to the clipboard:** the CSV, JSON and TSV buttons now offer the clipboard as well as a file, on PostgreSQL, MySQL and SQLite, up to 50 MB.

### Changed
- The CSV, JSON and TSV buttons always open a menu, so saving to a file takes one more click.

### Fixed
- **Materialized Views** in the PostgreSQL explorer now lists the materialized views.

### Good to know
- Exporting several tables is refused while your own transaction is open on that connection.
- MySQL tables without transactions (MyISAM) can't be read as of the same moment; the summary names them.
- On PostgreSQL, `TRUNCATE`, `DROP` and `ALTER` of the chosen tables wait until the export ends.

## [0.33.0] - 2026-12-29

### Added
- **One transaction for MySQL:** Run All can run a script that changes data as one transaction, so everything is saved or nothing is. `-- @block` lines work too, and so does running it inside your open transaction.
- The app says so when MySQL ended the transaction itself (a deadlock, or a procedure with its own `COMMIT`), and when changes to MyISAM tables could not be undone.

### Changed
- While a script runs in your open MySQL transaction, other tabs on that connection wait for it. If the transaction is gone by then, what waited is not run.

### Fixed
- A MySQL tab could hang when you pressed Commit or Rollback while its statement was waiting for an export in the same transaction.

### Good to know
- MySQL saves table changes (`CREATE`, `ALTER`, `DROP`, `TRUNCATE`) at once, so a script with one of those is refused before anything runs. Turn off **One txn** for it.

## [0.32.0] - 2026-12-28

### Added
- **Schema diff for SQLite:** compare two files (tables, indexes, views and triggers), pick the differences and apply them, or open them as a script.
- Everything is applied in one transaction. If a statement fails, or a view, trigger or foreign key would break, the file stays as it was.
- What only the target has is kept unless you choose to drop it. Existing columns keep their place.

### Fixed
- The table designer's script for SQLite could lose a semicolon after an index that ends in a comment.

### Good to know
- Except for simple new columns, a changed table is rebuilt: that needs about as much free disk space as the table and can't run inside an open transaction.
- Full-text and other virtual tables are named, but not compared.

## [0.31.0] - 2026-12-25

### Added
- **Table designer for SQLite:** create tables, and change columns, keys, checks, indexes and column order.
- Changes SQLite can't make in place rebuild the table in one transaction. Row ids, the `AUTOINCREMENT` counter, indexes, triggers and rows in other tables that refer to it are kept.
- Before a change is saved, the rows are counted and foreign keys, views and triggers are checked. A change that would break one is refused.

### Good to know
- A rebuild needs about as much free disk space as the table and can't run inside an open transaction. Run `ANALYZE` again afterwards.

## [0.30.0] - 2026-12-24

### Added
- **Export the whole table** from a table tab, with its filters and sort, or only the page shown.
- Exports show their progress and can be stopped. The file appears only when it is complete.
- Inside an open transaction, exports include its uncommitted changes. Its other statements wait until the export ends.

### Fixed
- MySQL: closing a partly read result could keep its table locked against `ALTER` and `DROP`.

## [0.29.0] - 2026-12-24

### Fixed
- **CSV and TSV exports import back unchanged:** NULL is an empty cell and empty text is `""`. A new setting writes the word NULL instead.
- TSV files quote quotation marks and line breaks.
- PostgreSQL arrays and `bytea`, and MySQL JSON, are exported in a form that reads back correctly.
- The structure view no longer counts foreign keys twice.

## [0.28.0] - 2026-12-24

### Added
- **File import for SQLite:** CSV, TSV, JSON and JSON Lines, all or nothing. Errors name the line of the file.
- **Query plans for SQLite:** Explain shows a tree with full scans, sorts and temporary structures marked.

## [0.27.0] - 2026-12-24

### Added
- **SQLite support:** open a SQLite file in the same explorer, editor and grid, with transactions, row editing, filters, paging and export.
- Slow queries never freeze the window and can be stopped. Read-only connections open the file itself read-only.

## [0.26.0] - 2026-12-24

### Added
- **Schema diff for MySQL:** compare two databases (tables, views, routines, triggers and events), pick the differences and apply them, with a report of what ran if a statement fails.

## [0.25.0] - 2026-12-24

### Added
- **Table designer for MySQL:** every change goes into one `ALTER TABLE` where possible, so it is applied completely or not at all.

### Fixed
- MySQL login without TLS failed when the server had not cached the password. It now works for a database on this computer; elsewhere the app asks you to turn on TLS.

### Good to know
- 0.24.0 had no packages of its own. Its changes are first available here.

## [0.24.0] - 2026-12-22

### Added
- **File import for MySQL:** CSV, TSV, JSON and JSON Lines in one transaction, with the file line in errors.
- **Query plans for MySQL:** Explain and Explain Analyze as a tree, with sorts, temporary tables and table scans marked.

## [0.23.0] - 2026-12-22

### Added
- **MySQL 8 support:** connections with SSL and SSH tunnels, explorer, structure view, editor with Stop, transactions, filters, paging, row editing and export.
- Read-only MySQL connections are enforced by the server.

## [0.22.0] - 2026-12-22

### Added
- **Stable paging in table tabs:** rows are ordered by the table's key, so none is repeated or skipped, and deep pages load as fast as the first.
- Clicking a column header sorts the whole table on the server.

## [0.21.0] - 2026-12-22

### Added
- **Production window tint:** a colored band and frame, and the word PRODUCTION, while the active tab runs on a production connection. Settings → Appearance can reduce it or turn it off.

### Fixed
- The toolbar was cut off at the smallest window width.

## [0.20.0] - 2026-12-22

### Added
- **One transaction:** a switch next to Run All commits a whole script or nothing. `-- @block` lines split it into blocks that are undone on their own.

## [0.19.0] - 2026-12-21

### Added
- **Schema diff:** compare two PostgreSQL schemas side by side and get the script that makes one match the other.

### Changed
- `ALTER TABLE … DROP COLUMN` counts as destructive in the editor's safety checks.

### Fixed
- Scripts with `BEGIN ATOMIC` bodies, or `$1` inside a `$$` body, are split correctly.

## [0.18.0] - 2026-12-20

### Added
- **Table designer:** create and edit PostgreSQL tables (columns, keys, checks and indexes), review the SQL, then apply it in one transaction or open it in the editor.

## [0.17.0] - 2026-12-19

### Added
- **Customizable keyboard shortcuts** in Settings → Shortcuts.

### Fixed
- Ctrl+F (Search Connections) never worked.
- On AZERTY keyboards, Ctrl+Z could be read as Ctrl+W.

## [0.16.3] - 2026-12-16

### Fixed
- Saved passwords were lost on exit on some desktops (niri, sway, Hyprland, i3).
- A restored tab without its password retried the login in a loop until the server ran out of connections.

## [0.16.2] - 2026-12-16

### Fixed
- Release builds failed on a slow test, so 0.14.0 to 0.16.1 had no packages of their own. Their changes are first available here: file import, query plans, faster results and the connection fixes below.

## [0.16.1] - 2026-12-16

### Fixed
- Disconnecting, reconnecting or switching database left connections open until the server refused new ones.
- A failed `SELECT` inside a transaction could roll the transaction back unnoticed.
- Stop also works on a server with no free connections.

## [0.16.0] - 2026-12-15

### Added
- **Query plans as a tree:** Explain and Explain Analyze mark slow steps, bad row estimates, wasteful scans and disk spills. Plans can be pasted from the clipboard too.

## [0.15.0] - 2026-12-15

### Added
- **File import:** load CSV, TSV and JSON files into a table, with preview, column mapping, progress and Stop. Errors name the file line and column.

## [0.14.0] - 2026-12-15

### Fixed
- Query results appear before their rows are counted.
- Open results no longer use up all of a connection's slots.

## [0.13.1] - 2026-12-15

### Changed
- Leftover names from before the rename to OpenDBGrid are gone. Open tabs and layouts are carried over.

## [0.13.0] - 2026-12-15

### Added
- **AppImage packages that update themselves.** With the `.deb`, the app tells you when a new version is out.
- Settings → Updates shows the version and turns automatic checks on or off.

## [0.12.0] - 2026-12-15

### Added
- **Settings window** for the editor, results, formatting, safety and appearance. Changes apply at once.

## [0.11.2] - 2026-12-15

### Fixed
- Opening several tables in a row could stall. Rows now show first, and counts follow in the background.
- Large tables show an estimated row count (≈) instead of a slow exact one.

## [0.11.1] - 2026-12-03

### Added
- JSON and long text open in an editor of their own, with formatting and validation.

### Fixed
- Dates and times keep the exact text PostgreSQL sent: no time zone shift, and microseconds are kept.
- JSON arrays are saved as JSON.

## [0.11.0] - 2026-12-03

### Added
- **Add and delete rows** in the result grid. All pending changes are saved in one transaction, or none.

### Fixed
- Cell editors no longer lose a value when you click away.

## [0.10.0] - 2026-12-03

### Changed
- Every statement of a script is checked before it runs, not only the first. Production connections ask before any write.
- Explain Analyze undoes what it ran.

### Fixed
- Errors name the failing statement and line, and mark it in the editor.
- Confirming a dangerous statement no longer asks again and again.

## [0.9.2] - 2026-12-02

### Added
- Loading indicators with elapsed time and Cancel while the app waits for the database.

## [0.9.1] - 2026-12-02

### Fixed
- `BEGIN`, `COMMIT` and `ROLLBACK` in the editor did not apply to the statements between them.

## [0.9.0] - 2026-11-30

### Added
- Right-click menu for connections.

## [0.8.0] - 2026-11-30

### Added
- **Follow foreign keys:** click a value to open the row it refers to.

## [0.7.0] - 2026-11-28

### Changed
- New logo and app icon.

### Fixed
- Tabs belong to one connection and database, so switching database shows the right ones.

## [0.6.0] - 2026-11-28

### Added
- **Filters in table tabs:** by column, operator and value, combined with AND or OR and applied by the server. A button opens the same query in a query tab.

## [0.5.0] - 2026-10-27

### Added
- Table structure view and paging.

## [0.1.0] - 2026-10-24

### Added
- First version: a PostgreSQL client with an explorer, SQL editor, result grid with safe editing, and read-only connections.
