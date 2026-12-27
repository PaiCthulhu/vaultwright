# Roadmap: Vaultwright

This document says where the project is going and why. It is a statement of direction, not a schedule: nothing here has a date, and the order of the items is not a promise.

## Where this is going

Vault Viewer started as a reader: it takes Obsidian vaults from disk and publishes them, faithfully rendered, behind accounts and per-vault permissions. Everything was written in Obsidian and only read here.

The project is now **Vaultwright**: a manager for vaults, not only a reader of them. The goal is a Notion interface that stays compatible with Obsidian: a place where people read, discuss and write notes and their properties in the browser the way they would in Notion, with no third-party service in the loop.

It is made first for people who build worlds: a setting for a novel, a tabletop campaign, a long-running game. That shapes what it needs to be good at. Not many people editing the same page at once, with tasks, deadlines and agents, which is where the hosted tools are heading; but one person writing, a few people each keeping a page of their own, and many people reading. Being an interface for Obsidian vaults comes first. The tools a world needs come on top of it: see "Worldbuilding and campaigns" below.

Three principles hold through that change:

- **The vault stays the source of truth.** Whatever the app writes is a plain markdown file with frontmatter inside the vault folder. It stays readable and editable in Obsidian, by a script or by an agent, and it survives the app. There is no second database holding content: the version history is a copy of the past, and losing it loses no note.
- **Self-hosted, on your own machine.** No feature may depend on somebody else's service to work.
- **Notion in the interface, Obsidian on disk.** Where the two disagree, the interface behaves like Notion and the files stay what Obsidian expects (its own `types.json`, `.base` files and frontmatter), with the extras Obsidian has no place for kept in `.vaultwright/`.

## What is already in

The first steps away from a read-only viewer:

- **Child notes.** A note with a recognized `note_type` and a `parent` pointing at another note belongs to that note. It is left out of the tree, the search and the graph, so a note can have satellites without cluttering the vault's navigation. Membership is by `parent` alone; the folder is only a habit.
- **Tabs.** A child note with `note_type: tab` is a page of its own, reached through a tab bar that its mother and all its sibling tabs share. Each tab has its own URL.
- **Comments.** A note with a Properties block gets a comment strip between its properties and its body, on vaults that turn the `comments` option on. People who can see the vault can comment and reply (one level of replies), edit their own comments and delete them; an admin can delete any comment. Each comment is a markdown file under `_comments/` in the vault, rendered through a restricted pipeline (no raw HTML, no Dataview execution, no images). This is the first time the app writes into a vault.
- **Display names.** A user can have a display name, shown next to the username on comments. For now only an admin can set it.
- **Reader and editor levels.** Each per-vault grant is either `reader` (sees the vault) or `editor` (may also change it). Admins count as editors in every vault.
- **Property values.** The Properties block knows each property's type (from Obsidian's `types.json` or inferred from the value), and an editor changes the value of an existing property right on the page: text, number, checkbox, date, date and time, and lists with suggestions from the values already used in the vault. The app rewrites only that key's lines in the note's own file, refuses to overwrite a change made elsewhere since the editor opened, never changes a property's type, and rebuilds the vault in the background. Keys marked read-only, nested values and images stay locked. The page banner no longer takes any frontmatter value raw, since an editor now writes those keys.
- **Single select, chosen colors and relations.** A vault's `.vaultwright/properties.json` can make a text property a single choice from a list of options, pick the chip color of a value, and make a list property cite the notes of a folder, or of a base, through a Notion-style picker whose notes show by their titles. On a base, the relation is set up from the property menu, target and one-page limit included, and on vaults that turn the `createNotes` option on the picker creates the note that is missing.
- **Dataview output.** What Dataview tables and lists, and the text DataviewJS writes, show of a property value is sanitized, so a value an editor saves never becomes markup or script on a page.
- **Properties per base.** An Obsidian `.base` file groups notes the way a Notion database does, and on vaults that turn the `manageProperties` option on, the notes of a base share their properties: an editor creates, renames, duplicates, deletes and changes the type of a property in every note of the base at once, from a menu on the property's name or from a script. Multi-select, URL, email, phone and relation joined the property types. Each property has a visibility (always shown, hidden when empty, always hidden), the base has an order set by dragging, and a note that lacks a property of its base shows it empty, ready to fill. The options of a select or multi-select are edited in the interface: created, reordered, renamed, deleted and colored with the palette or a custom color. Every change that rewrites notes shows a preview counting the notes that would lose a value, refuses what would break the base, and can be continued or abandoned when it stops halfway. The settings Obsidian has no place for live in version 2 of `.vaultwright/properties.json`, a format outside tools can rely on.
- **History and restore.** Every note has its earlier versions, whether the change came from the app or from outside. An editor sees one beside the current note, restores it, and recovers a deleted note. A structure operation can be undone whole, note by note, without losing what was edited since. The history is a file inside the vault. Details in [history.md](history.md).
- **Request limits.** What keeps the app standing under load, without capping how many comments a person can post: a rest between two builds of a vault (as long as the build, from 2 to 30 s), a bucket of 30 writes per user refilled at one per second, a ceiling on the writes waiting in a vault (and none accepted while a structure operation runs), and a wait per account after five wrong passwords on the login. A refused write is answered 429 before anything is written and the page sends it again by itself, with a notice. The editor mode will go through the same check and the same resend. Details in [auth-and-hosting.md](auth-and-hosting.md).
- **An identity of its own.** A symbol, two typefaces that ship with the app and a palette of ultramarine and gold, with the rules for using them in [brand.md](brand.md).

## What comes next

### Worldbuilding and campaigns

None of these exists yet. They are the reason the rest is being built, and each will read the same notes and properties the vault already has, with nothing stored outside it.

- **Timeline.** Notes placed on a line of time by a date property, for the history of a world or the sessions of a campaign.
- **Family and organization trees.** People and groups drawn by the relations between their notes: who descends from whom, who answers to whom.
- **Factions and their relations.** A view of groups and what stands between them (allied, at war, in debt), read from relation properties.
- **Fictional calendars.** Dates in a calendar that is not ours: its own months, weeks and years, so a timeline can be told in the world's own time.

### Writing notes

- **Editor mode.** Creating and editing notes in the browser. Today a note is only created from a relation's picker, with no body. This is the step that turns the reader into a manager, and the largest one: it needs a write path for notes as careful as the one comments have (atomic writes, conflict detection against changes made in Obsidian, nothing written outside the vault).
- **`note_type: section`.** A third kind of child note in the same note format, next to tabs and comments. It is not recognized yet: a note with that type is shown as an ordinary note.

### Properties

- **More property types.** Status (a select with fixed groups), the file's created and last edited times, and the Notion types that need more than a value in the frontmatter (formulas, rollups, people, files).
- **Creating a base from the interface.** Today a base is a `.base` file written in Obsidian; the app only manages the properties of the bases it finds. It matters more because properties are managed only in bases, as in Notion: a note in no base shows and edits the values it has, but the app doesn't add, rename or delete its properties. To give such notes more, put them in a base.
- **Rewriting what reads a property.** Renaming or deleting a property updates the base's columns and sorting, but never its formulas and view filters, nor the Dataview queries of the vault; the preview only warns about the first two.

### History

- **Text comparison of the body.** The window shows two versions side by side and highlights the properties that differ; in the body, the reader has to find the change.
- **Comparing any two versions.** Today one side is always the current note.
- **Restoring only part of a note,** such as one property or only the body.
- **Redo.** An operation that was undone has to be made again.

### People

- **Profile page.** Let users edit their own display name instead of asking an admin.
- **Username validation in the admin.** Usernames are not validated on creation today. Leading or trailing spaces and control characters should be refused, since a comment's author is matched by the exact username.
- **Reusing a username.** Authorship is the username written in the comment file. A new account created with the username of a deleted one inherits the old account's comments, with the right to edit and delete them. This needs either a stable author id or a rule against reusing usernames.

### Comments

- **Reactions** on a comment.
- **Notifications** when someone replies to you or comments on a note you follow.
- **Real time.** Today a comment reaches other people after the vault's next build, through the open tab that refreshes itself. A live channel would deliver it at once.
- **Deeper reply threads.** Replies have one level; a reply to a reply is stored under the conversation's first comment.
- **Search in comments.** Comments are left out of the search on purpose today.
- **Comments in Obsidian.** The files are already in the vault, but Obsidian shows them as loose notes in a folder. Something on the Obsidian side should show them on the note they belong to.
- **Orphan cleanup.** A comment whose note was renamed or deleted stays on disk and shows up nowhere. There should be a way to list such comments and to re-attach or remove them.
- **Idempotency key on comment creation.** A request that times out after the file was written can be sent again and create the same comment twice.
- **Strip state while the global graph is open.** Opening the global graph resets the comment strip, so a comment being typed is lost.
- **Ghost comment in a hidden tab.** If a user posts a comment and switches browser tabs before the page refreshes, and meanwhile the build publishes that comment and someone else deletes it, the strip still shows it when the user comes back, until a reload. Editing it fails with "no longer exists". Telling "not built yet" from "built and then deleted" needs information the page output doesn't carry today.
