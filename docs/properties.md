# Properties per base

An Obsidian base (a `.base` file) groups notes the way a Notion database does. Vaultwright treats the notes of a base as sharing their properties: adding a property in one note of a base adds it to every note of the base, and renaming, deleting, duplicating and changing the type work on the whole base. So do the options and colors of select and multi-select properties, the order of the properties and their visibility.

This document is for whoever runs the app, writes a tool that reads the same files, or changes this code. It covers the settings file (a contract with outside tools), how a note falls into a base, the operations and their refusals, and the known limits.

How the code implements all this (the builder's property rows, the Properties block and its editors, the Property API and the engine of the structure operations) is in [properties-internals.md](properties-internals.md).

Everything here is written to plain files inside the vault, so Obsidian keeps working: the notes' frontmatter, the `.base` files, Obsidian's own `.obsidian/types.json`, and the settings Obsidian has no place for, in `.vaultwright/properties.json`.

## Turning it on

Changing a base's properties is off by default, per vault. Turn it on with `"manageProperties": true` in `vaults.config.json`, or with the **Manage properties** checkbox in the admin panel (`/admin` → Vaults). No rebuild is needed to switch it.

- **On:** editors and admins of the vault get the property menu, the **+ Add property** button, the drag handles, the options panel and the operations; a value edit can also fill a property a note lacks, add a new option, and reorder the note's keys (see below). The app writes `.vaultwright/properties.json`.
- **Off:** nobody gets those controls, the operation routes refuse, and nothing writes the settings file. Editing a value works as it always did and changes only that key's lines.
- **Either way:** reading always counts. The groups, the version 2 settings, the formats, the visibility and the order show for every reader, whatever the flag says, and the builder ignores the flag.

Readers never get one of these controls. Only someone with the `editor` level on the vault (or an admin) does, and only on a note that belongs to exactly one supported base.

The same operations are available from the command line, through `scripts/properties.ts` (see [The script](#the-script)).

Creating a note from the picker of a relation doesn't depend on `manageProperties`: it has a flag of its own, `createNotes`, also for editors and admins only, and works on a note outside any base too (see [Creating a note](#creating-a-note)).

## Bases and groups

A base's **group** is the set of notes its **global** filter (`filters` at the top of the `.base`) accepts. The filters of its views (`views[].filters`) don't change the group.

Only notes the app shows can be in a group. These are left out even when the filter accepts them:

- anything that isn't a `.md` note (a canvas, an image);
- anything under the root `_comments/` folder;
- child notes (a tab or a comment with a recognized `parent`);
- anything `.viewerignore` hides. A `.base` that `.viewerignore` hides doesn't count as a base either.

### The filter the app understands

The app reads the filter with its own parser, never by running it. It understands `and`, `or` and `not`, nested (`not` with several clauses means none of them), and these expressions:

| Expression | Meaning |
|---|---|
| `file.inFolder("X")` | folder X or a subfolder, ignoring case |
| `file.ext == "md"`, `!=` | the extension |
| `file.name == "X"`, `!=` | the file name, with or without `.md` (Obsidian's docs don't say which, so both match) |
| `file.folder == "X"`, `!=`, `.startsWith("X")`, `.endsWith("X")`, `.contains("X")` | the folder path (`/` at the vault root) |
| `key`, `note.key`, `note["key"]` | the property has a value (empty is absent, `null`, `""`, `[]`, `false` and `0`) |
| `key == value`, `!=` (a text, a number, `true`/`false`) | equality with a single value |
| `key.contains("X")` | a text contains X; a list has the exact item X; absent is false |
| `!expression`, parentheses | negation and grouping |

A `!` right before a comparison without parentheses (`!status == "done"`) is outside the subset: in Obsidian `!` binds tighter than `==`, so it means `(!status) == "done"`. Write `!(status == "done")`.

Keys match exactly first, then in Unicode NFC, then in NFC ignoring case. The logic has three values (true, false, undefined: comparing a list with a single value, say), so the order of the clauses doesn't matter: an `and` with a false clause is false and an `or` with a true clause is true, whatever the rest gives.

### Unsupported bases

A base is **unsupported**, with a reason shown to editors and printed by the script, when:

- it has no global filter (in Obsidian that means the whole vault, and a bulk change must not come from an empty file);
- its YAML doesn't parse, or its top level isn't a map;
- its filter uses anything outside the list above (another function such as `file.hasTag`, `>`, `&&`, a formula, `this`);
- some note the app shows gets an undefined result.

An unsupported base has no group. Its notes show and edit their values as notes without a base do; no structure operation runs on it. The app never guesses a group.

### A note in two bases

A note accepted by two or more supported bases is in conflict. No structure operation touches it (the preview counts it among the notes left out), editors see a notice at the top of its Properties block, and it shows with the vault's general settings, as a note without a base.

## The settings file: `.vaultwright/properties.json`

The file lives at the vault root. **Its format is a contract with outside tools that read the same file**: field names, shapes and meanings don't change.

### Version 1

Version 1 holds the vault's general settings, per key, under `properties`:

```json
{
  "version": 1,
  "properties": {
    "status": { "select": ["todo", "done"], "colors": { "done": "green" } },
    "created": { "readonly": true },
    "games": { "relation": "Games" }
  }
}
```

- `readonly: true` makes the key read-only everywhere.
- `select` (a list of texts) makes a text key a single select with those options.
- `colors` maps a value to one of the 9 chip colors (`gray`, `brown`, `orange`, `yellow`, `green`, `blue`, `purple`, `pink`, `red`) or `default`, a fainter neutral. A value with no color gets one from a hash of the key and the value, the same everywhere.
- `relation` (a folder of the vault, or the path of a `.base`) makes a list key cite the notes of that folder or base (see [Relations](#relations)).

### Version 2

Version 2 keeps `properties` exactly as in version 1 (the general settings, which still count for every note) and adds `bases`, the settings of each base:

```json
{
  "version": 2,
  "properties": {
    "created": { "readonly": true }
  },
  "bases": {
    "Notes/My Base.base": {
      "order": ["status", "rating", "tags"],
      "properties": {
        "status": {
          "format": "select",
          "options": [
            { "name": "todo", "color": "red" },
            { "name": "done", "color": "green", "custom": { "hex": "#1f8f5f", "opacity": 40 } }
          ],
          "visibility": "hide-empty",
          "protected": true
        },
        "rating": { "format": "number" },
        "places": { "format": "relation", "relation": "World/Places.base", "limit": 1 }
      }
    }
  }
}
```

Field by field:

- **`bases`**: an object keyed by the vault path of a `.base`, with `/` separators and the `.base` extension.
- **`order`**: the order of the base's properties, a list of key names. Keys outside it come after, in the order each note has them.
- **`properties`**: the settings of each key in this base. The keys listed here are the base's **managed keys** (see [Missing keys](#missing-keys)).
- **`format`**: one of `text`, `number`, `select`, `multi-select`, `date`, `datetime`, `checkbox`, `url`, `email`, `phone`, `relation`. It is the type the interface shows; the type on disk stays the one Obsidian knows:

  | `format` | Type on disk (`types.json`) |
  |---|---|
  | `select`, `url`, `email`, `phone` | `text` |
  | `multi-select`, `relation` | `multitext` (Obsidian's list) |
  | the others | the same name |

  A declared `format` counts only when it fits the key's type on disk, so if someone changes the type in Obsidian, Obsidian wins and the format is ignored. `relation` also needs a target for the key: the `relation` of the entry, or the general one. Without `format`, the app derives one: a text key with options is a `select`, a list key with a relation target is a `relation`, any other list (and `tags`, `aliases`) is a `multi-select`, and the rest is the type itself. There is no separate "list" type: a plain list *is* a multi-select.
- **`options`**: the options of a `select` or `multi-select` key in this base, in display order. Each is `{ "name": <text> }` with an optional `color` (one of the 9 names or `default`) and an optional `custom` color, `{ "hex": "#rrggbb", "opacity": <integer 0 to 100> }`, which counts only next to a `color`.
- **`visibility`**: `always` (the default), `hide-empty` or `hide`.
- **`protected: true`**: another tool relies on this key by name. It blocks renaming, deleting and changing the type of the key, renaming or deleting its options, and changing the target or the limit of a relation. Values, creating options, colors, order, visibility and duplicating stay free. It has no control in the interface: it is set by hand in the file.
- **`relation`**: what a relation of this base points at, as a vault path. A path that ends in `.base` (in any case) is a base; anything else is a folder. Spaces at the ends and a trailing `/` are dropped, and a path that can't be inside the vault (absolute, with `..`, with a segment that starts with a dot) is ignored with a warning, as in the general `relation`. A base target is found by the rules of [Matching an entry to its `.base`](#matching-an-entry-to-its-base), so moving the base doesn't break the relation.
- **`limit`**: only the integer `1` counts, for a relation of a single page. Absent, there is no limit; any other value is ignored with a warning. It counts only on a relation, whether the target comes from the entry or from the general settings, and the general settings have no `limit`.

`readonly` stays in the general `properties` only.

### How a key's settings are resolved

For a note of a base, each key's settings come from the base's entry first, then from the general `properties`, field by field:

- when the entry declares `options` for the key (even `[]`), that is the whole list of options, with their colors;
- otherwise the general `select` and `colors` count;
- the target of a relation is the entry's `relation`, else the general one; the `limit` is only the entry's;
- a note without a base, or in two bases, uses only the general settings, exactly as with a version 1 file.

### Matching an entry to its `.base`

An entry counts for the `.base` with the same path; else for the only `.base` equal to it ignoring case and Unicode form; else, among the entries and bases still unmatched, for the only `.base` with the same file name (also ignoring case and Unicode form), so a base moved to another folder keeps its settings. When two candidates tie, neither matches. An entry that matches no `.base` is an **orphan**: the build warns about it, `scripts/properties.ts bases` lists it, and `scripts/properties.ts relink` moves it to a base's path. While the file has an orphan entry, a base with no entry of its own refuses structure operations and settings changes: a change would create a new entry next to the orphan one, which may hold that base's settings (its `protected` keys among them).

Whenever the app writes the settings of a base matched by case or by file name, it moves the entry to the base's current path.

### What an outside reader can rely on

- Version 1 files keep working. The app turns a file into version 2 only on the first change made through it (a structure operation, an option, a visibility, an order, or the target or limit of a relation), changing `version` in place and keeping `properties` as it is.
- The file is replaced atomically (a temporary file and a rename), and only while it still holds the bytes the app read; a change made in between makes the app read it again.
- `relation` and `limit` in a base's entry are optional fields of version 2: a file without them means what it always meant.
- Whenever the app writes the target of a relation, it writes `format: "relation"` next to it, with the target spelled as on disk. Changing the key to another type removes `relation` and `limit` from the entry; renaming and duplicating carry them.
- Unknown fields are kept, and so are the order of keys and the raw text of numbers and strings. The whole file is written again in `JSON.stringify` layout, with the original indentation and line break, so only the spacing of hand-formatted parts changes.
- Option names are trimmed, in Unicode NFC, unique in NFC and without line breaks.
- A `custom` is always written with a `color` next to it: the named color nearest to the hex, for readers that only know names.
- When `options` is present, it is the whole list. The app never writes a partial list: the first change to a key's options writes all of them at once (the general `select` with its colors, or the values the base's notes use, in pt-BR order). `options: []` is only written when every option was deleted, or the key had no option and no value at that first change.
- A key with a general `select` gets that list copied into the base as `options` the first time the app writes anything about the key in that base (each option with its general color, and a colored value outside `select` as an option at the end), so the base never offers fewer options than the general settings did. A key without one gets `options` only when its options are first changed.
- A file the app can't read with certainty (not strict UTF-8, a repeated key, broken JSON, a version other than 1 or 2, a `bases` or entry of the wrong shape, a link or junction in place of the file or its folder) is never written over: the change is refused.

## Types, display and editing

- **Type icon.** Every key shows an icon of its type, for every reader. Hovering it gives the type's name.
- **Formats.** A `url` value is a link only when it is a whole `http(s)` URL; an `email` with a plain address shape becomes `mailto:`; a `phone` with 3 to 15 digits becomes `tel:`. Anything else shows as plain text: a value of these formats never shows as a wikilink or an image.
- **Suggestions.** On a note of a base, the value editor suggests the base's options and the values used in that base's notes, not in the whole vault. The suggestions come from the last build.
- **New options while editing a value** (with `manageProperties` on): typing a new value into a select or multi-select whose base declares `options` also appends it as an option, with no color. It works on a `protected` key too.
- **Relation** is a type like the others, picked in the type menu together with its target (see [Relations](#relations)). An existing relation is renamed, duplicated, deleted, hidden and reordered like any other property; declaring it a `multi-select` in a base turns it into a plain list for that base's notes.

## Relations

A relation is a list property whose items cite notes. On disk it stays a plain Obsidian list of `[[links]]`, one item even when it is limited to one page. The relation has a **target**, which decides the notes its picker offers:

- a **folder**: the notes in it and in its subfolders;
- a **base** (a `.base` file): the notes its global filter accepts, wherever they are. A note that is also in another base still counts.

Notes hidden by `.viewerignore`, tabs, comments and canvases are never offered. A value can cite a note outside the target, or hold plain text: it shows and saves as it is.

The relation is one-way: nothing is written into the notes it cites.

### Setting it up

With `manageProperties` on, from the property menu:

- **Type → Relation**, or **+ Add property** with the type Relation, asks for the target: a search field, the supported bases first and then the folders with notes, and a **One page** switch. The usual preview and confirmation follow, and the preview says how many items are already links, how many become links and how many stay as plain text (see [Type conversion](#type-conversion)).
- An existing relation has **Related to** and **Limit** in its menu. They change only the base's settings, at once, with no note touched. A key that is `protected` or `readonly` refuses them.

The interface always writes the base's own entry. The general `relation`, which counts for every note, is edited by hand in the file.

### Creating a note

With `"createNotes": true` in `vaults.config.json`, or the **Create notes** checkbox in the admin panel, **Create** in the picker makes the note itself. The flag is off by default, needs no rebuild and is independent of `manageProperties`: it works for editors and admins on any relation they can edit, in a note of a base or not. With it off, Create only writes the link, which stays dead until the note exists.

- **When.** Choosing Create adds a provisional item (dashed underline). The note is created when the property is saved, in the same request, just before the value. Esc, or the × of the item, gives it up and leaves nothing behind. If the value can't be saved, the note is removed again. Up to 20 notes per save.
- **Where.** In the folder of the relation or, for a base, in a folder where the note can enter the base: the one its filter names, else the ones its notes are in when the filter only tests part of the folder's path, else the folder of the `.base` itself. With more than one, the menu has one line per folder ("Create X in Places") and Enter alone doesn't choose. A folder the filter names and that doesn't exist yet is created.
- **With what.** The vault's `titleProperty` (when it has one) with the name, and what the base's filter requires (`tags.contains("City")` gives `tags: ["City"]`), in the base's `order`. The body is empty, and with nothing to write the file is empty, as in Obsidian.
- **When the filter doesn't say the value** ("has a `kind`", or different values accepted), the app uses the value that all the base's notes in that folder share, when there are two or more of them and the value doesn't cite an image of the vault. Otherwise the key is written empty and the option warns that the note stays out of the base until it is filled in. The picker still finds such a note by typing its whole name, and offers it, with the same warning, instead of Create.
- **The name** can't be empty, start or end with a dot, hold `/`, `\`, `[`, `]`, `|`, `#`, `^` or a character Windows rejects, be a Windows device name (`CON`, `NUL`, `COM1`, with or without an extension), end in `.md`, `.canvas`, `.base` or an image extension, or pass 200 bytes in UTF-8. Nor can it be the name of a note the relation already offers, or of a note or canvas in that folder, ignoring case and Unicode form. When the target is a folder, the name of a child note (a tab) anywhere inside it is refused too, although the picker doesn't list it. No note is ever written over.
- **The link** is `[[Name]]` when that name leads to the new note, else `[[Folder/Name]]`.

Create isn't offered, with the reason in the picker, when the folder or the base of the relation doesn't exist, the base is unsupported, its filter opens into more than 64 alternatives, or no folder fits it. A filter that only accepts a value citing an image of the vault (`cover == "[[x.png]]"`) counts as one no folder fits: the app never writes such a value.

If the save is refused, the editor opens again with what was chosen and the reason. When the value changed on disk meanwhile, the choice is joined to the value now on disk; in a relation limited to one page there is nothing to join, so the row shows the value on disk and the choice is dropped.

### One page

In a relation limited to one page, picking another note replaces the current one. Turning the limit on doesn't cut anything: a note that already cites several keeps showing them all. The server then refuses a value with more than one item unless it has fewer items than before.

## Order and visibility

- The Properties block shows the base's `order`; keys outside it come after, in the order of the note.
- **Reordering:** drag a property by its handle (mouse, touch or pen), or focus the handle and use the arrow keys (Space or Enter picks it up and drops it, Esc cancels). The new order shows at once and is saved to the base's `order`.
- **In the note:** with `manageProperties` on, each time the app saves a value of a note (or an operation writes it), the note's visible keys trade places among themselves to follow the base's `order`. Hidden keys (`cover`, `cssclasses`, `note_type` and the like) stay where they are. A note with a comment at column 0 inside its frontmatter, an anchor or alias, or any shape the app can't rewrite safely gets its value saved without the reordering. No value changes. In a base with no `order`, notes are never reordered.
- **Visibility:** `hide` always hides the property; `hide-empty` hides it while it has no value. Hidden properties go behind a "{n} more properties" button at the end of the block, for every reader; opening it shows them, with "Hide {n} properties". That state lives only in the open page.

## Missing keys

Every key listed in a base's `properties` is a **managed key**. A note of the group that lacks a managed key shows it as an empty row, as in Notion, where every page of a database has every property. With `manageProperties` on, an editor can fill it: the key is written into the note at its place in the base's `order` (right after the nearest key before it that the note has; before the first key when there is none; at the end for a key outside `order`). A note with no frontmatter gets one. This is the only case where editing a value writes a new key.

A key that only some notes have, and that the base doesn't manage, keeps showing only on those notes until it gets settings in the base: creating, renaming, duplicating or changing the type of a key, and changing its visibility, its options or the target or limit of a relation, all give it an entry.

A missing row also counts as a property: a note of a base with managed keys gets a Properties block (and, on vaults with comments, a comment strip) even without frontmatter.

## Options and colors

The **Options** item of a select or multi-select's menu lists its options, one compact row each: the declared ones, then the values the base's notes use that aren't options yet (marked as such). From there an editor can:

- **create** an option (type its name in the field at the top and press Enter);
- **reorder** them by their handles (pointer or keyboard);
- open one to edit it. Clicking a row opens a small editor over the list, beside that row, with the name (Enter renames), **Delete** and the colors; clicking another row switches to it, and Esc or a click outside closes it (Esc closes the editor first and the menu, or the value selector, only on the next press). The colors are a list, as in Notion: `default` first, then the 9 colors, each with its swatch and a check on the current one, or a custom color.

Create, reorder and color change only the base's settings, at once, and are allowed on a `protected` key. Rename and delete change the notes that use the option, so they are operations, with a preview and a confirmation inside the editor (see below); a protected key refuses them.

### From the value selector

An editor who manages the base can do the same without opening the property menu, from the selector that suggests values while a select or multi-select is being edited (not on a relation, whose suggestions are notes):

- each suggestion that is an option of the base has a **…** at the end of its row. It opens the same editor beside the list, while the rest of the row still picks the value. With the keyboard, **Right arrow** in the field (cursor at the end) opens the editor of the active option;
- while the field is empty, each suggestion that is a declared option also has a **handle**: drag it to reorder the options. The new order is saved at once; options that aren't on screen (already chosen, behind "{n} more", or not declared) keep their place among themselves. Typing in the field hides the handles. The handles are for the pointer; reordering with the keyboard is in the property menu;
- the suggestions follow the order of the base's settings, so a reorder shows at once, even before the next build. Without management they come in the order of the last build.

Renaming or deleting an option from the selector closes it without saving a change of value, since the operation replaces the values in the notes.

A long option name is cut with an ellipsis in the options list and in the selector's suggestions, and so is a long property name in the Properties block; in the three places the full name is the tooltip when it is cut.

### Custom colors

**Custom color…** opens a picker with the browser's color input, a hex field and an opacity from 0 to 100 %, with a preview in the light and the dark theme side by side. An option without a custom color starts from the pure tone of its named color at 41 %, the opacity at which each pure tone looks like its palette color in both themes.

- The chip's background is the hex mixed with each theme's page background at the chosen opacity; at 100 % it is the hex itself. The mix is computed when the vault is built, so after a change to the app's page colors the chips of a vault keep the old mix until its next build.
- The text is pure black or pure white, whichever contrasts more with that background; one of the two always clears 4.5:1.
- The file stores `custom: { hex, opacity }` next to `color`, the named color nearest to the hex (by color distance to each palette color's pure tone), for readers that don't know custom colors. Picking a named color later removes the custom one.

## Structure operations

| Operation | In the notes of the group | Outside the notes |
|---|---|---|
| Create | adds the key after the last one, empty (`false` for a checkbox, `[]` for a list); a note without frontmatter gets one | `types.json` declares the type; the base's settings get the key with its `format`, and the target and limit of a relation (so the base manages it), at the end of `order` when the base has a non-empty `order` |
| Rename | changes only the key's text; the value stays, and so does the position unless the base's `order` reorders the note. A change of case only is allowed | the `.base` (columns, sort, grouping, image, sizes, summaries; never filters or formulas), `types.json`, the base's settings |
| Duplicate | adds `X (cópia)` right after the key, with the same value (`X (cópia 2)` and so on when taken) | `types.json` gives the copy the key's declared type; the base's settings give the copy the key's entry (options and colors included, `protected` left out), right after the key in `order`. The `.base` isn't touched |
| Change type | converts the value (table below) when it doesn't already read as the new type | `types.json`, the base's settings; becoming a select creates options from the converted values, becoming a relation stores its target and limit, and leaving one removes them |
| Delete | removes the key's lines | the `.base`, the base's settings; `types.json` only when no note of the vault uses the key any more and no other base declares it |
| Rename option | turns the option into the new name in every note that has it | the base's settings |
| Delete option | empties a select; takes the item out of a multi-select | the base's settings |

The key is reached in any case and Unicode form (`status`, `Status`), as in Obsidian. A note with two spellings of the key is a failure and isn't touched.

### Preview and confirmation

Every operation that writes notes has a dry run, used by the confirmation in the menu and by the script without `--yes`. It counts:

- the notes that would change;
- the notes that would **lose** a value (a delete, a deleted option, a conversion that drops something), shown in the danger color;
- the notes expected to fail;
- when the type becomes a relation, the items that are already links, the ones that become links and the ones that stay as plain text;
- the notes outside the base that have the key too (they don't change);
- the notes left out, and why (a conflict, `.viewerignore`, a note that couldn't be read);
- warnings: a formula or a view filter reads the key (they are never rewritten), or the `.base` can't be rewritten safely.

Starting checks again, on disk: the group is read from the notes, not from the last build, and frozen for the whole operation. If more notes would lose a value than the confirmation showed, the operation refuses and shows the new preview.

### Running

The operation runs in the background: the request answers once the plan is ready, and the Properties block shows the progress. Closing the tab doesn't cancel it. There is one operation per vault at a time, and it holds the vault's write queue until it ends, so value edits and comments don't go through meanwhile: the server answers them with a "busy" refusal, the page shows a "please wait" notice and sends them again by itself, and when the operation lasts more than 30 s the page shows a busy error with nothing written.

Each note is written with the same safe edit a value change uses: only the lines that change are rewritten, and the note is replaced only while it still has the bytes that were read. A note that keeps changing, or that the safe edit refuses (an anchor, a shape it can't rewrite), is a failure and the others go on. A note already in its final state isn't written, so running an operation twice never applies it twice.

The steps run in this order: the notes, the `.base`, `types.json`, the base's settings, then one rebuild of the vault. The settings are updated even when some notes failed.

Each run logs one line, `[properties] <op|continue|abandon|undo|undo-continue|undo-abandon> "<user>" "<vault>" "<base>" <operation> <written>/<total> falhas <n>`.

### Stopped operations

Before the first note, the operation writes `data/<slug>/pending-operation.json`: the operation, its plan, the frozen notes and the ones remaining. It lives in `data/` and not in the vault because it is the state of this machine, while the vault may be synced elsewhere. The file is also the lock between the server and the script, and the process running the operation renews a time stamp in it every 5 seconds.

- A run that ends without failures deletes it.
- A run that ends with failures keeps it, with the failed notes as the ones remaining, and marks it stopped: from then on any process (the server, the script, a server restarted in the meantime) reads the operation as stopped at once. An Abandon that keeps the operation does the same.
- A server restart in the middle leaves it as it was; once its stamp is 30 seconds old, the operation counts as stopped.

A stopped operation shows on its base with:

- **Continue** (or **Try again**, when there were failures): a preview of the remaining notes, then the same confirmation. It redoes only the remaining notes and the settings steps not done yet, with the plan decided at the start (the copy's name, the types, the options), so it does what the first run would have done.
- **Abandon**: writes the settings steps not done yet and gives up the remaining notes, which keep their old state; the confirmation says how many. A note with a permanent problem never holds the vault: abandon it.

Continue and Abandon name the stopped operation the strip shows. If another one took its place since the page read the state, nothing is done, and the strip shows the current state with a warning.

While an operation is stopped, values still edit normally. Settings changes (visibility, order, options, the target and limit of a relation) are refused in that base, and no other operation can start in the vault. A settings step that keeps failing for good (a `.base` that was deleted, a malformed `types.json`, a read-only file) is listed as not done and Abandon still ends. Only a failure that may pass by itself (a file held by another program, a full disk, a disk error) keeps the operation stopped after Abandon, so it can be run again.

### Type conversion

A value that already reads as the new type is left as it is, as Obsidian does (`rating: 3` stays when the key becomes text).

| From → to | Rule |
|---|---|
| anything → text, URL, email, phone | the value as text: a date as `dd/MM/yyyy` (as the Properties block shows it), a checkbox as the text `Sim`/`Não`, a list joined with `, ` (wikilinks stay raw) |
| list → select | the first item; any other item is lost |
| anything else → select | the text it shows, on one line (line breaks become spaces) |
| list → multi-select | the same items, without repeats |
| text → multi-select | split at commas (not inside a `[[wikilink]]`), without repeats |
| select, URL, email, phone, number, date → multi-select | one item, never split |
| → relation | the items a multi-select would have (a list keeps its items, a text is split at commas); a link stays as it is, a text equal to the file name or the title of exactly one note of the target, ignoring case and Unicode form, becomes its link, and any other text stays as plain text. A text that is, whole, the name of a note of the target (`Silva, Ana`) isn't split. No text counts as lost; the seconds of a date and time do, when the result doesn't keep them |
| → number | a number, with a decimal point or comma and optional thousands separators; anything else becomes empty (a loss) |
| → date, date and time | `yyyy-MM-dd[THH:mm]` or `dd/MM/yyyy[ HH:mm]` that exists in the calendar; a date gets `00:00` as time; anything else becomes empty (a loss) |
| → checkbox | `true`, `sim`, `yes`, `1`, `x` (any case) check it; `false`, `não`, `nao`, `no`, `0` uncheck it; anything else unchecks it (a loss) |

A number that doesn't keep what the text said (`0012`, digits past the precision) also counts as a loss, and so do the time a date drops (unless it is `00:00`) and the seconds of a date and time, unless the result keeps them.

### Refusals

An operation is refused, with a message and nothing written, when:

| Code | Reason |
|---|---|
| `unsupported-base` | the base is unsupported (see above) |
| `orphan` | the base has no entry of its own while the file has an orphan entry: relink it first |
| `name` | the new name is invalid (empty after trimming, a control character or line break, more than 100 characters); or the key being changed exists neither in the group's notes nor in the base's settings. For options: the new option name is empty, has a line break, is longer than 10,000 characters, would change the type a text value infers (a name that looks like a date), or cites a vault image (an image path, an image wikilink or an image embed `![[…]]`) |
| `reserved` | the key being changed is one the app hides (`cover`, `cover_y`, `banner`, `banner_height`, `cssclasses`, `notion-id`, `tab_label`, `note_type`), `parent` or `order` (exact names, on any note), `tags` or `aliases`; a new name can't be any of those either, nor a `cover_`/`banner_` position or height key, nor the vault's title or cover property (or the cover's position and height keys) |
| `exists` | the new name is already a key of some note of the group or of the base's settings, comparing in NFC and ignoring case (the key itself doesn't count, so a case-only rename passes); or some note of the group couldn't be read and may hold it. For options: the new name is already an option or a value in use |
| `filter` | the base's global filter reads the key, or would read the new name (notes would enter or leave the group halfway) |
| `protected` | the key is `protected` in this base |
| `readonly` | the key is `readonly` in the general settings |
| `title-property` | the key is the vault's `titleProperty` or `coverProperty` |
| `nested` | changing the type, while some note holds a nested value or a vault image in the key |
| `other-base` | changing the type of a key that another base protects (the type is the whole vault's) |
| `other-type` | the new name is already used outside the base with another type (the message says which, and in how many notes or in which base) |
| `target` | creating a relation, or changing a type to one, with a target that isn't a supported base or a folder with notes |
| `option` | renaming or deleting an option of a key that isn't a select or multi-select, or that neither the group's notes nor the base's settings have, or an option that isn't in its list |
| `running`, `pending` | another operation is running in the vault, or one is stopped; these come first |
| `disabled` | `manageProperties` is off (the script's preview and `bases` still work; every route of the feature answers 403) |

Renaming and deleting options accept `tags`, `aliases` and the title and cover properties, since only values change; a hidden key, a filter key, a protected and a read-only key still refuse.

## The script

`scripts/properties.ts` runs the same engine from the project root (where `vaults.config.json` is):

```bash
npx tsx scripts/properties.ts <command> --vault <slug> [--base <path of the .base>] [options] [--dry-run | --yes]
```

| Command | Options |
|---|---|
| `bases` | lists the bases, whether each is supported (and why not), its note count, the notes in conflict, the entry that counts for it and the orphan entries |
| `create` | `--key`, `--format`; with `--format relation`, `--target` and optional `--limit 1` |
| `rename` | `--key`, `--to` |
| `duplicate` | `--key` |
| `retype` | `--key`, `--format`; with `--format relation`, `--target` and optional `--limit 1` |
| `delete` | `--key` |
| `rename-option` | `--key`, `--option`, `--to` |
| `delete-option` | `--key`, `--option` |
| `relink` | `--base`, optional `--entry` (the orphan entry to move) |
| `continue`, `abandon` | none: they act on the vault's stopped operation, or on a stopped undo |
| `operations` | lists the operations in the history (id, date, who, what it did, notes changed, whether it can be undone), the newest first; optional `--base` |
| `undo <id>` | undoes a whole operation; the id comes from `operations` |

Formats: `text`, `number`, `select`, `multi-select`, `date`, `datetime`, `checkbox`, `url`, `email`, `phone`, `relation`. `--target` is a folder of the vault or the path of a `.base`; it is required with `relation` and refused with any other format, and so is `--limit`.

For example, to rename an option in every note of a base, first see the preview, then apply it:

```bash
npx tsx scripts/properties.ts rename-option --vault my-vault --base "Notes/My Base.base" --key status --option todo --to "to do"
npx tsx scripts/properties.ts rename-option --vault my-vault --base "Notes/My Base.base" --key status --option todo --to "to do" --yes
```

To undo an operation (what comes back and what doesn't is in [history.md](history.md)), find its id, see the preview, then apply it:

```bash
npx tsx scripts/properties.ts operations --vault my-vault --base "Notes/My Base.base"
npx tsx scripts/properties.ts undo <id> --vault my-vault
npx tsx scripts/properties.ts undo <id> --vault my-vault --yes
```

On the page, the strip that shows the end of an operation has an "Undo" button, with the same preview.

Only the newest operation of a base not undone yet can be undone; undoing it frees the one before, and the refusal of an older one gives the id to start from. A note edited since then gets back only what the operation changed, and one whose property itself was edited stays as it is: the script lists those with the reason, and they are not an error. An undo that stops halfway is resumed with `continue`; `abandon` leaves what already came back and writes nothing else, so its exit code is 0 even with notes left. When settings made later on a created property (options, colors, visibility, the target and limit of a relation) would go away with it, or a target or limit chosen after the type change being undone would, the preview says so, and `--yes` only confirms what it printed.

- Without `--yes`, or with `--dry-run`, nothing is written: it prints the preview (or the state).
- With `--yes` it confirms the loss its own preview showed, writes, waits for the end and then for the vault's build.
- Writing needs `manageProperties` on; `bases`, `operations` and the preview work without it.
- `--user <name>` is the name written to the log (default `script`).
- The exit code is 1 on a refusal, an error, a failed note, a failed build, an operation of another process and an `abandon` that couldn't write some settings (it lists them); otherwise 0. Without `--yes` it is also 1 on a preview with a refusal, an `abandon` while the operation runs in another process and a `continue` with no readable pending file.

The script runs outside the server, so it doesn't share the server's write queue: it relies on the pending file (it refuses while an operation is running or stopped) and on the byte comparison before each write.

## Known limits

- **Another tab doesn't see an operation at once.** A tab that is already open shows an operation started elsewhere (another tab, another person, the script) only after its page refreshes: when the build that ends the operation changes the page, on a reload, or when an action of its own is refused because of the operation (then it reads the state and shows it).
- **A new note can take over links.** `[[Name]]` leads to the note with that file name on the shortest path. When a new note has the name of an existing one outside the relation's target, it receives from then on every `[[Name]]` of the vault that led to the existing note if its own path is shorter (fewer folders), or if both are at the same depth and the build scans the new one first.
- **A crash can leave a created note uncited.** The note is written just before the value. If the server dies between the two, the note stays in the vault and the property doesn't cite it. Pick it in the relation once the vault is built, or delete it.
- **A created note that couldn't be removed.** When the value isn't saved and the note can't be deleted either (another program holds it, or already changed it), the error names the note that stayed.
- **Some filters offer no Create.** One that opens into more than 64 alternatives, or for which the app finds no folder: a `file.folder == "world"` when the folder on disk is `World`, say, or a filter that only tests part of the folder's path in a base with no notes yet. The relation still offers its notes.
- **Commas split a text that becomes a relation.** A text with several names is split at every comma, so `Silva, Ana, Bob` gives three items even when a note is called `Silva, Ana`. Only a text that is that name alone stays whole.
- **No `/` in a new note's name.** Typing `Places/Harbor` doesn't create `Harbor` in `Places`: a name with `/` offers no Create, and the folder comes from the relation.
- **Another base's filter isn't checked.** Creating, renaming or duplicating to a name that the global filter of *another* base reads is not refused; only the base's own filter counts. Giving that key a value later can make the note enter the other base too, and then it is in conflict (no operation touches it, and it shows the general settings).
- **Refusing a name the base's filter reads goes beyond Obsidian.** Obsidian would accept creating, renaming or duplicating to such a name; the app refuses it (`filter`), since notes would enter or leave the group halfway through the operation.
- **A disk error that never passes holds the vault.** Errors such as `EIO` or `UNKNOWN` count as passing ones, so if one keeps happening on the `.base`, `.obsidian/types.json` or `.vaultwright/properties.json`, every Abandon ends with the operation still stopped, and no other operation can start in the vault. To free it, with no operation running: delete `data/<slug>/pending-operation.json` (and `data/<slug>/pending-operation.claim`, if it is there) by hand. The notes the operation didn't reach keep their old state, and the settings steps it didn't do stay undone: check that file, the `.base` and `types.json` by hand.
- **A file held forever also holds the vault.** A file another program keeps open, or a permission that allows writing a file but not replacing it, makes Abandon end with the operation still stopped, until the file is released or the permission fixed.
- **A moved `.base` and outside readers.** When a `.base` moves and its entry doesn't follow, the app still finds the entry by the file name, but an outside tool that looks the base up by its path falls back to the general settings until the app next writes that base's settings (which moves the entry) or someone runs `scripts/properties.ts relink`.
- **`order` doesn't tell case apart.** A base's `order` treats `Status` and `status` as the same key: only the first spelling counts.
- **A crash right after converting a note, plus an outside rewrite, may convert twice.** When a type change stops right after writing a note, and that note is then rewritten outside the app in another form before Continue (the value unquoted, a date with seconds, a day that doesn't exist), Continue may not recognize the converted value and convert it again.
- **A change between the start and the note's turn isn't counted.** The preview and the start count the losses on the notes as they are then; if a note is changed outside the app after that and before the operation reaches it (say, a value given to a key being deleted), it can lose a value nobody confirmed.
- **Long operations make edits wait.** An operation on a large group holds the vault's write queue for its whole run (on the order of ten seconds per thousand notes). Value edits and comments are refused with a "busy" answer while it runs, and the page sends them again on its own for up to 30 seconds; an edit made during an operation that lasts longer shows the busy error on screen, with nothing written, and has to be made again (a property row goes back to its old value, a comment keeps its text in the field).
- **The script and the server don't share the queue.** A value edit made in the browser while the script runs an operation doesn't wait for it. The byte comparison before each write keeps one from overwriting the other, but a note can then fail in the operation and need Continue.
- **Date to text writes `dd/MM/yyyy`.** Changing a date property to text writes the date as the Properties block shows it, so anything that sorts that property as text no longer sorts it by date.
- **A crash can leave a temporary file.** If the server dies in the middle of writing a note, a temporary file named `.<note file name>.<hex>.tmp` may stay next to the note. The note itself is whole (old or new). Neither the app nor Obsidian takes the temporary file for a note; it can be deleted.
- **The options panel may show an old value after the script or a restart.** After renaming or deleting an option, the server remembers not to trust the values index until the next build ends. That memory lives only in the server process: after an operation run by the script, or after a server restart, the panel can list the old value until the build ends. Any change made from the panel reads the notes on disk and refuses if the list changed.
- **Suggestions lag behind an edit.** A value saved in the browser shows at once, but the suggestions (the values index) only include it after the vault's build ends.
- **Renaming or deleting an option rewrites list items.** In a list, only the items of that option change, but a comment at the end of a changed item's line goes with it. A list that can't be rewritten item by item (a `[a, b]` list, an item spread over several lines) is written again whole, as a block list, only when all its other items are texts; it then loses its original quotes and the comments inside it (no value changes). Otherwise the note is a failure.
- **Custom colors and readers that only know names.** The `color` written next to a `custom` is the palette color nearest to the hex, and the palette's `red` is a soft salmon, so a pure red (`#ff0000`) shows as `orange` to a reader that only reads `color`. Saving a custom color also replaces a `color` written by hand next to it with the nearest one; the picker sends nothing when the hex and the opacity didn't change, but a request with the same values made straight to the settings route still does.
- **A link option and a text option with the same label.** In a select, or a list without a relation, when an option `[[Notes/A|X]]` and an option `X` both have a custom color, the row shown right after a value edit, before the Property API answers, gives the link's chip the color of `X`, since it tells chips apart by their text; the row the API returns, like the build, gives each chip its own color.
- **Obsidian may rewrite `types.json`.** With Obsidian open, it may write `.obsidian/types.json` back from what it holds in memory, undoing a type the app declared. The next operation on that key fixes it.
- **The last check before replacing a note leaves a small window.** A change made outside the app between the last byte comparison and the moment the note is replaced is overwritten, as with value edits.
- **Builds during an operation.** A build that runs in the middle of an operation (started by something else, such as the external sync service) can show part of the notes in the new state.
- **Not atomic across notes.** An operation is resumable, not atomic: until it ends, some notes have the new state and some the old one.
