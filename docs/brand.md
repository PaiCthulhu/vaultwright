# Brand: Vaultwright

The name, the symbol, the colors, the type and the voice of the project, and the rules for using them. Read it before changing a color token, a font, the symbol or a piece of copy that speaks for the project (the login, the README header, the repository preview).

## The name

A wright is someone who makes things: a shipwright, a playwright. The project started as a viewer, a way to read Obsidian vaults in the browser. It became a place to write them too, so the name moved from the one who looks to the one who builds.

## The idea: a vault is three things

The word "vault" carries three images, and the brand uses all of them at once:

- **A vaulted ceiling.** Ribs of stone that meet at a keystone and hold each other up. Notes do the same: each one leans on the others through its links.
- **The vault of the sky.** A star chart: points, and the lines people draw between them to make a figure they can remember.
- **A strongroom.** The round door with its ring of bolts. What is inside is yours and stays on your machine.

The people it speaks to first are those who build worlds: a setting for a novel, a tabletop campaign, a long-running game. They need a place where one person writes, a few people each keep a page of their own, and many people read.

The tagline says the first image in plain words:

> Raise worlds that stand on their own.

In Brazilian Portuguese: "Erga mundos que ficam de pé sozinhos." It has two readings on purpose: a world whose parts hold each other up, and a vault of files that needs no service to keep existing.

## The symbol

One drawing, read as any of the three: a vault seen from below, a star chart, a strongroom door, and also a compass rose.

Its parts, in a 48 by 48 box centered on (24, 24):

| Part | Geometry | Color |
|---|---|---|
| The ring | a circle of radius 20.5, stroke 1.6 | rib |
| Eight pins | dots of radius 1.5 on the ring, at 22.5° and every 45° after | bright rib |
| The diagonals and the cross | lines from corner to corner of the star and between its inner points, stroke 1.6 | rib |
| The star | four points on the diagonals, tips on the ring at (9.5, 9.5) and its mirrors, inner points at (24, 15) and its rotations, stroke 1.6, round joins | bright rib |
| Four stones | dots of radius 1.9 on the inner points | bright rib |
| The keystone | a filled circle of radius 4.8 at the center | gold |

The keystone is the only gold in the drawing. It is the piece that locks the ribs, the star the chart is named for and the handle of the door.

### Two versions

- **Full**, from 32 px up: the drawing above.
- **Small**, under 32 px: the ring (radius 19.4, stroke 3.2), the star filled (tips at (11.4, 11.4), inner points at (24, 18.4)) and the keystone (radius 5.8), with a gap of 1.6 in the background color between the keystone and the star. At that size the thin ribs of the full version turn into a smudge; the small one keeps the cross shape, which is what people recognize.

The app icon (`app/icon.svg`, `app/favicon.ico`, `app/apple-icon.png`) is the small version drawn a little tighter (ring radius 17.2, stroke 3.6) on a square of the deep night, so it holds at 16 px. The `.ico` carries 16, 32 and 48 px, rasterized from the SVG.

### Files

| File | What it is |
|---|---|
| `components/shared/BrandMark.tsx` | the symbol inside the app, both versions; reads `--mark-rib`, `--mark-rib-hi` and `--mark-boss`, so it follows the theme |
| `public/brand/mark.svg`, `mark-light.svg` | the full symbol for a dark and for a light background |
| `public/brand/mark-small.svg`, `mark-small-light.svg` | the small symbol, same pair |
| `public/brand/mark-mono.svg` | the full symbol in one color (`currentColor`), for print or a single-ink use |
| `public/brand/lockup.svg`, `lockup-light.svg` | the symbol with the name beside it; the name is drawn as outlines, so the file needs no font |
| `docs/brand/github-preview.svg`, `github-preview.png` | the repository's social preview (1280×640), the card a link to the repository shows; the app doesn't serve it, and GitHub takes the PNG by hand, in the repository settings |

### Rules of use

- Leave clear space around the symbol of at least the radius of the keystone times two (a fifth of the symbol's width).
- The name sits to the right of the symbol, its capital height centered on it. Don't stack them, and don't set the name in another typeface.
- Don't recolor the parts, rotate the symbol, add a glow or a gradient, or draw the keystone in anything but gold (the one-color file is the exception, for when there is one ink).
- On a photograph or a colored surface, use the one-color file or put the symbol on a night-blue tile.

## Color: ultramarine and gold

Night blue and gold are the colors of painted vaults and of star charts, and gold is also the color of what a strongroom keeps. The dark theme is the default and is the night sky; the light theme is the same sky by day, a cool gray-blue, not a white page.

### One rule

**Gold marks where the hand is, and nothing else:** the primary action, the active item, the keyboard focus. It belongs to the app's own interface.

**What comes from the vault is blue:** links, quotes, callouts, and the accent a vault's own CSS asks for. Two reasons. A page full of links would turn gold into noise and it would stop meaning "act here". And a vault's CSS written for Obsidian puts white text on the accent fill, which gold cannot hold (about 2:1) and the blue can.

**Gold is never translucent.** A gold wash over the blue of the page turns into a grayish mauve, in both themes. Gold is a solid fill (the primary button), a stroke or text; the wash under an active or hovered item (`--accent-bg`) is blue, and the gold on it comes from the text. For the same reason a secondary action is an outline that fills with solid gold on hover (the card's "Open vault"), not a tinted box.

**The active item gets a star, not a side bar.** The open note in the tree and the current section of the admin menu carry a small four-point gold star at the end of the row, the star of the symbol; in the graph the open note is the gold center. A colored bar on the left edge is what every generated interface does, and it says nothing about this one.

### Tokens

All of them live in `app/globals.css`, with the measured contrast of each in a comment next to it.

| Token | Light | Dark | Role |
|---|---|---|---|
| `--bg` | `#eef0f6` | `#0e1433` | the page |
| `--bg-secondary` | `#f8f9fc` | `#161d45` | panels, cards, callouts |
| `--border` | `#d3d8e6` | `rgba(174, 187, 242, 0.14)` | hairlines |
| `--text` | `#161b38` | `#ece8dd` | text: a night blue by day, a warm paper white by night |
| `--text-muted` | `#565d7a` | `rgba(236, 232, 221, 0.6)` | secondary text |
| `--accent` | `#a97810` | `#e3b85c` | gold as a stroke: focus ring, border, the active tab's line |
| `--accent-strong` | `#ddae45` | `#e3b85c` | gold as a fill: the primary button |
| `--on-accent` | `#161b38` | `#141a3a` | the text on that fill |
| `--accent-text` | `#7a5a0f` | `#e3b85c` | gold as text: a bronze by day |
| `--accent-bg` | `rgba(73, 92, 213, 0.09)` | `rgba(174, 187, 242, 0.12)` | the wash under an active or hovered item: blue, see below |
| `--accent-border` | `rgba(169, 120, 16, 0.4)` | `rgba(227, 184, 92, 0.35)` | the border of a label on that wash |
| `--link` | `#495cd5` | `#aebbf2` | links in content, the default callout title, and the bar of a quote |
| `--content-accent` | `#495cd5` | `#5565d8` | blue as a fill or a stroke in content: callout borders, Obsidian's `--interactive-accent` |
| `--danger-text`, `--danger-text-hover` | `#c81e1e`, `#b91c1c` | `#f87171` (both) | error and destructive text; the second on a tinted hover |
| `--mark-rib`, `--mark-rib-hi`, `--mark-boss` | `#9aa2c2`, `#2a3263`, `#c8962b` | `#5a6496`, `#d9dcec`, `#e3b85c` | the symbol |

The brand gold is `#e3b85c` on the night and `#c8962b` by day. By day it is too light to be a stroke or text on the page (2.4:1), which is why the light theme has a darker gold for strokes and a bronze for text; only the symbol's keystone and the button fill keep the brand tone there.

Two blues of the night are fixed, the same in both themes: `--night-rgb` (`14 20 51`, the dark theme's page), which sits under white text on a vault's cover, and the deeper `#0a0e26` of the login panel and the app icon (`.brand-night`).

### When a token changes

- Text passes 4.5:1 and a stroke 3:1, at rest and on hover, on every background it sits on. `tests/lib/text-contrast-css.test.ts`, `button-contrast-css.test.ts` and `link-contrast-css.test.ts` measure them from the CSS itself (the gold stroke and white text on `--content-accent` included); update the ratio in the comment next to the token too.
- The colored chips of the Properties block are tints over `--bg`. A custom chip color is mixed with `--bg` (`LIGHT_BG` and `DARK_BG` in `lib/custom-color.ts`, which a test keeps equal to the tokens), and the named palette in `app/vault-content.css` has to move with it, or a custom color stops matching the named color it started from. The builder bakes custom chip colors into pages, so after changing `--bg` rebuild every vault.
- The graph reads its colors from the tokens when it is drawn and again when the theme switches (notes in `--link`, edges in `--mark-rib`, the open note in gold; `lib/graph-theme.ts`).
- The symbol's colors are written in three places that a test keeps equal: the tokens, `.brand-night`, and the files in `public/brand/` with `app/icon.svg`.

## The celestial chart

The symbol is a vault seen from below, which is also how a star chart is drawn. That larger picture is used once, above the list of vaults: a still constellation that fades downward, and in the right corner an arc of the symbol's ring at a large scale, with its pins and the ribs that leave the center (`components/vault-list/CelestialSky.tsx`).

- It doesn't move. The only sky that moves is the login's, where nobody is reading, and that one stands still too for whoever asks the system for reduced motion.
- It stays out of the way of text: it thins out behind the title and ends before the cards.
- One star in six is gold, as on the login. By day it is the same sky in a dark, much lighter stroke.
- It belongs to the app's own screens (the list of vaults, the login). A note's page has no sky: there the cover and the content are the vault's.

## Shape

A control is a rectangle with a rounded corner: 6px for a button, a field or a filter, 4px for a small control inside another, 8 to 10px for a panel or a menu. Nothing is a pill, in the app's own screens or in the strips it adds to a note (comments, properties, the gallery filter bar); only what is round by nature stays round (a spinner, a graph node). A test keeps the CSS free of pill corners (`tests/lib/brand-css.test.ts`).

A quote in a note has its text in the body color, in italics, with a bar in the link blue. It is content, so the bar stays: the rule about side bars above is about the app's own lists.

## Type

| Face | Used for | Why |
|---|---|---|
| **Marcellus** | the name, page titles, banner titles, headings 1 to 3 of a note, the login heading | Roman inscription capitals with flared strokes: the lettering of a carved stone and of an engraved star chart. One weight (400). |
| **Alegreya Sans** | the interface and the body of the notes | a humanist sans with a calligraphic hand, made for long reading; it has true italics and sits well beside Marcellus. Weights 400, 500 and 700. |

Both are under the SIL Open Font License and ship with the app (`app/fonts/`, declared in `app/fonts.css`, licenses beside the files), in latin and latin-ext subsets. No page asks a third party for a font: the app is self-hosted and a reader's visit is nobody else's business.

- Marcellus has no bold and no italic. A rule that uses it asks for weight 400 and sets `font-synthesis: none` (the `.font-display` class does both), or the browser fakes them. The headings of a note are the exception: they allow a synthesized slant (`font-synthesis: style`), so an emphasis the author wrote in a heading still shows.
- Only three weights of Alegreya Sans are loaded: a 600 or an 800 in the CSS draws as 700. Load another weight before designing with it.
- Headings 4 to 6, labels and tables stay in the interface face, and code in a monospace one. Marcellus is for the few lines that name things.
- Alegreya Sans has a low x-height, so each of its faces carries `size-adjust: 107%` (and so does the symbol font, whose stars sit beside the text). That is a property of the face, not of the page: sizes in the CSS stay what they are, and a fallback font is not scaled.
- No all-caps labels with wide tracking in new interface; Marcellus set in sentence case already carries the tone.

## Voice

The picture of the vault lives in the symbol and in this guide. **The interface doesn't use it.** Nobody should have to learn what a rib or a keystone is to find a button: a note is a note, a link is a link, a folder is a folder. Interface text is plain, short and says what will happen ("Save", "Delete this comment"), in both dictionaries (`lib/i18n/`).

Outside the interface (the README header, the repository description, a release note), the project may speak in the image, sparingly:

| The picture | What it stands for |
|---|---|
| a rib | a link between two notes |
| a keystone | a note that many others lean on |
| a vault | the whole set of notes, holding together |
| an arch | the frame a note is built on: a base and its properties |

One image per sentence is enough. If a sentence needs two of these words, write it plainly instead.
