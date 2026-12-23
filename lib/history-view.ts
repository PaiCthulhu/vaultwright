// Ver uma versão antiga de uma nota: o que mudou nela em relação à anterior (`versionChanges`) e o
// render dela (`renderVersion`), na hora da requisição e com as peças do build.
//   - Roda no servidor, então nada do vault executa: o corpo sai com `dataview: 'off'` e o
//     frontmatter só se lê como YAML (`parseYamlFrontmatter`).
//   - Só recebe bytes: não abre o banco do histórico nem lê a nota do disco. O caminho pode ser o
//     de uma nota que já não existe.
//   - Links, imagens, configuração e base são os de hoje, como no build. Nada é gravado.
import fs from 'fs'
import type { VaultConfig } from '@/types'
import type { PageMeta, PageProperty, PropertyJson } from '@/builder/types'
import { createBodyRenderer } from '@/builder/body-renderer'
import { newSlotNonce } from '@/builder/dataview-slots'
import { extractTags, parseYamlFrontmatter } from '@/builder/frontmatter'
import { ImageHandler } from '@/builder/image-handler'
import { noteFamilyFields } from '@/builder/note-family'
import { placeTitle, resolveTitle } from '@/builder/page-html'
import { renderBanner } from '@/builder/plugins/banners'
import {
  buildPageProperties,
  isHiddenProperty,
  PROPERTIES_MARKER,
  toPageProperty,
  type PropertyRenderContext,
} from '@/builder/plugins/properties'
import {
  inferPropertyType,
  isNestedObject,
  loadPropertyConfig,
  normalizePropertyValue,
  toJsonSafe,
} from '@/builder/property-types'
import { scanImages } from '@/builder/scanner'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { baseView } from '@/builder/vaultwright'
import { findKey, nfc } from '@/lib/nfc'
import { getBases, pageFilePath } from '@/lib/vault'
import { vaultLinkResolver } from '@/lib/vault-write'

export type VersionChange =
  | { kind: 'created' }
  | { kind: 'deleted' }
  | { kind: 'renamed'; from: string }
  | { kind: 'body' }
  // O valor como texto puro, sem escape e sem corte; null = a chave não existia, '' = vazia.
  | { kind: 'property'; key: string; before: string | null; after: string | null }

export interface RenderedVersion {
  title: string // texto puro
  html: string  // banner + artigo, como `PageMeta.html`, sem o marcador de comentários
  css: string
  /** `changed` e `beforeHtml` só na linha que mudou; `beforeHtml` null = a chave não existia. */
  properties: (PageProperty & { changed?: true; beforeHtml?: string | null })[]
  /** Propriedades que a versão anterior tinha e esta não. */
  removed: { key: string; html: string }[]
  /**
   * O texto da nota quando o frontmatter não se lê ou os bytes não são UTF-8 (e aí `html` é '').
   * É texto puro, NÃO é HTML: quem mostra tem de escapar (um nó de texto do React já escapa).
   */
  raw: string | null
}

// ─── Leitura ──────────────────────────────────────────────────────────────────

interface ReadNote {
  frontmatter: Record<string, unknown>
  body: string
  // O valor normalizado de cada chave, na ordem do arquivo: é o que se compara e se resume.
  values: Map<string, PropertyJson>
}

// O valor como a linha de Propriedades o lê, sem a configuração do vault.
function normalized(key: string, raw: unknown): PropertyJson {
  return isNestedObject(raw) ? toJsonSafe(raw) : normalizePropertyValue(inferPropertyType(key, raw), raw).value
}

// A nota como o build a lê (CRLF → LF, só YAML, corpo aparado); null = ilegível: fora de UTF-8,
// YAML quebrado, outro motor declarado, ou um frontmatter que não é mapa de propriedades.
function readNote(bytes: Buffer): ReadNote | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/g, '\n')
    const { data, content } = parseYamlFrontmatter(text)
    const fm: unknown = data
    if (typeof fm !== 'object' || fm === null || Array.isArray(fm) || fm instanceof Date) return null
    // Um alias do YAML que aponta para si mesmo estoura a pilha aqui: também conta como ilegível.
    const values = new Map(Object.entries(fm).map(([k, v]) => [k, normalized(k, v)]))
    return { frontmatter: fm as Record<string, unknown>, body: content.trim(), values }
  } catch {
    return null
  }
}

// Texto que identifica o valor: strings em NFC, objetos sem depender da ordem das chaves, e todo
// vazio (null, '', lista vazia) igual.
function canonical(v: PropertyJson): string {
  if (v === null || v === '' || (Array.isArray(v) && v.length === 0)) return 'null'
  if (typeof v === 'string') return JSON.stringify(nfc(v))
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (typeof v === 'object') {
    return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(nfc(k))}:${canonical(x)}`).sort().join(',')}}`
  }
  return JSON.stringify(v)
}

interface KeyDiff {
  // Chave desta versão → a dela na anterior, só das que mudaram; null = não existia.
  changed: Map<string, string | null>
  // Chaves que só a anterior tinha, na ordem dela.
  removed: string[]
}

// Casa cada chave com a da versão anterior: a exata, depois a igual em NFC. A caixa distingue: duas
// grafias podem conviver na mesma nota.
function diffKeys(prev: ReadNote, cur: ReadNote): KeyDiff {
  const left = new Set(prev.values.keys())
  const pairs = new Map<string, string>()
  const pair = (key: string, old: string | undefined) => {
    if (old === undefined) return
    pairs.set(key, old)
    left.delete(old)
  }
  for (const key of cur.values.keys()) pair(key, left.has(key) ? key : undefined)
  for (const key of cur.values.keys()) {
    if (!pairs.has(key)) pair(key, [...left].find(k => nfc(k) === nfc(key)))
  }
  const changed = new Map<string, string | null>()
  for (const [key, value] of cur.values) {
    const old = pairs.get(key)
    if (old === undefined) changed.set(key, null)
    else if (canonical(prev.values.get(old)!) !== canonical(value)) changed.set(key, old)
  }
  return { changed, removed: [...left] }
}

// ─── O que mudou ──────────────────────────────────────────────────────────────

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?$/

// O valor como texto de uma linha, com a data no formato da linha de Propriedades.
function valueText(v: PropertyJson): string {
  if (v === null) return ''
  if (typeof v === 'string') {
    return v.replace(ISO_DATE, (_, y: string, m: string, d: string, time?: string) => `${d}/${m}/${y}${time ? ` ${time}` : ''}`)
  }
  if (Array.isArray(v) && v.every(i => typeof i !== 'object')) return v.map(valueText).join(', ')
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

/**
 * O que mudou de `prev` para `cur`: `bytes` null = apagada, `prev` null = não há versão anterior.
 * Na ordem: o caminho, as propriedades (as desta versão, depois as que saíram) e o corpo. Lista
 * vazia = nada que se veja (ordem das chaves, estilo do YAML, quebras de linha, forma do acento).
 * Se uma das duas é ilegível, só se compara o texto inteiro, como `body`.
 */
export function versionChanges(
  prev: { path: string; bytes: Buffer | null } | null,
  cur: { path: string; bytes: Buffer | null },
): VersionChange[] {
  if (cur.bytes === null) return [{ kind: 'deleted' }]
  if (prev === null || prev.bytes === null) return [{ kind: 'created' }]

  const out: VersionChange[] = []
  if (nfc(prev.path) !== nfc(cur.path)) out.push({ kind: 'renamed', from: prev.path })
  if (prev.bytes.equals(cur.bytes)) return out

  const before = readNote(prev.bytes)
  const after = readNote(cur.bytes)
  if (!before || !after) return [...out, { kind: 'body' }]
  const { changed, removed } = diffKeys(before, after)
  for (const [key, old] of changed) {
    out.push({
      kind: 'property', key,
      before: old === null ? null : valueText(before.values.get(old)!),
      after: valueText(after.values.get(key)!),
    })
  }
  for (const key of removed) out.push({ kind: 'property', key, before: valueText(before.values.get(key)!), after: null })
  if (nfc(before.body) !== nfc(after.body)) out.push({ kind: 'body' })
  return out
}

// ─── Render ───────────────────────────────────────────────────────────────────

// A página da nota no último build, para a base dela e o tipo das chaves ausentes; null = não há
// (nota apagada ou nunca gerada) ou o JSON não se lê.
function builtPage(slug: string, notePath: string): PageMeta | null {
  const file = pageFilePath(slug, notePath)
  if (!file) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as PageMeta
  } catch {
    return null
  }
}

/**
 * A versão `bytes` da nota `path` (sem `.md`), com as propriedades que mudaram em relação a
 * `previous` marcadas. Sem versão anterior, ou com ela ilegível, nada sai marcado.
 */
export async function renderVersion(
  vault: VaultConfig, path: string, bytes: Buffer, previous: Buffer | null,
): Promise<RenderedVersion> {
  const fileTitle = path.slice(path.lastIndexOf('/') + 1)
  const note = readNote(bytes)
  if (!note) {
    return { title: fileTitle, html: '', css: '', properties: [], removed: [], raw: new TextDecoder('utf-8').decode(bytes) }
  }
  const { frontmatter, body } = note
  const title = resolveTitle(frontmatter, fileTitle, vault.titleProperty)

  // O contexto do build. O índice de imagens varre o vault: só é montado se um valor precisar.
  const ig = loadVaultIgnore(vault.path)
  const linkResolver = vaultLinkResolver(vault.path, ig)
  let images: ImageHandler | null = null
  const resolveImage = (p: string) =>
    (images ??= new ImageHandler(vault.path, vault.slug, scanImages(vault.path, ig))).resolve(p)
  // `loadPropertyConfig`, o do build, e não o `readPropertyConfig` das escritas: aqui nada se
  // grava, e um arquivo ilegível só faz valer os padrões gerais.
  const config = loadPropertyConfig(vault.path)
  const built = builtPage(vault.slug, path)
  const base = typeof built?.base === 'string' ? built.base : null
  const ctx: PropertyRenderContext = {
    renderWikilinks: s => linkResolver.replaceWikilinksEscaped(s, vault.slug),
    resolveImage,
    config,
    view: baseView(config, base, getBases(vault.slug).map(b => b.path)),
  }

  const before = previous && readNote(previous)
  const diff = before && diffKeys(before, note)
  const isFamily = (fm: Record<string, unknown>) => noteFamilyFields(fm).noteType !== null
  const removedKeys = before && diff
    ? diff.removed.filter(k => !isHiddenProperty(k, isFamily(before.frontmatter)))
    : []
  const htmlBefore = (key: string) => toPageProperty(key, before!.frontmatter[key], ctx).html

  const rows = buildPageProperties(frontmatter, ctx, {
    familyNote: isFamily(frontmatter),
    observedType: key => built?.properties?.find(row => row?.key === key)?.type,
  })
  const properties = rows
    // A chave gerida que esta versão perdeu já sai em `removed`: não aparece de novo como ausente.
    .filter(row => !row.missing || findKey(removedKeys, row.key) === undefined)
    .map((row): RenderedVersion['properties'][number] => {
      const old = row.missing ? undefined : diff?.changed.get(row.key)
      return old === undefined ? row : { ...row, changed: true, beforeHtml: old === null ? null : htmlBefore(old) }
    })
  const removed = removedKeys.map(key => ({ key, html: htmlBefore(key) }))

  const css: string[] = []
  const current: PageMeta = {
    path, title, frontmatter, allFields: { ...frontmatter }, html: '', outlinks: [], tags: extractTags(frontmatter), css: '',
  }
  const renderBody = createBodyRenderer({
    stubs: [], current, vaultSlug: vault.slug, linkResolver, resolveImage, css, nonce: newSlotNonce(), dataview: 'off',
  })
  const { banner, titleHtml, bodyHtml } = placeTitle(
    renderBanner(frontmatter, title, resolveImage, vault.coverProperty), title, await renderBody(body),
  )
  const marker = properties.length > 0 || removed.length > 0 ? PROPERTIES_MARKER : ''
  return {
    title,
    html: `${banner}<article class="vault-content">${titleHtml}${marker}${bodyHtml}</article>`,
    css: css.join('\n'),
    properties,
    removed,
    raw: null,
  }
}
