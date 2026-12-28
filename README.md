<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/lockup.svg">
    <img src="public/brand/lockup-light.svg" alt="Vaultwright" height="76">
  </picture>
</h1>

<p align="center"><em>Raise worlds that stand on their own.</em></p>

[![License: CC BY-NC 4.0](https://img.shields.io/badge/License-CC_BY--NC_4.0-lightgrey?logo=creativecommons&logoColor=white)](LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js&logoColor=white)](https://nextjs.org)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-38BDF8?logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
[![i18n](https://img.shields.io/badge/i18n-EN_·_PT--BR-success)](#adding-a-language)

A self-hosted, multi-vault, access-controlled, Notion-style interface for [Obsidian](https://obsidian.md) vaults — built to render the plugins and syntax a real vault actually uses, and to edit notes and their properties the way Notion does while staying compatible with Obsidian.

It is made first for people who build worlds: a setting for a novel, a tabletop campaign, a long-running game. One person writes, a few people each keep a page of their own, and many people read.

> **How it started:** as yet another Obsidian publish tool, called Vault Viewer. It exists because the existing ones didn't cover my case: faithful rendering of the plugins I rely on, fully self-hosted, multiple vaults from one instance, and per-user access control.

> **What it is now:** **Vaultwright**, a Notion interface that stays compatible with Obsidian: the vault on disk is the source of truth, and everything the app writes is plain markdown, frontmatter or config that Obsidian reads, plus a [history](#version-history) of the notes' earlier versions.

> **Where it is going:** tools for worldbuilding and for running campaigns, on top of that interface: timelines, family and organization trees, a view of factions and their relations, fictional calendars. None of them exists yet; the [roadmap](docs/roadmap.md) says what does and what comes next, and the [brand guide](docs/brand.md) explains the name and the symbol.

---

## Why another one?

There are great tools for publishing Obsidian vaults — [Quartz](https://quartz.jzhao.xyz/) and [Digital Garden](https://dg-docs.ole.dev/) chief among them. I built this because I wanted **all** of the following at once:

- **Plugin/syntax compatibility** — banners, multi-column layouts, callouts (including custom ones), Dataview (DQL *and* DataviewJS), galleries, Mermaid, LaTeX, Canvas, etc. — rendered the way they look in Obsidian.
- **Self-hosted** — runs on my own machine/server, no third-party publishing service.
- **Multi-vault** — several vaults served from a single instance.
- **Per-user access control** — accounts with admin/user roles and per-vault permissions, each at the **reader** or **editor** level.

**If that describes your case, make yourself at home.** If you just want a public, zero-auth digital garden, **Quartz** or **Digital Garden** will probably serve you better — they're more mature for that use case and don't carry the auth/multi-tenant machinery.

---

## What it does

### Obsidian compatibility (build-time rendering)

- **Banners / cover images** — configurable cover property per vault (`cover`, `banner`, …), with `_x`/`_y` focal position, fading smoothly into the page background.
- **Callouts** — foldable (`[!note]+/-`), markdown in titles (bold, links, headings), per-type colors/icons, custom types (e.g. `userinput`), and callouts nested inside blockquotes/columns.
- **Multi-column layouts** (` ```col / ```col-md `) with `flexGrow` and `textAlign`.
- **Dataview** — both **DQL** queries and **DataviewJS** (executed in a sandboxed mini-DOM at build time), including image galleries and cards. Dataview blocks work even when nested inside callouts/columns.
- **Mermaid** diagrams (rendered client-side) and **LaTeX** math (`$$…$$`, via KaTeX).
- **Wikilinks** — by filename *or* relative path, with aliases and heading anchors (`[[Page#Heading|alias]]`).
- **Canvas** (`.canvas`) — rendered as a responsive, positioned layout (text/file/image/group nodes).
- Image captions, `==highlights==`, Obsidian-permissive bold/italic, image embeds with `|width`, and more.

### Viewer UI

- **Three-panel layout**: collapsible file tree · content · graph/index/backlinks.
- **File tree** with search, expand/collapse-all, **Notion-style folder notes** (a folder with a same-named page acts as both folder and page), animated expand/collapse, and middle-click/ctrl-click to open in a new tab.
- **Folders open as auto-generated index pages** (a list of their contents) — handy on mobile.
- **Local graph** (current page + direct neighbors) and a full **global graph** of every page, both interactive (click a node to navigate).
- **Right panel** with collapsible sections: local graph, **table of contents**, and **backlinks** ("mentioned in"). Collapse state persists across navigation within a session.
- **Properties block** — a collapsible, Obsidian-style frontmatter table at the top of each page, with property types (from Obsidian's `types.json` or inferred from the values), list values as colored chips (a vault can pick the chip color of a value, make a text property a single choice from a list of options, and make a list property cite the notes of a folder or of a base with a Notion-style relation picker, whose notes show by their titles instead of chips, in its `.vaultwright/properties.json`), empty properties shown as "Empty", locked (read-only) properties marked with a lock; editors (and admins) change property values right on the page, Notion-style: the change shows at once and the vault rebuilds in the background; wikilink values become links, image properties (e.g. `screenshots`) become clickable thumbnails.
- **Properties per base** — an Obsidian base (a `.base` file) works like a Notion database: on a vault with `manageProperties` turned on, editors create, rename, retype, duplicate and delete a property in every note of the base at once, set its visibility, drag the properties into the base's order, and edit the options and colors of a select. See [Properties per base](#properties-per-base).
- **Version history** — every note keeps its earlier versions, made in the app or outside it: editors see one side by side with the current note and restore it, and admins recover deleted notes. See [Version history](#version-history).
- **Interactive Dataview tables** (filter + sort) and **Notion-style filters** for galleries.
- **Link hover previews** — internal links show a thumbnail + snippet; external links fetch Open Graph metadata (title/description/image/favicon).
- **Image lightbox**, dark/light theme, mobile drawers, and SPA navigation.
- **Localized UI** — ships with **English** and **Brazilian Portuguese (pt-BR)**, with a language switcher in the top bar. The browser language is used on first visit (falling back to English); the choice is then remembered per user. Adding a language is plug-and-play — see [Adding a language](#adding-a-language).

### Child notes, tabs and comments

- **Child notes** — a note whose frontmatter has `note_type: tab` or `note_type: comment` and `parent: "[[path/of/mother]]"` belongs to that mother note. It is left out of the file tree, the search and the graph. Membership is by `parent` alone (a path from the vault root, quoted), whatever folder the file is in.
- **Tabs** — a `note_type: tab` child is a page of its own, reached through a **tab bar** shown on its mother and on every sibling tab. The mother comes first (labelled with its `tab_label`, or its title), then the tabs by `order`. Each tab has its own URL, so reload, back and copied links work.
- **Comments** — on a vault with `comments` turned on, every note with a Properties block gets a **comment strip** between the properties and the body: the latest conversations, one level of replies, edit and delete. Anyone who can see the vault can comment; only the author edits; the author or an admin deletes. A comment is a markdown file the app writes under `_comments/` in the vault (the only thing it writes in that folder), rendered in a restricted way: no raw HTML, no Dataview execution, no images or embeds. See [Comments](#comments).

### Hosting & administration

- **Multiple vaults** from one instance, each with its own config.
- **Accounts** with admin/user roles; **per-vault access** granted per user, as **reader** or **editor** (admins see everything and count as editors in every vault). People choose their own **display name** on their profile page; it shows on their comments and in the history.
- **Admin panel** to manage users and vaults (create/edit/delete a vault, set its home page, cover/title property, turn comments and property management on, recover deleted notes, and trigger rebuilds — all from the browser).
- **`.viewerignore`** (gitignore syntax) per vault to hide files/folders from the build.

---

## Screenshots

> The screenshots show a made-up vault, kept in `examples/vaults/`. They live in `docs/screenshots/`.

| Vault list | Page with banner + properties |
| --- | --- |
| ![Vault list](docs/screenshots/vault-list.png) | ![Page](docs/screenshots/page.png) |

| Global graph | Admin — vaults |
| --- | --- |
| ![Global graph](docs/screenshots/graph.png) | ![Admin vaults](docs/screenshots/admin-vaults.png) |

---

## Getting started

### Requirements

- **Node.js 20+**
- npm (or your package manager of choice)
- An Obsidian vault (a folder of `.md`/`.canvas` files) somewhere on disk

### 1. Install

```bash
git clone <your-repo-url> vaultwright
cd vaultwright
npm install
```

### 2. Configure the environment

Create `.env.local` (see `.env.local.example`):

```bash
# A long, random string used to sign session JWTs.
JWT_SECRET=replace-with-a-long-random-32+-char-string
```

> Generate one quickly: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

### 3. Create the first admin user

The SQLite database (`users.db`) is created automatically on first use. Seed an admin:

```bash
npx tsx scripts/seed-admin.ts <username> <password>
# defaults to: admin / admin123  (change it after first login)
```

### 4. Register a vault

Vaults are described in `vaults.config.json` at the project root. This file is gitignored (it holds machine-specific absolute paths) — create it from the example:

```bash
cp vaults.config.example.json vaults.config.json
```

Then edit it **or** add vaults from the admin UI (step 6).

```jsonc
{
  "vaults": [
    {
      "slug": "my-vault",                 // URL-safe id; the data key — don't change it later
      "name": "My Vault",                 // display name
      "path": "C:\\Users\\me\\My Vault",  // absolute path to the vault folder on the server
      "description": "Notes about things.",
      "homePage": "Home",                 // filename (or title) of the landing page
      "coverImage": "assets/banner.png",  // relative path to the card image (or null)
      "titleProperty": "title",           // optional: frontmatter property to use as page title
      "coverProperty": "cover",           // optional: frontmatter property holding the banner (cover/banner)
      "comments": false,                  // optional: turn comments on for this vault (default: off)
      "manageProperties": false,          // optional: let editors change the properties of the vault's bases (default: off)
      "createNotes": false                // optional: let editors create notes from the picker of a relation (default: off)
    }
  ]
}
```

> `path` is an absolute path on the machine running the app. `vaults.config.json` therefore contains machine-specific paths — consider keeping a `vaults.config.example.json` in git and gitignoring the real one if you share the repo.

No vault at hand? `examples/vaults/` holds three small made-up ones, the same that appear in the screenshots: `lantern-coast` (a setting with places, people, factions and session recaps; its card image is `assets/night-over-the-coast.png`), `ashen-road` and `house-rules` (card image `assets/cover.png` in both). Point `path` at the absolute path of one of those folders.

### 5. Build a vault

Rendering happens ahead of time (build step), writing the output to `data/<slug>/`. Images are not copied: the build records the ones the pages cite in `data/<slug>/assets.json`, and the viewer serves them straight from the vault folder.

```bash
# Build one vault
npx tsx builder/index.ts --vault my-vault

# Build every vault in vaults.config.json
npx tsx builder/index.ts --all
```

Re-run this whenever the vault's content changes (or use the **Regenerate** button in the admin UI).

### 6. Run the app

Development:

```bash
npm run dev
# http://localhost:3000
```

Production:

```bash
npm run build
npm run start
```

Log in with the admin account you seeded. Admins see all vaults; create user accounts and grant them per-vault access from the admin panel.

---

## Managing vaults

### From the admin UI (`/admin` → **Vaults**)

- **Create** a vault (name + absolute path; the slug is derived automatically).
- **Edit** name, path, description, home page, cover image, the title/cover frontmatter properties, and whether comments and property management are on.
- **Regenerate build** — runs the builder for that vault from the browser.
- **Delete** a vault (removes it from the config and its built data).

> The "Regenerate build" button spawns the builder process (`npx tsx builder/index.ts`); it works wherever `tsx` and the project are available (e.g. your dev/host machine).

### From the CLI

```bash
npx tsx builder/index.ts --vault <slug>   # one vault
npx tsx builder/index.ts --all            # all vaults
```

### Managing users

In `/admin` → **Users**: create user/admin accounts, set usernames, passwords and display names, and grant per-vault access: each vault has a three-way control (no access, reader, editor), and the users table marks the vaults where someone is an editor. An `editor` changes values, not code: the property row, the banner and Dataview show a saved value escaped or sanitized. They can also restore an earlier version of a note, with whatever code its body had then. The vault's own DataviewJS is the exception: a block that writes a value with `innerHTML` (or into a `class` or `style`) writes it raw, so in a vault with such code grant `editor` only to someone you already trust as much as whoever writes the vault's files. The level is read from the database on every edit, so a change applies right away, without the user logging in again. An existing `users.db` gets the level on first start, and grants made before it become reader. The first admin is created with the seed script above.

---

## Hiding files: `.viewerignore`

Drop a `.viewerignore` file at the **root of a vault** to exclude files/folders from the build. It uses the same syntax as `.gitignore`:

```gitignore
# Hide these from the viewer
CLAUDE.md
Templates/
**/*.private.md
!Templates/Public.md
```

Anything matched is excluded from pages, search, the graph, and link resolution.

---

## Per-vault display settings

- **`titleProperty`** — use a frontmatter property (e.g. `title`/`titulo`) as the page's display title instead of the filename. Useful when a note's heading differs from its filename. Falls back to the filename when the property is missing.
- **`coverProperty`** — which frontmatter property holds the banner image (`cover`, `banner`, …). Its value must cite a vault image (a wikilink, a path or a file name ending in an image extension); any other value (a number, a checkbox, a list, plain text, a URL) shows no banner. Without `coverProperty`, the builder uses `cover`, or `banner` when `cover` is absent or doesn't cite a vault image (and then `banner_x`, `banner_y` and `banner_height`). The builder also reads `<prop>_x` / `<prop>_y` for the focal crop position (one value each: `left`, `center`, `right`, `top`, `bottom`, a percentage, a length such as `10px`, or a number; anything else falls back to `center` / `50%`) and `<prop>_height` (or `banner_height`) for the height in pixels (a positive number; anything else falls back to 500).

Both can be set in `vaults.config.json` or via the admin UI.

---

## Tabs

Give a note a tab bar by creating child notes that point at it:

```yaml
---
note_type: tab
parent: "[[Notes/My Note]]"
order: 1
---
```

`parent` is the mother's path from the vault root, without `.md`, and it must be quoted (unquoted, YAML reads `[[...]]` as a list). `order` is an optional integer; tabs without it go last. The tab's label is its title; the mother's own tab is labelled with its `tab_label` property, or its title. Tabs have one level: a tab of a tab, or a tab whose `parent` doesn't resolve, is shown as an ordinary note, so nothing disappears silently.

## Comments

Comments are off by default. Turn them on per vault with `"comments": true` in `vaults.config.json`, or with the checkbox in the admin UI. No rebuild is needed to switch them on or off; with the option off the strip is hidden and the API refuses writes, and the files stay where they are.

- The strip shows on notes that have a Properties block (frontmatter) and are not tabs.
- Each comment is a file at `_comments/<path of the note>/<date time> <username>-<4 chars>.md` in the vault, with frontmatter the server writes (`note_type: comment`, `parent`, `author`, `author_id`, `created_at`, and `updated_at` after the first edit). A reply is a comment whose `parent` is another comment.
- `author` is the username at the time, for whoever reads the file; `author_id` is the account's permanent id, and it alone decides who can edit and delete the comment. A comment without one (written by hand, or before the ids existed) shows its `author` but belongs to nobody, and only an admin can delete it. To give such comments to an account, run the script below: it only counts them until you add `--yes`, and never touches a comment of an account that exists.

  ```bash
  npx tsx scripts/link-comments.ts --vault <slug> --author <name in the files> --user <username> [--yes]
  ```
- A new comment shows at once for its author; other people get it after the vault's next build, which the app starts by itself. A comment written by hand in Obsidian shows after the next build too.
- When a note is renamed or moved outside the app, its comments follow it as soon as the app recognizes the change. The comments of a deleted note are kept, and an admin can move them to another note (**Deleted notes**, in the vault's panel).
- Deleting a comment removes its file for good, and deleting the first comment of a conversation removes its replies with it.
- The app must be able to write to the vault folder. If `.viewerignore` hides `_comments/`, comments can't be created.

## Properties per base

An Obsidian base (a `.base` file) groups the notes its filter accepts, the way a Notion database groups its pages. Vaultwright treats the properties of those notes as shared:

- **Property menu.** Clicking a property's name opens a menu to rename it, change its type (text, number, select, multi-select, date, date and time, checkbox, URL, email, phone, relation), set its visibility (always shown, hidden when empty, always hidden), duplicate it or delete it, in every note of the base. **+ Add property** creates one in all of them. A note that lacks a property of its base shows it empty, ready to fill.
- **Order.** Dragging a property by its handle sets the order for the whole base; notes take it as they are saved.
- **Options.** A select or multi-select has an options panel: create, reorder, rename, delete and color its options, with the palette or a **custom color** (any hex, at an opacity, readable in both themes). Once a base declares the options of a property, a new value typed into a note becomes an option too.
- **Relations.** A relation points at a folder or at a base, with an optional limit of one page. With `"createNotes": true` (or **Create notes** in the admin panel), its picker creates the missing note where it belongs, already filled in with what the base's filter requires.
- **Safe by default.** Every change that rewrites notes shows a preview first, counting the notes that change and the ones that would lose a value, and is refused when it would break something (a property the base's filter uses, the vault's title, a protected key). An operation that stops halfway can be continued or abandoned, and one that ended can be [undone](#version-history).

Everything is written to plain files Obsidian reads: the notes' frontmatter, the `.base`, `.obsidian/types.json`, and the base's settings in `.vaultwright/properties.json`. It is **off by default**: turn it on per vault with the **Manage properties** checkbox in the admin panel, or `"manageProperties": true` in `vaults.config.json`. Only editors and admins of the vault get the controls, and only on a note that belongs to exactly one base the app understands.

The settings file format, how a note falls into a base, every operation and refusal, and the known limits are in [docs/properties.md](docs/properties.md).

### From the CLI

`scripts/properties.ts` runs the same operations from the command line: it creates, renames, duplicates, changes the format of or deletes a property, or renames or deletes an option of a select, in every note of one base, and updates what goes with it: the base's columns and sorting, `.obsidian/types.json` and the base's settings in `.vaultwright/properties.json`. Run it from the project root (where `vaults.config.json` is):

```bash
npx tsx scripts/properties.ts bases     --vault <slug>                                   # bases, note counts, orphan settings
npx tsx scripts/properties.ts create    --vault <slug> --base "Notes/My Base.base" --key status --format select
npx tsx scripts/properties.ts rename    --vault <slug> --base "Notes/My Base.base" --key status --to state
npx tsx scripts/properties.ts duplicate --vault <slug> --base "Notes/My Base.base" --key state   # copy named "state (cópia)"
npx tsx scripts/properties.ts retype    --vault <slug> --base "Notes/My Base.base" --key rating --format text
npx tsx scripts/properties.ts retype    --vault <slug> --base "Notes/My Base.base" --key places --format relation --target "World/Places.base" [--limit 1]
npx tsx scripts/properties.ts delete    --vault <slug> --base "Notes/My Base.base" --key rating
npx tsx scripts/properties.ts rename-option --vault <slug> --base "Notes/My Base.base" --key state --option todo --to "to do"
npx tsx scripts/properties.ts delete-option --vault <slug> --base "Notes/My Base.base" --key state --option "to do"
npx tsx scripts/properties.ts relink    --vault <slug> --base "Notes/My Base.base" [--entry "Old/My Base.base"]
npx tsx scripts/properties.ts continue  --vault <slug>
npx tsx scripts/properties.ts abandon   --vault <slug>
npx tsx scripts/properties.ts operations --vault <slug>                                  # past operations, with their ids
npx tsx scripts/properties.ts undo <id> --vault <slug>                                   # undo a whole operation
```

- Without `--yes` (or with `--dry-run`) nothing is written: it prints how many notes would change and how many would lose a value. Add `--yes` to apply it; the script then waits for the vault's build.
- Writing needs `"manageProperties": true` on the vault (in `vaults.config.json` or the admin UI); `bases` and the preview work without it.
- Formats: `text`, `number`, `select`, `multi-select`, `date`, `datetime`, `checkbox`, `url`, `email`, `phone`, `relation` (with `--target`, a folder or a `.base`).
- Some properties can't be changed: one the base's filter uses, one that is protected or read-only, the vault's title or cover property, and the keys the app reserves (`tags`, `aliases`, `cover`, `banner`, …). Neither can a new name the base's filter uses. Formulas and view filters that use the property are never rewritten; the preview warns about them, and also when the `.base` itself can't be rewritten safely.
- If some notes fail (for example a note being edited at the same time), the operation stays pending: fix them and run `continue`, or `abandon` it. `relink` points the settings of a base that was moved or renamed at its new path.
- `--user <name>` is the name written to the log (default `script`). The exit code is 0 on success and 1 on a refusal (a dry run included), an error, a failed note, a failed build, an operation of another process or an `abandon` that couldn't write some of the settings (it lists them; the operation stays pending only when a file was busy, and then run `abandon` again).

---

## Version history

The app keeps the earlier versions of every note, in every vault, with nothing to turn on. It records what is changed in the browser, with who changed it, and it looks for changes made outside (in Obsidian, by a script, by a sync tool) when it starts, every 10 minutes and at each build.

- **See and restore.** Editors and admins get **History** at the top of a note: the versions by day, and the chosen one side by side with the current note. **Restore this version** puts the whole note back; the state it replaces stays in the history.
- **Deleted notes.** In the admin panel, a vault's **Deleted notes** button lists them and brings one back to its place. When a note left comments behind, they can be moved to another note from there.
- **Undo an operation.** A change made to a property in a whole base can be undone, the newest first. A note edited since keeps those edits.
- **Where it lives.** In `.vaultwright/history.db`, inside the vault folder. Every version is kept, so the file only grows. Deleting it loses the history and no note; the app starts a new one.
- **Backups.** Copying the vault folder brings the history with it. Git doesn't: the app adds a `.gitignore` in `.vaultwright/` that leaves it out. The history sits on the same disk as the notes, so it doesn't replace a backup.
- **What it doesn't keep.** Comments, images and canvases.

How it works and its known limits are in [docs/history.md](docs/history.md).

---

## Adding a language

The UI ships with English (`en`) and Brazilian Portuguese (`pt-BR`). Translations live in `lib/i18n/` as one file per language — a flat dictionary of dotted keys → text. To add a language (no build tooling required):

1. **Copy** `lib/i18n/en.ts` to a new file, e.g. `lib/i18n/de.ts`, and rename the exported constant (e.g. `export const de = { ... }`).
2. **Translate** the values on the right-hand side only — keep the keys unchanged. Placeholders like `{username}`, `{count}`, `{name}` must stay as-is (they're interpolated at runtime); emojis included in some values (e.g. `🕸 View global graph`) can be kept or adjusted.
3. **Register** it in `lib/i18n/index.ts` by adding an entry to `LOCALES`:

   ```ts
   import { de } from './de'
   export const LOCALES: Locale[] = [
     { code: 'en', label: 'English', dict: en },
     { code: 'pt-BR', label: 'Português (BR)', dict: ptBR },
     { code: 'de', label: 'Deutsch', dict: de },   // ← new
   ]
   ```

That's it. The new language appears in the top-bar switcher automatically, and visitors whose browser asks for it (matched by exact code or primary subtag, e.g. `de-AT` → `de`) get it on first visit. Anything not yet translated falls back to the key's English/default value, so a partial translation still works. `DEFAULT_LOCALE` in the same file controls the fallback language.

## License

Licensed under [Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)](https://creativecommons.org/licenses/by-nc/4.0/). See [`LICENSE`](LICENSE).

You are free to use, copy, share, and adapt this project **for non-commercial purposes**, as long as you give appropriate credit. Commercial use is not permitted without permission.

## Tech stack

Next.js (App Router) · React · TypeScript · Tailwind CSS · better-sqlite3 · jose (JWT) · unified/remark/rehype · KaTeX · Mermaid · cytoscape.

---

## Project layout

```
builder/      # ahead-of-time vault renderer (markdown → HTML, plugins, graph)
app/          # Next.js routes (viewer, admin, auth API)
components/   # viewer + admin React components
lib/          # auth, db, vault data loaders, helpers
data/         # build output per vault (gitignored)
scripts/      # seed-admin, properties, link-comments
docs/         # roadmap, properties, history, internals, screenshots
examples/     # made-up vaults to try the app with
vaults.config.json   # vault definitions
```
