// Pure helpers for building lightweight link previews from page HTML.
// Kept separate from the route handler so they can be unit-tested without
// pulling in Next.js server / DB modules.

const BG_URL_RE = /url\(['"]?([^'")]+)['"]?\)/
const BG_POSITION_RE = /background-position:\s*([^;"]+)/
const BANNER_END = '</h1></div>'

// The named references decodeEntities knows; any other stays as written.
const NAMED_ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&ndash;': '–',
  '&mdash;': '—',
  '&hellip;': '…',
  '&nbsp;': ' ',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&rdquo;': '”',
  '&ldquo;': '“',
  '&laquo;': '«',
  '&raquo;': '»',
  '&eacute;': 'é',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&trade;': '™',
  '&copy;': '©',
  '&reg;': '®',
  '&middot;': '·',
  '&bull;': '•',
}

// One pass over the text, so what a reference decodes to is never read again: rehype writes `&`
// as `&#x26;`, so the text `&#60;` arrives as `&#x26;#60;` and `&amp;` as `&#x26;amp;`, and a
// second pass turned them into `<` and `&`. A numeric reference that isn't a character (past
// U+10FFFF, NUL, a lone surrogate) stays as written.
const REFERENCE_RE = /&(?:#[xX]([0-9a-fA-F]+)|#(\d+)|[a-zA-Z][a-zA-Z0-9]*);/g

export function decodeEntities(s: string): string {
  return s.replace(REFERENCE_RE, (m: string, hex: string | undefined, dec: string | undefined) => {
    if (hex === undefined && dec === undefined) return Object.hasOwn(NAMED_ENTITIES, m) ? NAMED_ENTITIES[m] : m
    const code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec as string, 10)
    const valid = code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
    return valid ? String.fromCodePoint(code) : m
  })
}

export interface PreviewPayload {
  image: string | null
  imagePosition: string | null
  snippet: string
}

const VAULT_IMG_RE = /<img[^>]+src="(\/vault-assets\/[^"]+)"/

// `src` da primeira imagem do vault no HTML, já sem as entidades (o HTML escapa `&`, `'`…).
function firstVaultImage(html: string): string | null {
  const m = VAULT_IMG_RE.exec(html)
  return m ? decodeEntities(m[1]) : null
}

export interface PreviewOptions {
  // O `html` de cada linha do bloco Propriedades (`PageMeta.properties`), em ordem. No
  // formato novo o bloco não está no HTML da página, e a miniatura de uma propriedade
  // vem antes do corpo, como vinha quando o bloco ficava dentro do artigo.
  propertiesHtml?: string[]
}

export function buildPreview(html: string, opts: PreviewOptions = {}): PreviewPayload {
  let image: string | null = null
  let imagePosition: string | null = null
  let bodyHtml = html

  // Banner background-image takes priority for the image.
  if (html.startsWith('<div class="vault-banner"')) {
    const bg = BG_URL_RE.exec(html)
    if (bg) image = bg[1]
    const pos = BG_POSITION_RE.exec(html)
    if (pos) imagePosition = pos[1].trim()
    const end = html.indexOf(BANNER_END)
    if (end !== -1) bodyHtml = html.slice(end + BANNER_END.length)
  }

  // Senão, a primeira imagem do vault nas propriedades, na ordem delas.
  if (!image && opts.propertiesHtml) {
    for (const propHtml of opts.propertiesHtml) {
      image = firstVaultImage(propHtml)
      if (image) break
    }
  }

  // Else: first vault-asset image in the page.
  if (!image) image = firstVaultImage(html)

  // Snippet: drop the title heading and the collapsible "Propriedades" block
  // (it's metadata, not the page's prose), then strip tags, decode, collapse.
  // O <details> só existe no HTML antigo; no novo o bloco é um slot vazio e os
  // valores das propriedades nunca chegam ao trecho.
  const cleaned = bodyHtml
    .replace(/<details[^>]*class="vault-properties"[^>]*>[\s\S]*?<\/details>/i, ' ')
    .replace(/<h1[^>]*class="vault-page-title"[^>]*>[\s\S]*?<\/h1>/i, ' ')
  const text = decodeEntities(cleaned.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()

  let snippet = text
  if (snippet.length > 320) {
    const slice = snippet.slice(0, 320)
    const lastSpace = slice.lastIndexOf(' ')
    snippet = (lastSpace > 0 ? slice.slice(0, lastSpace) : slice).trimEnd() + '…'
  }

  return { image, imagePosition, snippet }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Extracts the HTML of the section that starts at the heading with `sectionId`,
// up to (but not including) the next heading of the same or a higher level.
// Returns the heading's plain text plus the section body HTML, or null if the
// heading isn't found. Used for previewing `[[Page#Heading]]` links.
export function extractSection(
  html: string,
  sectionId: string,
): { heading: string; html: string } | null {
  // `\s` antes do `id`: um `\b` também casaria o `id=` de um `data-id=`.
  const headOpen = new RegExp(`<h([1-6])\\b[^>]*\\sid="${escapeRegExp(sectionId)}"[^>]*>`, 'i')
  const m = headOpen.exec(html)
  if (!m) return null
  const level = Number(m[1])
  const openEnd = m.index + m[0].length

  // Heading text runs until its matching </hN>.
  const close = new RegExp(`</h${m[1]}>`, 'i').exec(html.slice(openEnd))
  const heading = decodeEntities(
    (close ? html.slice(openEnd, openEnd + close.index) : '').replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
  const bodyStart = close ? openEnd + close.index + close[0].length : openEnd

  // Section ends at the next heading whose level is <= this one's.
  const nextHead = /<h([1-6])\b/gi
  nextHead.lastIndex = bodyStart
  let end = html.length
  let nm: RegExpExecArray | null
  while ((nm = nextHead.exec(html)) !== null) {
    if (Number(nm[1]) <= level) {
      end = nm.index
      break
    }
  }

  return { heading, html: html.slice(bodyStart, end) }
}

// Like buildPreview but scoped to a single section (a `#heading` target). Returns
// null when the section heading doesn't exist, so callers can fall back to the
// whole-page preview.
export function buildSectionPreview(
  html: string,
  sectionId: string,
): (PreviewPayload & { heading: string }) | null {
  const section = extractSection(html, sectionId)
  if (!section) return null
  return { ...buildPreview(section.html), heading: section.heading }
}
