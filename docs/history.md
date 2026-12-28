# Version history and undo

Every note of every vault has a version history: the list of its earlier states, a window that shows one of them beside the current note, a way to restore it, and a way to recover a deleted note. The same history is what lets a structure operation (a property created, renamed, retyped or deleted in a whole base) be undone. The screen calls it a "bulk operation".

This document is for whoever runs the app or changes this code. How the undo of an operation is implemented, its script and its routes are in [properties-internals.md](properties-internals.md) (Structure operations).

## What is stored and where

- **One SQLite file per vault, inside the vault:** `<vault>/.vaultwright/history.db` (`lib/history-store.ts`). It is a copy of the past and never the source of truth: the notes stay plain markdown, and losing the file loses no note. There is no flag: every vault has a history.
- **A version** is the exact bytes of the note, its path at that time, when it was recorded, its source, the user (when known) and the operation it came from. A deletion is a version with no content. The content is compressed and stored once per distinct content, under its sha256, so going back to an earlier state costs almost nothing.
- **Nothing expires.** Every version is kept and there is no size limit.
- **What is not in it:** comments (nothing in `_comments/`, nor a comment in any other folder), images, canvases. A `.base`, `.obsidian/types.json` and `.vaultwright/properties.json` are stored only as part of a structure operation, for its undo; they have no version list.
- **Git stays out of it.** The app writes `<vault>/.vaultwright/.gitignore` with `history*.db*` and `.gitignore` before the database exists, so a vault under git doesn't commit it, nor the copies a sync tool leaves beside it (`history (1).db`). When the file already exists, only a missing `history*.db*` line is added, also to one that has the older `history.db*`. The vault's root `.gitignore` is never touched, and `properties.json` can still be committed. If this file can't be created, or exists without either line and can't be changed, the database doesn't open: no history rather than one that ends up in a repository. A read-only file that already has the older line is only a warning in the log, and the history goes on.
- **No link out of the vault.** When `.vaultwright`, the database or the `.gitignore` is a link leading outside the vault, the history refuses to open.
- **State on `globalThis`.** The connections, the capture's pause, the sweep and the build listener live there, for the same reason the build state does ([auth-and-hosting.md](auth-and-hosting.md)).

### Copying, syncing and backing up

- The database has no `-wal` or `-shm` file beside it (`journal_mode = DELETE`), and the server closes it after 5 seconds without use. So a copy of the vault folder brings the whole history, except for a copy made in the middle of a write; a `history.db-journal` next to it, left by a crash, belongs to it and has to go along.
- The history lives on the same disk as the notes. It protects from an edit, not from losing the disk: the backup is a copy of the vault folder. A backup made by git has no history in it.
- **The schema only goes forward.** The first write by a newer app migrates the database (schema 3 since the account ids), and an older app then refuses it as an unknown version: going back to it leaves that vault without history until the newer one runs again. Reading alone doesn't migrate.
- A tool that syncs the folder copies the file as a whole. The app doesn't merge two databases, so two instances writing to two synced copies of a vault end up with the history of one of them.
- Removing the vault in the admin, or changing its `path`, leaves the file in the vault folder. Adding the vault again picks its history up.

### Deleted, locked or damaged

- **Deleted:** the next write or sweep creates an empty one, and the history starts again from there.
- **Locked by another process:** a write waits up to 5 seconds; after that the history is paused for that vault for 30 seconds (`PAUSE_MS`). A request that only reads the history gives SQLite half a second in all (`READ_PATIENCE_MS`) and answers 503. SQLite counts the sleeps it asks for, not the time they take, so on Windows that half second lasts about one second, and the 5 seconds about 7.
- **Locked when a structure operation starts:** the sweep that runs before it waits once and starts the pause, so the operation goes on without waiting again, and without a record: it can't be undone.
- **Not readable, from another program, or of a newer version:** the history is unavailable (503 in its routes) and the file is left alone. To start over, delete it.
- **A damaged stored content** marks only the versions that use it (`damaged` in the list); the others still open.

**The history never blocks an edit.** When it can't record, the edit is saved all the same, the server logs one `[history]` warning, and the change is picked up later by the sweep, as an outside edit with no author. Only three things need it to answer: restoring, undoing an operation, and reading the history itself.

## When a version is recorded

| Source | Recorded when | User |
|---|---|---|
| `baseline` | the sweep that creates the database finds the note | none |
| `app` | a property value is saved in the browser, or a note is created from the picker of a relation | who saved |
| `external` | the sweep finds the note changed, or a write finds a state the history didn't have | none |
| `operation` | a structure operation writes the note | who started or continued it |
| `undo` | the undo of an operation writes the note | who started or continued it |
| `restore` | a version is restored or a deleted note recovered | who restored |

### Writes of the app (`lib/history-capture.ts`)

Every write into a note goes through `captured` (or `capturedStrict`), in two steps. Before the write, the history records an **intent**: the note, the content about to be written, the source and the user. The note's current bytes are stored too, as `external`, when they aren't the last version yet. After the write, the intent becomes a version, or is dropped if the write didn't happen. This way a crash between the two loses nothing: the next sweep finds the note with the announced content and records it with the right source and author.

- A write that ends with an error is checked on disk, since Windows can report an error for a replacement that took effect.
- `capturedStrict` is the restore's version: it refuses to write when the current state can't be stored, since the point of a restore is that nothing is lost.
- A write that turns a note into a comment, or a comment into a note, is left out whole.

### The sweep (`lib/history-sweep.ts`)

What changes outside the app (Obsidian, a script, a sync tool) is found by a sweep. It runs in the server, started by `instrumentation.ts`: at start, every 10 minutes, and at every build the server is asked for, beside the build and without delaying it.

- It looks at the notes the build would see (`.viewerignore` honored, tabs included) and reads only those whose date or size changed.
- A note changed less than 2 seconds ago waits for another sweep right after, so a file still being written isn't stored in half.
- The date of an `external` version is the date of the sweep, not of the edit.
- A structure operation sweeps the vault before it looks at the notes, so a note renamed outside takes its history to the new path before the operation writes to it. If that sweep fails, the operation goes on without it.
- A sweep that finds no note at all, or none of the notes it knew, marks nothing as deleted: it is more likely an unmounted disk.

### Renamed, moved, deleted and hidden notes

- **Renamed or moved outside the app:** when one note disappears and another appears in the same sweep, they are the same note if the path differs only in case or accent form, or if the content is the same and the pair is the only one possible. The history goes on under the new path, with a "renamed" line, and the note's comments follow it ([comments.md](comments.md)).
- **Deleted:** the note gets a deletion mark, stays in the "Deleted notes" list and can be recovered. A new file at the same path carries the same history on.
- **Hidden later by `.viewerignore`:** it isn't marked as deleted, it isn't listed, and its history can't be opened while it is hidden. The rule that counts is today's.
- **Turned into a comment:** no new version is stored and it isn't marked as deleted.

## Routes

All under `app/api/vault/[slug]/history/`, all through `editorSession` (`editor` level or admin), all with `Cache-Control: no-store`. The code they share is in `lib/history-api.ts` and `lib/history-note.ts`. A GET writes nothing, not even to the history, and spends no write token.

| Route | Answer |
|---|---|
| `GET history?path=&before=` | `{ current, versions, next }` |
| `GET history/version?path=&id=` | `{ version, rendered, marks, isCurrent }` |
| `GET history/deleted` | `{ notes: [{ path, title, at, versionId, comments? }], lost? }` |
| `POST history/restore` with `{ path, version }` | `{ path }` |

- **`path`** is the note's path without `.md`. It goes through the same checks as a page (`safePagePath`, the scanner's rule, the canonical path).
- **The list** has 50 versions per page, newest first; `next` is the `before` of the next page, or `null`. `current` says how the file on disk stands: `saved` (it is the last version), `unsaved` (not recorded yet) or `deleted`.
- **A version** is `{ id, at, source, username, displayName, operationId, operation?, changes, moreChanges?, damaged? }`. `operation` (`{ id, op, notes, undoable }`) comes only with a recorded operation.
- **Who made it.** The database keeps the username of the time and the account's `uid` beside it (`user_uid`, schema 3; see [auth-and-hosting.md](auth-and-hosting.md)). The answer carries the account's current username and display name, found by the `uid`, which itself isn't sent; the window shows `Name (@username)`, or the username alone when there is no display name (`lib/person-label.ts`). A version without a `uid` (recorded before schema 3, or by the script) or of a deleted account shows the username recorded and no display name, even if another account has that name today.
- **`changes`** compares it with the version before: `created` (no earlier version has content, which doesn't mean the note was born then), `deleted`, `renamed` with `from`, `property` with `key`, `before` and `after` (`null` is an absent key, `''` an empty one), and `body`. Text is cut at 300 characters and the list at 50 items, the rest counted in `moreChanges`. An empty list means that nothing visible changed (the order of the keys, the YAML style, line breaks).
- **One version** comes rendered: `rendered` has the title, the HTML, the CSS, the property rows and `raw`, with `tooBig` when `raw` is there because of the size; `marks` is a list of `[key, mark]` the window compares between its two sides (`null` when the properties can't be read).
- **`id=current`** renders the file as it is on disk now, saved as a version or not, with `version: null` and `isCurrent: true`. It is 404 `note` when the file isn't on disk.
- **The deleted notes** come most recent first and not paged. `versionId` is the last version with content, the one to recover. With the vault's `comments` on, `comments` counts the comments a note left behind, and `lost` (`[{ path, title, comments }]`) has the paths only comments remember, which the history doesn't list as deleted. Both are absent when there is nothing to say ([comments.md](comments.md)).
- **Restore** spends a write token and is refused with 429 while a structure operation runs in the server (`writeGate` with `operation: true`, [auth-and-hosting.md](auth-and-hosting.md)). `path` in the answer is the one on disk, whose case may differ. When the note already has that content, nothing is written and no build is asked for; otherwise the vault is rebuilt with that note first, and the server logs `[history] "<user>" "<vault>" "<path>" restore <id>`.

Errors are `{ error, code? }`:

| Status | `code` | When |
|---|---|---|
| 400 | `path` or none | an unsafe path, a missing or malformed field |
| 401, 403 | none | no session; no `editor` level |
| 404 | `note` | not a note the app shows (hidden, a comment, a link), or not on disk for `id=current` |
| 404 | `version` | the version doesn't exist or belongs to another note |
| 409 | `exists` | recovering a deleted note whose place is taken |
| 409 | `changed` | the note kept changing during the restore |
| 409 | `pending`, `running` | a structure operation is stopped halfway, or runs in another process |
| 413, 415 | none | a body that is too big or isn't JSON |
| 422 | `no-content`, `damaged` | the version is a deletion mark; its stored content can't be read |
| 429 | none | too many writes, or the vault is busy |
| 503 | `unavailable` | the history can't be opened or is locked, or the current state couldn't be stored |

### How an old version is rendered

`lib/history-view.ts` renders at request time, with the build's own pieces. Images, links, property types and the base are today's: an old version has no old images. Dataview doesn't run and shows a notice in its place ([rendering.md](rendering.md)), because the vault's code must not run inside the server. A note whose frontmatter can't be read, or is too heavy to parse there, or that isn't UTF-8, comes as plain text in `raw`.

**A version that is too heavy also comes as plain text,** with a notice of its own (`tooBig`). The render is synchronous, so while it runs the server answers nobody, and some markdown takes many seconds with few kilobytes: a table whose short rows get hundreds of empty cells, brackets that never close, thousands of one-letter blocks. `lib/history-cost.ts` estimates the cost before the render, in time linear in the text, and the limits were set by measuring about two hundred shapes of input, aiming at about one second at most. That is an estimate for ordinary content, not a guarantee:

- the body has at most 100,000 characters (`MAX_RENDER_CHARS`);
- each of these alone spends the whole budget, and a note spends the sum of its fractions: 6,000 lines, 6,000 list items, 5,500 table cells, 1,500 callouts, 3,000 HTML tags, 2,000 formulas, 6,500 symbols or 28,000 letters inside them, 80,000 inline delimiters, 5,300 of them in a single paragraph, or 25,000 `@`, `www.` and `://`; plain length counts too, up to a fifth of the budget;
- what is inside a callout counts again at each level, because each level is one more render of it;
- formatting tags left open (`<b>`, `<i>`, `<font>`) count times the number of lines and other tags, because the HTML parser opens them again in every block: 150,000 spends the budget;
- a code block counts only by its length, when there is no doubt that it is one: opened in the first column after a blank line, closed, and with nothing before it that could swallow the fence (an HTML comment, `$$`, a `[[` left open on its line). After the first doubt, the rest of the note counts as ordinary text;
- a line has at most 60 levels of quotes, lists and indentation, and all the lines together 40,000.

The estimate leans to counting too much (when it can't tell where a paragraph ends, for one), but a shape nobody measured could still pass and take longer. Notes in real use stay well below: a table of 245 rows and 70 KB of ordinary text are still formatted. The limit is only for viewing: restoring such a version works as with any other. A change to the render pipeline may need new measurements. Renders run one at a time in the process, and the server attends to the rest between two of them.

## Restore

- **What it does:** puts the exact bytes of the version back, frontmatter and body (`lib/history-restore.ts`). It is itself a new version, so a restore can be undone by another restore. There is no partial restore. A `readonly` property goes back with the rest.
- **It never loses the current state.** That state is stored first, and the restore is refused (503) when it can't be. The file is replaced only while it still has the bytes just read; if it keeps changing, the answer is 409 `changed`.
- **A deleted note** goes back to the path it had, and its folders are created when missing. It is never written over another file nor through a link.
- **Who may:** any `editor` of the vault, and admins. This is the exception to "the `editor` level changes values, not code" ([auth-and-hosting.md](auth-and-hosting.md)): a restore brings back a whole old body, with the DataviewJS and the HTML it had, and the next build runs it. An editor can't put new code in this way, only code that was already in that note.
- **Why it asks for no CSRF token:** as in the other write routes, the session cookie is `sameSite: lax`, so another site's POST arrives without it, and the body must be JSON, which a form can't send. The GETs write nothing.

## The window

`components/viewer/HistoryWindow.tsx`, with `HistoryFrame.tsx`, `HistoryNote.tsx`, `lib/history-html.ts`, `lib/history-client.ts` and `app/history.css`.

- **Where it opens:** "Version history" in the note's menu (the ••• in the corner of the note's panel, `components/viewer/NoteMenu.tsx`), only for editors and admins. A folder page and a page made only of a canvas have none.
- **The deleted notes have a window of their own, in the admin panel** (`components/admin/DeletedNotesWindow.tsx`, built from the pieces of this one): the "Deleted notes" button in a vault's panel. So only admins reach it; its routes still take any `editor`, since they give nothing the history of a note doesn't. It stays open after a recovery, says what happened and reads the list again. When the selected note left comments, a strip offers to move them to another note ([comments.md](comments.md)).
- **What it shows:** the chosen version on the left, the current note on the right, and the versions by day in a list. A property that differs between the two sides is highlighted. A narrower window shows one side at a time, and a phone the list first and then the version.
- **It is for reading.** Links and controls do nothing, embeds become a notice, and the note's `cssclasses` aren't applied.
- **A side that fails to load** says why and has a button to try again, except when trying again can't help (a deleted or damaged version).
- **The end of a restore is announced** to screen readers by the page, in a `role="status"` region that outlives the window (`components/viewer/useAnnouncement.ts`).
- **Restoring asks for confirmation** inside the window. Recovering a deleted note doesn't, since it overwrites nothing.
- **The page behind waits:** it is `inert`, and it doesn't refresh itself while the window is open ([viewer.md](viewer.md)).
- **Undoing an operation from here:** a version with `operation.undoable` offers "Undo the operation…" when the page has the operation strip (someone who manages properties, on a note of a base). It closes the window and opens the preview in the strip, the only place where an operation is undone (`components/viewer/undo-request.ts`).

### The panes are sandboxed frames

Each side is an `<iframe sandbox="allow-same-origin">` with its own document, and React draws inside it through a portal. An old version can hold any HTML, and nothing of it may run.

- **Never add `allow-scripts`.** Together with `allow-same-origin`, a script in an old version would run with the session of whoever opens it, and could remove its own sandbox.
- **`allow-same-origin` has to stay.** Without it the page can't draw inside the frame, and the vault's images would be requested without the session cookie.
- The Content Security Policy inside the frame and the cleanup in `inertHtml` (scripts, `meta`, `base`, event attributes) are further barriers, not the protection.
- The frame also keeps the version's own CSS from reaching the app.

An image from another site still loads, as it does on the page.

## Undoing an operation

A structure operation stores the before and after of each note it writes, and the three settings files before and after. That is what allows the undo, from the script ([properties.md](properties.md)) or from the browser (the operation strip, in [properties-internals.md](properties-internals.md)). It takes the `editor` level and the vault's `manageProperties` flag, and has a preview that writes nothing.

- **Which operations:** those that ended (finished or abandoned) and whose record is complete. One made before the history existed can't be undone, nor one with a write the history couldn't record.
- **Newest first.** Only the newest operation of a base not undone yet can be undone, and a newer one of another base that wrote some of the same notes also comes first. The refusal is `not-latest`, and it names the operation to start from (`blockedBy`). One that can't be undone doesn't hold the earlier ones.
- **What comes back in a note:** one nobody touched since goes back byte by byte. One edited later gets back only the properties of the operation, with their old text, and keeps the rest of the edit.
- **What doesn't:** a note deleted later isn't created again, and a renamed one is followed. A property whose value was itself edited later stays as it is (`key-edited`), except that a renamed key or option gets its old name back. Notes that can't be read (`unreadable`), can't be rewritten safely (`unsafe`) or are hidden now (`hidden`) stay too. All of them are counted, with the reason, and aren't errors.
- **Settings files** come back after the notes: whole when nobody changed them, otherwise only what the operation changed. Two undos can also take back what was configured later, and then the preview warns and the undo asks for a confirmation. Undoing a type change takes a relation's target and limit back together with the type, even when they were chosen after the operation, unless the type itself was changed later. The settings of a created or duplicated property stay while some note still uses it; otherwise they go, with whatever was configured on it later.
- **When two notes can't be told apart, nothing is written.** If a note now holds exactly what the operation left in another one, the two may have swapped names, or one may have been edited until it looked the same, and the content alone can't tell. The undo writes only when every reading gives the same result, or when the only possible write brings no value the note doesn't already show. Otherwise the note stays (`unsafe`): a note left undone can be fixed by hand, and one that got another note's value would go unnoticed.
- **Each note it writes gets a version** (`undo`), so a note can still be restored to how it was before the undo. The undo isn't itself an operation: there is no redo.
- **It takes time in a big base.** The operation and its undo take about 23 ms per note, and the vault's other writes wait until they end.
- **Stopped halfway,** it is continued or abandoned like an operation. Abandoning it writes nothing, keeps what already came back and leaves the operation undoable.

## Known limits

### Recording

- **One sweep, one version.** Several outside edits between two sweeps become one version, dated at the sweep.
- **Renamed and edited before a sweep.** The app can't tell it is the same note: the old one appears as deleted and the new one starts its own history. The same happens when a property is edited, or a version restored, in a note renamed outside before a sweep saw the rename, and when a structure operation starts less than 2 seconds after the note was moved, since the sweep before it leaves that note for later.
- **Renamed to a path that already had a history.** The note goes on in the history of that path, and its old one is marked as deleted.
- **Another new note with the same content.** One that appears in the same sweep as a rename can take the history of the renamed note, or leave neither with it.
- **A change just made outside.** Until the next sweep (up to 10 minutes without a build), a renamed note has an empty list and a deleted one isn't among the deleted notes.
- **During a pause** of the history, the app's edits are recorded later as outside edits, without the user, and an operation that wrote then can't be undone.
- **A write that reported an error, followed at once by another change,** may be recorded without its user.
- **Order around an outside edit.** The versions are in the order they were recorded: an app write confirmed late can come after an outside edit made right after it.
- **A note that never can be read** repeats one warning at each sweep.
- **A damaged part of the database** keeps the notes stored in it from being recorded until their text changes, and restoring over one of them is refused (503).
- **A locked database stops the server while it waits.** SQLite is synchronous here, so while another process holds the file each wait stops every request: up to about 7 seconds in a write, a restore or an undo, and about one second in a request that only reads. The pause keeps it from repeating at every write.

### Reading and restoring

- **An image only an old version cites** shows as missing, since the image route serves only what today's pages cite.
- **A frontmatter with an anchor and many `*emphasis*`** can count as too heavy ([rendering.md](rendering.md)) and shows as plain text.
- **A note turned into a comment too heavy to parse** still accepts comments until the next build, since only the build tells it is one.
- **A recovery that fails halfway** can leave an empty folder behind. If the folder was replaced by a link at that moment and the app can't prove that the file it finds is its own, the file stays and the server logs a warning.
- **Not there yet:** a text comparison of the body, comparing any two versions, restoring part of a note, a redo ([roadmap.md](roadmap.md)). Git commits aren't imported.

### Undoing

- **The order of the keys** comes back only in the notes that come back whole.
- **A vault with thousands of operations** opens its pages more slowly for who manages properties, since the page looks for the operations that can be undone.
- **Retyped in two rounds** (the operation stopped and was continued): an option added by hand between the two goes away with the undo.
- **Retyped, and its options edited later:** the option list stays as it is now.
- **A rename undone in a `.base` changed later** also renames a column that already had the new name before the operation.
- **An option renamed to a name the note already had** leaves the note as it is, and so can a list whose YAML style changed since.
- **A duplicated multi-line text that keeps its last line breaks (`|+`),** followed by a comment at the start of a line, leaves an edited note as it is.
- **A general setting of the new name, removed after a rename,** isn't removed from the old name when it comes back.
- **A settings file changed between two runs of an operation, or a crash while they were being written,** makes the operation impossible to undo.
- **A failed note fixed by hand before Continue** has the same effect when it was left exactly as the operation would leave it and no sweep saw it.
- **An operation neither continued nor abandoned** can't be undone. One whose end was never recorded, because its pending file is gone, can't either, and the script says so.
- **A crash right after a write the history couldn't record,** before that loss was saved, can leave the operation looking complete. The undo then takes what that write left in the note for a later edit.
- **A note written in both runs of an operation, and put back by hand after the second one before a sweep,** may be taken for one still as the operation left it.
- **A `.base` with a huge filter** makes the preview and the undo slower, since the filter is read again for each of them.
- **After a crash,** a note edited before Continue is left as it is, and one edited back to exactly what the operation had left is undone.
- **An outside edit at the same instant as a write that reported an error** leaves that note out of the undo.
- **Notes that swapped names before a sweep** may stay undone. If one of them was also edited, the undo of a delete can give it the other note's value: its content no longer matches anything stored, so nothing shows the swap.
- **`.obsidian` replaced by a link** after the operation is a failure at every Continue until the link is gone.
- **A note the server isn't allowed to read** holds the undo; the way out is in [properties-internals.md](properties-internals.md).
