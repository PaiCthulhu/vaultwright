// Ver uma versão antiga de uma nota: o que mudou nela em relação à anterior (`versionChanges`) e o
// render dela (`renderVersion`), na hora da requisição e com as peças do build.
//   - Roda no servidor, então nada do vault executa: o corpo sai com `dataview: 'off'` e o
//     frontmatter só se lê como YAML (`parseYamlFrontmatter`).
//   - Só recebe bytes: não abre o banco do histórico nem lê a nota do disco. O caminho pode ser o
//     de uma nota que já não existe.
//   - Links, imagens, configuração e base são os de hoje, como no build. Nada é gravado.
import { createHash } from 'crypto'
import type { VaultConfig } from '@/types'
import type { PageMeta, PageProperty } from '@/builder/types'
import { createBodyRenderer } from '@/builder/body-renderer'
import { newSlotNonce } from '@/builder/dataview-slots'
import { extractTags, frontmatterTooHeavy, parseYamlFrontmatter } from '@/builder/frontmatter'
import { ImageHandler } from '@/builder/image-handler'
import { noteFamilyFields } from '@/builder/note-family'
import { escapeHtml } from '@/builder/link-resolver'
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
  inferValueType,
  isNestedObject,
  loadPropertyConfig,
  normalizePropertyValue,
  toJsonSafe,
} from '@/builder/property-types'
import { scanImages } from '@/builder/scanner'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { baseView } from '@/builder/vaultwright'
import { findKey, nfc } from '@/lib/nfc'
import { builtPage, getBases } from '@/lib/vault'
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
  /**
   * `changed` e `beforeHtml` só na linha que mudou; `beforeHtml` null = a chave não existia. Quando a
   * linha mostraria o mesmo antes e depois (só os segundos ou o tipo mudaram), ele é o valor de antes
   * por extenso (`10:30:15`, `"5"`).
   */
  properties: (PageProperty & { changed?: true; beforeHtml?: string | null })[]
  /** Propriedades que a versão anterior tinha e esta não; `visibility` como em `PageProperty`. */
  removed: Pick<PageProperty, 'key' | 'html' | 'visibility'>[]
  /**
   * O texto da nota quando o frontmatter não se lê (ou é grande demais), os bytes não são UTF-8 ou o corpo é fundo demais
   * para o render (e aí `html` é '').
   * É texto puro, NÃO é HTML: quem mostra tem de escapar (um nó de texto do React já escapa).
   */
  raw: string | null
}

// ─── Leitura ──────────────────────────────────────────────────────────────────

interface ReadNote {
  frontmatter: Record<string, unknown>
  // Sem aparar: o render apara, como o build; a comparação não.
  body: string
  // O valor de cada chave como o YAML o deu, na ordem do arquivo.
  values: Map<string, unknown>
}

// Limites do frontmatter com os aliases do YAML expandidos: valores e caracteres. Aliases aninhados
// crescem exponencialmente (poucas centenas de bytes dão bilhões de itens), e isto roda no servidor.
// Uma nota de verdade fica muito abaixo.
const MAX_VALUES = 20_000
const MAX_CHARS = 1_000_000

// O valor, expandido, cabe nos limites? Percorre sem copiar nada e para no limite; um alias que
// aponta para si mesmo também chega a ele. Vem depois do `frontmatterTooHeavy`, que limita o que o
// próprio parser expande: aqui se limita o que se expande ao ler o resultado. Comparar, resumir e
// montar as linhas só recebem um frontmatter que passou aqui.
export function withinLimits(root: unknown): boolean {
  let values = 0
  let chars = 0
  const stack: unknown[] = [root]
  while (stack.length > 0) {
    const v = stack.pop()
    values++
    if (typeof v === 'string') chars += v.length
    else if (ArrayBuffer.isView(v)) values += v.byteLength // `!!binary`: cada byte vira um valor
    else if (typeof v === 'object' && v !== null) {
      const keys = Array.isArray(v) ? null : Object.keys(v)
      // Antes de empilhar: a pilha também não passa do limite.
      if (values + stack.length + (keys ?? (v as unknown[])).length > MAX_VALUES) return false
      if (keys) {
        for (const k of keys) {
          chars += k.length
          stack.push((v as Record<string, unknown>)[k])
        }
      } else for (const item of v as unknown[]) stack.push(item)
    }
    if (values > MAX_VALUES || chars > MAX_CHARS) return false
  }
  return true
}

// A nota como o build a lê (CRLF → LF, só YAML); null = ilegível: fora de UTF-8, YAML quebrado,
// outro motor declarado, um frontmatter que não é mapa de propriedades, ou pesado demais.
function readNote(bytes: Buffer): ReadNote | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/g, '\n')
    // Antes do parser: a fusão e o alias em chave já se expandem dentro dele.
    if (frontmatterTooHeavy(text)) return null
    const { data, content } = parseYamlFrontmatter(text)
    const fm: unknown = data
    if (typeof fm !== 'object' || fm === null || Array.isArray(fm) || fm instanceof Date) return null
    if (!withinLimits(fm)) return null
    return { frontmatter: fm as Record<string, unknown>, body: content, values: new Map(Object.entries(fm)) }
  } catch {
    return null
  }
}

// ─── Comparação ───────────────────────────────────────────────────────────────

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0)
}

// Uma data ou data e hora como o app a lê (escrita com aspas ou sem), mais o que a linha não mostra:
// `rest` são os segundos e os milésimos, '' quando zero. null = não é data. A meia-noite escrita com
// aspas é data e hora, e sem aspas é só data: o app as lê assim.
function dateParts(v: unknown): { text: string; rest: string } | null {
  if (typeof v !== 'string' && !(v instanceof Date)) return null
  const type = inferValueType(v)
  if (type !== 'date' && type !== 'datetime') return null
  const text = normalizePropertyValue(type, v).value as string
  if (type === 'date') return { text, rest: '' }
  const s = v instanceof Date ? v.getUTCSeconds() : Number(/:\d{2}:(\d{2})$/.exec(v.trim())?.[1] ?? 0)
  const ms = v instanceof Date ? v.getUTCMilliseconds() : 0
  const rest = `:${String(s).padStart(2, '0')}${ms ? `.${String(ms).padStart(3, '0')}` : ''}`
  return { text, rest: rest === ':00' ? '' : rest }
}

// Texto que identifica o valor sem perder nada: o tipo (`5` não é `"5"`), a data até o milésimo;
// strings em NFC, objetos sem depender da ordem das chaves, e todo vazio igual.
function canonical(v: unknown): string {
  if (isEmpty(v)) return 'null'
  const date = dateParts(v)
  if (date) return `@${date.text}${date.rest}`
  if (typeof v === 'string') return JSON.stringify(nfc(v))
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (typeof v === 'object') {
    return `{${Object.entries(v!).map(([k, x]) => `${JSON.stringify(nfc(k))}:${canonical(x)}`).sort().join(',')}}`
  }
  return String(v)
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
    else if (canonical(prev.values.get(old)) !== canonical(value)) changed.set(key, old)
  }
  return { changed, removed: [...left] }
}

// ─── O que mudou ──────────────────────────────────────────────────────────────

// Quanto o texto de um valor diz: `line` é o que a linha de Propriedades mostra; `seconds` põe os
// segundos nas datas; `exact` põe também aspas no texto e colchetes na lista.
type Detail = 'line' | 'seconds' | 'exact'

// O valor como texto de uma linha, com a data no formato da linha de Propriedades.
function valueText(v: unknown, detail: Detail): string {
  if (isEmpty(v)) return ''
  const date = dateParts(v)
  if (date) {
    const [day, time] = date.text.split('T')
    const seconds = detail === 'line' ? '' : date.rest
    return day.split('-').reverse().join('/') + (time ? ` ${time}${seconds}` : '')
  }
  if (typeof v === 'string') return detail === 'exact' ? JSON.stringify(v) : v
  if (isNestedObject(v)) return JSON.stringify(toJsonSafe(v))
  if (Array.isArray(v)) {
    if (detail === 'exact') return `[${v.map(i => valueText(i, detail) || 'null').join(', ')}]`
    return v.map(i => valueText(i, detail).trim()).filter(t => t !== '').join(', ')
  }
  return typeof v === 'object' ? JSON.stringify(toJsonSafe(v)) : String(v)
}

// Os textos de dois valores diferentes, com o menor detalhe em que eles se distinguem (`5` e `"5"`).
function changeTexts(before: unknown, after: unknown): { before: string; after: string } {
  const at = (detail: Detail) => ({ before: valueText(before, detail), after: valueText(after, detail) })
  for (const detail of ['line', 'seconds'] as const) {
    const texts = at(detail)
    if (texts.before !== texts.after) return texts
  }
  return at('exact')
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
    const value = after.values.get(key)
    out.push({
      kind: 'property', key,
      ...(old === null ? { before: null, after: valueText(value, 'line') } : changeTexts(before.values.get(old), value)),
    })
  }
  for (const key of removed) out.push({ kind: 'property', key, before: valueText(before.values.get(key), 'line'), after: null })
  if (nfc(before.body) !== nfc(after.body)) out.push({ kind: 'body' })
  return out
}

/**
 * Uma marca por chave do frontmatter: duas versões têm a mesma só quando `versionChanges` diria que o
 * valor é o mesmo. É com elas que a tela compara duas versões quaisquer, porque a linha mostrada não
 * diz tudo (os segundos, `5` e `"5"`). null = a nota não se lê.
 */
export function valueMarks(bytes: Buffer): [key: string, mark: string][] | null {
  const note = readNote(bytes)
  return note && [...note.values].map(([key, v]) =>
    [key, createHash('sha1').update(canonical(v)).digest('base64url')])
}

/** O título que a versão `bytes` da nota `path` (sem `.md`) mostra. */
export function versionTitle(vault: VaultConfig, path: string, bytes: Buffer): string {
  return resolveTitle(readNote(bytes)?.frontmatter ?? {}, path.slice(path.lastIndexOf('/') + 1), vault.titleProperty)
}

// ─── Render ───────────────────────────────────────────────────────────────────

/**
 * A versão `bytes` da nota `path` (sem `.md`), com as propriedades que mudaram em relação a
 * `previous` marcadas. Sem versão anterior, ou com ela ilegível, nada sai marcado.
 */
export async function renderVersion(
  vault: VaultConfig, path: string, bytes: Buffer, previous: Buffer | null,
): Promise<RenderedVersion> {
  const fileTitle = path.slice(path.lastIndexOf('/') + 1)
  const note = readNote(bytes)
  const rawVersion = (title: string): RenderedVersion =>
    ({ title, html: '', css: '', properties: [], removed: [], raw: new TextDecoder('utf-8').decode(bytes) })
  if (!note) return rawVersion(fileTitle)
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
  const rowBefore = (key: string) => toPageProperty(key, before!.frontmatter[key], ctx)
  const htmlBefore = (key: string, row: PageProperty): string => {
    const html = rowBefore(key).html
    return html !== row.html ? html : escapeHtml(changeTexts(before!.values.get(key), note.values.get(row.key)).before)
  }

  const rows = buildPageProperties(frontmatter, ctx, {
    familyNote: isFamily(frontmatter),
    observedType: key => {
      const found = findKey(built?.properties?.map(row => row.key) ?? [], key)
      return built?.properties?.find(row => row.key === found)?.type
    },
  })
  const properties = rows
    // A chave gerida que esta versão perdeu já sai em `removed`: não aparece de novo como ausente.
    .filter(row => !row.missing || findKey(removedKeys, row.key) === undefined)
    .map((row): RenderedVersion['properties'][number] => {
      const old = row.missing ? undefined : diff?.changed.get(row.key)
      return old === undefined ? row : { ...row, changed: true, beforeHtml: old === null ? null : htmlBefore(old, row) }
    })
  const removed = removedKeys.map(rowBefore).map(({ key, html, visibility }) => ({ key, html, ...(visibility && { visibility }) }))

  const css: string[] = []
  const current: PageMeta = {
    path, title, frontmatter, allFields: { ...frontmatter }, html: '', outlinks: [], tags: extractTags(frontmatter), css: '',
  }
  const renderBody = createBodyRenderer({
    stubs: [], current, vaultSlug: vault.slug, linkResolver, resolveImage, css, nonce: newSlotNonce(), dataview: 'off',
  })
  let placed: ReturnType<typeof placeTitle>
  try {
    placed = placeTitle(
      renderBanner(frontmatter, title, resolveImage, vault.coverProperty), title, await renderBody(body.trim()),
    )
  } catch (e) {
    if (!(e instanceof RangeError)) throw e
    return rawVersion(title) // elementos demais um dentro do outro: o render é recursivo e estoura a pilha
  }
  const { banner, titleHtml, bodyHtml } = placed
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
