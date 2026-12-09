// Propriedades do frontmatter, no estilo do Obsidian.
//
// `buildPageProperties` transforma o frontmatter em linhas estruturadas
// (`PageProperty[]`), cada uma com o tipo, o valor normalizado, o HTML de exibição
// já escapado, a trava e o mismatch; o viewer monta o bloco onde a página tem
// `PROPERTIES_MARKER`. `collectPropertyValues` junta os valores das propriedades
// de lista e de seleção única do vault inteiro.

import { escapeHtml as esc } from '../link-resolver'
import {
  inferPropertyType,
  inferValueType,
  isNestedObject,
  lookupPropertyType,
  EMPTY_PROPERTY_CONFIG,
  isReadonlyProperty,
  LIST_PROPERTY_TYPES,
  lookupSelectOptions,
  normalizePropertyValue,
  resolvePropertyType,
  toJsonSafe,
  type PropertyConfig,
} from '../property-types'
import type { PageMeta, PageProperty, PropertyJson, PropertyLock, PropertyType, PropertyValue } from '../types'
import { chipColor, type ChosenColors } from '@/lib/property-color'
import { customChipStyle, customFor } from '@/lib/custom-color'
import { isNoteItem } from '@/lib/wikilink-label'
import { findKey, nfc } from '@/lib/nfc'
import { baseView, FORMAT_DISK_TYPE, type BaseView } from '../vaultwright'
import { hasImageEmbed } from './captions'
import { fromHtml } from 'hast-util-from-html'
import type { Nodes as HastNodes } from 'hast'
import { sanitizeDataviewHtml } from '../dataview-sanitize'

// Wikilink de imagem: `[[pasta/img.png]]` ou `[[img.png|alias]]`.
const IMAGE_WIKILINK_RE = /^\[\[(.+\.(?:png|jpe?g|gif|webp|svg|avif))(?:\|[^\]]*)?\]\]$/i
// Caminho de imagem solto (sem colchetes), terminado numa extensão de imagem.
export const IMAGE_PATH_RE = /^.+\.(?:png|jpe?g|gif|webp|svg|avif)$/i

// Valor que é, inteiro, uma URL http(s). O Obsidian não tem tipo "URL": uma
// propriedade de texto cujo valor é uma URL só aparece como link clicável.
const URL_RE = /^https?:\/\/\S+$/

/** Lugar do bloco Propriedades no HTML da página: o viewer monta o bloco ali. */
export const PROPERTIES_MARKER = '<div class="vault-properties-slot"></div>'

// Chaves de apresentação ou internas, escondidas em toda nota. `note_type` só
// classifica a nota (aba, comentário, personagem...) e não é dado para exibir.
const HIDDEN_PROPERTY_KEYS = /^(cover|cover_y|banner|banner_height|cssclasses|notion-id|tab_label|note_type)$/i
// Campos do formato de nota-filha: escondidos só numa aba ou num comentário,
// e só com o nome exato (minúsculo).
const FAMILY_ONLY_KEYS = new Set(['parent', 'order'])

// Data e data-hora já normalizadas (ver normalizePropertyValue).
const DATE_VALUE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME_VALUE_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/

// Quebra de linha que um campo de uma linha não guarda (a mesma lista da API de edição).
const LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029]/

// E-mail que vira `mailto:`: parte local e domínio ASCII conservadores, com ao menos um ponto
// no domínio. O que não casa fica texto.
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/
// Telefone que vira `tel:`: `+` só no começo, dígitos, espaço, parênteses, hífen e ponto.
const PHONE_RE = /^\+?[0-9 ().-]+$/

/** Formato de texto que a linha mostra de um jeito próprio (link de URL, e-mail, telefone). */
type TextFormat = 'url' | 'email' | 'phone'
// Formatos que a linha leva em `format`: os que o tipo de disco sozinho não diz.
const ROW_FORMATS = new Set(['multi-select', 'url', 'email', 'phone'])

export interface PropertyRenderContext {
  /** Troca os wikilinks do texto por links; o texto, o display e o href saem escapados. */
  renderWikilinks: (text: string) => string
  /** Registra a imagem como asset da página e devolve a URL dela (`/vault-assets/...`). */
  resolveImage: (p: string) => string
  config: PropertyConfig
  /**
   * A visão da base da nota (`builder/vaultwright.ts`). Ausente = nota sem base: a visão
   * geral do `config`, que dá exatamente as linhas de antes das bases.
   */
  view?: BaseView
}

// Visão geral por configuração, para quem monta o contexto sem `view`.
const generalViews = new WeakMap<PropertyConfig, BaseView>()

function viewOf(ctx: PropertyRenderContext): BaseView {
  if (ctx.view) return ctx.view
  let view = generalViews.get(ctx.config)
  if (!view) generalViews.set(ctx.config, (view = baseView(ctx.config, null, [])))
  return view
}

export function isHiddenProperty(key: string, familyNote: boolean): boolean {
  return HIDDEN_PROPERTY_KEYS.test(key) || (familyNote && FAMILY_ONLY_KEYS.has(key))
}

/**
 * Caminho da imagem do vault que o valor cita, ou null. Uma URL nunca é imagem do vault.
 * Também decide o que conta como capa do banner (`banners.ts`).
 */
export function imageTarget(value: string): string | null {
  const s = value.trim()
  if (URL_RE.test(s)) return null
  const wl = IMAGE_WIKILINK_RE.exec(s)
  if (wl) return wl[1]
  return !s.includes('[[') && IMAGE_PATH_RE.test(s) ? s : null
}

// O texto de um valor como a saída do DataviewJS o lê (`dv.paragraph`, `dv.span`, `dv.header`): o
// HTML limpo pelo sanitizador e lido de novo, com as entidades decodificadas e sem tags nem
// comentários, o texto de todos os nós colado. Colar nós de elementos diferentes só acrescenta
// casos, do lado seguro.
function dataviewText(value: string): string {
  if (!value.includes('<') && !value.includes('&')) return value
  let text = ''
  const stack: HastNodes[] = [fromHtml(sanitizeDataviewHtml(value), { fragment: true })]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.type === 'text') text += node.value
    // Na pilha em ordem inversa, para o texto sair na ordem do documento.
    if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i])
    if (node.type === 'element' && node.content) stack.push(node.content)
  }
  return text
}

/**
 * O valor cita imagem do vault para quem grava: um texto, ou um item de lista, que é imagem inteiro
 * (`imageTarget`) ou tem um embed de imagem, mesmo sem fechar, no texto cru ou no texto que a saída
 * do DataviewJS lê dele (`![[` escrito com entidades ou partido por um comentário); numa lista,
 * também os itens colados sem separador. A API de propriedades e as operações de estrutura não
 * gravam um valor assim. Não depende do tipo nem do formato da linha, como a trava de exibição: o
 * código DataviewJS do vault pode ler o valor como imagem, e um embed no texto da saída dele vira
 * `<img>` e entra no `assets.json`, mesmo que nenhuma página cite a imagem. O código do vault que
 * monta texto juntando valores de outro jeito (duas propriedades, cortes) é do vault, confiável.
 */
export function valueCitesImage(value: unknown): boolean {
  const embeds = (s: string) => hasImageEmbed(s) || hasImageEmbed(dataviewText(s))
  if (typeof value === 'string') return imageTarget(value) !== null || embeds(value)
  if (!Array.isArray(value)) return false
  const items = value.filter((v): v is string => typeof v === 'string')
  return items.some(s => imageTarget(s) !== null || embeds(s)) || embeds(items.join(''))
}

function thumbnail(p: string, ctx: PropertyRenderContext): string {
  let src: string
  try {
    // `#` e `?` também: o `encodeURI` os deixa, e no src eles viram fragmento e query.
    src = encodeURI(ctx.resolveImage(p)).replace(/[#?]/g, c => (c === '#' ? '%23' : '%3F'))
  } catch {
    // Um surrogate solto no caminho faz o encodeURI lançar URIError: sem isso, uma
    // propriedade derrubaria o build do vault inteiro. Fica o caminho como texto.
    return esc(p)
  }
  return `<img class="vault-prop-thumb" src="${esc(src)}" alt="" />`
}

/** Texto solto, nesta ordem: URL inteira, imagem do vault, wikilinks, texto escapado. */
function renderText(value: string, ctx: PropertyRenderContext): string {
  const s = value.trim()
  // URL antes da imagem: uma URL terminada em .png não é imagem do vault.
  if (URL_RE.test(s)) return `<a href="${esc(s)}">${esc(s)}</a>`
  const img = imageTarget(s)
  if (img !== null) return thumbnail(img, ctx)
  if (s.includes('[[')) return ctx.renderWikilinks(s)
  return esc(s)
}

/**
 * Texto num formato de URL, e-mail ou telefone: vira link só com forma válida, e nunca com
 * outro esquema; sem wikilink nem miniatura. Tudo escapado.
 */
function renderFormatted(value: string, format: TextFormat): string {
  const s = value.trim()
  if (format === 'url' && URL_RE.test(s)) return `<a href="${esc(s)}">${esc(s)}</a>`
  if (format === 'email' && s.length <= 254 && EMAIL_RE.test(s)) return `<a href="mailto:${esc(s)}">${esc(s)}</a>`
  if (format === 'phone' && PHONE_RE.test(s)) {
    const digits = s.replace(/\D/g, '')
    if (digits.length >= 3 && digits.length <= 15) return `<a href="tel:${s.startsWith('+') ? '+' : ''}${digits}">${esc(s)}</a>`
  }
  return esc(s)
}

/** Texto de um valor qualquer; só importa quando a forma do valor não bate com o tipo. */
function textOf(v: PropertyJson): string {
  if (v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

/** Itens de um valor de lista, como texto (um valor solto conta como um item). */
function listItems(value: PropertyValue): string[] {
  return (Array.isArray(value) ? value : [value]).map(textOf)
}

/**
 * Item de lista: imagem vira miniatura solta; numa relação, o item que é nota (inteiro, um
 * wikilink) vira o título dela, sem pílula nem cor, como na relação do Notion; o resto vira
 * chip colorido.
 */
function renderListItem(
  key: string, item: string, ctx: PropertyRenderContext,
  opts: { colors?: ChosenColors; relation?: boolean; custom?: PageProperty['custom'] },
): string {
  if (item.trim() === '') return ''
  const img = imageTarget(item)
  if (img !== null) return thumbnail(img, ctx)
  if (opts.relation && isNoteItem(item)) return `<span class="vault-prop-note">${renderText(item, ctx)}</span>`
  // Cor personalizada: só as variáveis calculadas de um hex e uma opacidade válidos entram no
  // style; inválida, o chip fica na cor com nome.
  const custom = customFor(opts.custom, item.trim())
  const style = custom ? customChipStyle(custom.hex, custom.opacity) : ''
  if (style) return `<span class="vault-prop-chip" data-color="custom" style="${style}">${renderText(item, ctx)}</span>`
  return `<span class="vault-prop-chip" data-color="${chipColor(key, item.trim(), opts.colors)}">${renderText(item, ctx)}</span>`
}

/** HTML de exibição de um valor já normalizado, no tipo dado. Tudo sai escapado. */
export function renderPropertyValue(
  key: string,
  type: PropertyType,
  value: PropertyValue,
  ctx: PropertyRenderContext,
  opts: {
    select?: boolean; colors?: ChosenColors; relation?: boolean; format?: TextFormat; custom?: PageProperty['custom']
  } = {},
): string {
  if (value === null || (Array.isArray(value) && value.length === 0)) return ''
  if (LIST_PROPERTY_TYPES.has(type)) {
    return listItems(value).map(item => renderListItem(key, item, ctx, opts)).join('')
  }
  // Seleção única: o valor de texto aparece como o chip de um item de lista.
  if (opts.select && type === 'text' && typeof value === 'string') {
    return renderListItem(key, value.trim(), ctx, { colors: opts.colors, custom: opts.custom })
  }
  switch (type) {
    case 'checkbox':
      // Somente leitura, com a mesma marcação de um item de task list.
      if (typeof value === 'boolean') {
        return `<input type="checkbox" class="vault-prop-checkbox"${value ? ' checked' : ''} disabled>`
      }
      break
    case 'date': {
      const m = typeof value === 'string' ? DATE_VALUE_RE.exec(value) : null
      if (m) return `${m[3]}/${m[2]}/${m[1]}`
      break
    }
    case 'datetime': {
      const m = typeof value === 'string' ? DATETIME_VALUE_RE.exec(value) : null
      if (m) return `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}`
      break
    }
    case 'text':
      if (typeof value === 'string') return opts.format ? renderFormatted(value, opts.format) : renderText(value, ctx)
      break
    case 'number':
      break
  }
  // Número, ou valor fora da forma do tipo: texto escapado, sem link nem imagem.
  return esc(textOf(value))
}

/** O valor mostrado no tipo dado cita alguma imagem do vault (texto ou item de lista). */
function citesImage(type: PropertyType, value: PropertyValue): boolean {
  if (value === null) return false
  if (LIST_PROPERTY_TYPES.has(type)) return listItems(value).some(item => imageTarget(item) !== null)
  return type === 'text' && typeof value === 'string' && imageTarget(value) !== null
}

/**
 * Uma linha do bloco Propriedades. As chaves opcionais só existem quando dizem algo. A visão da
 * base (`ctx.view`) decide o formato, as opções e as cores; sem ela, a configuração geral.
 */
export function toPageProperty(key: string, raw: unknown, ctx: PropertyRenderContext): PageProperty {
  return propertyRow(key, raw, resolvePropertyType(key, raw, ctx.config), ctx)
}

// A visibilidade e a proteção que a base declara para a chave, por último na linha.
function withBaseFields(row: PageProperty, view: BaseView): PageProperty {
  const visibility = view.visibility(row.key)
  if (visibility !== 'always') row.visibility = visibility
  if (view.isProtected(row.key)) row.protected = true
  return row
}

function propertyRow(key: string, raw: unknown, type: PropertyType, ctx: PropertyRenderContext): PageProperty {
  const view = viewOf(ctx)
  const readonly = isReadonlyProperty(ctx.config, key)

  if (isNestedObject(raw)) {
    // Objeto aninhado não cabe em tipo nenhum: vai a cópia JSON-safe, mostrada como JSON.
    const value = toJsonSafe(raw)
    const row: PageProperty = { key, type, value, html: esc(JSON.stringify(value)), locked: readonly ? 'readonly' : 'object' }
    return withBaseFields(row, view)
  }

  const { value, mismatch } = normalizePropertyValue(type, raw)
  // Com mismatch, o valor vem na forma do tipo inferido, e é nesse tipo que se mostra.
  const shown = mismatch ? inferValueType(raw) : type
  const format = view.format(key, type)
  // Seleção única: o formato é `select` (opções na base ou `select` geral) e o valor é um texto
  // de uma linha (ou vazio).
  const select =
    !mismatch &&
    type === 'text' &&
    format === 'select' &&
    (value === null || (typeof value === 'string' && !LINE_BREAK_RE.test(value)))
  // Lista que cita notas de uma pasta (`relation` no config): só em multitext sem mismatch.
  const relation = !mismatch && type === 'multitext' && format === 'relation'
  // O formato que a linha leva: só o que a base declara e que vale para o tipo de disco.
  const declared = view.declared(key)?.format
  const rowFormat =
    !mismatch && declared !== undefined && declared === format && FORMAT_DISK_TYPE[declared] === type &&
    ROW_FORMATS.has(declared)
      ? (declared as NonNullable<PageProperty['format']>)
      : undefined
  const textFormat = rowFormat === 'url' || rowFormat === 'email' || rowFormat === 'phone' ? rowFormat : undefined
  const colored = select || LIST_PROPERTY_TYPES.has(type)
  const chosenMap = colored ? view.colors(key) : undefined
  const chosen = chosenMap && Object.fromEntries(chosenMap)
  // Cor personalizada das opções da base: vai junto da linha e no style dos chips.
  const customList = colored ? (view.declared(key)?.options ?? []).filter(o => o.custom) : []
  const custom = customList.length > 0
    ? Object.fromEntries(customList.map(o => [o.name, { hex: o.custom!.hex, opacity: o.custom!.opacity }]))
    : undefined
  const row: PageProperty = {
    key, type, value,
    html: renderPropertyValue(key, shown, value, ctx, { select, colors: chosen, relation, format: textFormat, custom }),
  }
  // Um valor de URL, e-mail ou telefone é texto puro: não cita imagem.
  const locked: PropertyLock | null = readonly ? 'readonly' : !textFormat && citesImage(shown, value) ? 'image' : null
  if (locked) row.locked = locked
  if (mismatch) row.mismatch = true
  if (select) row.select = true
  if (chosen) row.colors = chosen
  if (relation) row.relation = true
  if (rowFormat) row.format = rowFormat
  if (custom) row.custom = custom
  return withBaseFields(row, view)
}

/**
 * O tipo da linha de uma chave gerida que a nota não tem: o do `types.json`; senão o da regra do
 * nome (`tags`, `aliases`); senão o do formato que a base declara; senão `observed` (o tipo mais
 * comum entre as notas do grupo que têm a chave); senão `text`.
 */
export function missingPropertyType(key: string, ctx: PropertyRenderContext, observed?: PropertyType): PropertyType {
  const declared = lookupPropertyType(ctx.config, key)
  if (declared) return declared
  const byName = inferPropertyType(key, null)
  if (byName !== 'text') return byName
  const format = viewOf(ctx).declared(key)?.format
  if (format) return FORMAT_DISK_TYPE[format]
  return observed ?? 'text'
}

/**
 * A linha de uma chave gerida pela base que a nota não tem: o valor vazio do tipo (`[]` em lista,
 * senão null), com `missing: true`. Preencher grava a chave na nota.
 */
export function missingPageProperty(key: string, type: PropertyType, ctx: PropertyRenderContext): PageProperty {
  const row = propertyRow(key, LIST_PROPERTY_TYPES.has(type) ? [] : null, type, ctx)
  row.missing = true
  return row
}

// As linhas na ordem da `order` da base (cada item casa com a chave da linha pelo `findKey`); as
// de fora dela depois, na ordem em que vieram. Sem `order`, a ordem não muda.
function orderRows(rows: PageProperty[], order: readonly string[]): PageProperty[] {
  if (order.length === 0) return rows
  const rest = [...rows]
  const first: PageProperty[] = []
  for (const name of order) {
    const key = findKey(rest.map(r => r.key), name)
    if (key === undefined) continue
    const at = rest.findIndex(r => r.key === key)
    first.push(...rest.splice(at, 1))
  }
  return [...first, ...rest]
}

/**
 * As linhas do bloco Propriedades, na ordem do frontmatter, vazias incluídas. Numa nota de base
 * (`ctx.view` com `path`), as chaves que a base gere e a nota não tem entram como linhas ausentes
 * (`missingPageProperty`), e as linhas seguem a `order` da base; `observedType` dá o tipo de uma
 * chave ausente visto nas notas do grupo. Nota sem base: exatamente as linhas de antes.
 */
export function buildPageProperties(
  frontmatter: Record<string, unknown>,
  ctx: PropertyRenderContext,
  opts: { familyNote: boolean; observedType?: (key: string) => PropertyType | undefined },
): PageProperty[] {
  const rows: PageProperty[] = []
  for (const [key, raw] of Object.entries(frontmatter)) {
    if (isHiddenProperty(key, opts.familyNote)) continue
    rows.push(toPageProperty(key, raw, ctx))
  }
  const view = viewOf(ctx)
  if (view.path === null) return rows
  const seen = Object.keys(frontmatter)
  for (const key of view.managedKeys()) {
    if (isHiddenProperty(key, opts.familyNote) || findKey(seen, key) !== undefined) continue
    seen.push(key)
    rows.push(missingPageProperty(key, missingPropertyType(key, ctx, opts.observedType?.(key)), ctx))
  }
  return orderRows(rows, view.order)
}

// Ordem pt-BR; o desempate por unidade de código deixa a ordem total e estável
// (o localeCompare dá 0 para formas canônicas equivalentes, como NFC e NFD).
export function compareText(a: string, b: string): number {
  return a.localeCompare(b, 'pt-BR') || (a < b ? -1 : a > b ? 1 : 0)
}

/**
 * Índice dos valores das propriedades de lista e de seleção única: chave →
 * valores distintos, chaves e valores em ordem pt-BR. Uma chave de seleção única
 * entra mesmo com todos os valores vazios; suas opções vêm primeiro, na ordem do
 * arquivo (usadas ou não), e depois os valores usados fora da lista, em pt-BR.
 * Linha travada não entra; uma string solta com
 * mismatch numa propriedade de lista entra aparada, porque vai virar item de lista
 * (e os itens de lista já vêm aparados da normalização). Valores iguais em NFC (acento
 * composto ou decomposto) entram uma vez: com a grafia da opção, quando há uma; senão em NFC.
 * Chaves iguais em NFC também: uma grafia só fica como está; duas ou mais viram a NFC (a caixa
 * continua distinguindo). `optionsOf` dá as opções de uma chave (padrão: o `select` geral);
 * `keys` são chaves que entram mesmo sem valor usado, quando nenhuma usada casa com elas
 * (`findKey`).
 */
export function collectPropertyValues(
  pages: Pick<PageMeta, 'properties'>[],
  config: PropertyConfig = EMPTY_PROPERTY_CONFIG,
  opts: { optionsOf?: (key: string) => readonly string[] | undefined; keys?: Iterable<string> } = {},
): Record<string, string[]> {
  // Por chave em NFC: as grafias vistas e os valores já em NFC.
  const byKey = new Map<string, { spellings: Set<string>; values: Set<string> }>()
  const entry = (key: string) => {
    let e = byKey.get(nfc(key))
    if (!e) byKey.set(nfc(key), (e = { spellings: new Set(), values: new Set() }))
    e.spellings.add(key)
    return e
  }
  const add = (key: string, v: string) => {
    if (v !== '') entry(key).values.add(nfc(v))
  }
  for (const page of pages) {
    for (const row of page.properties ?? []) {
      if (row.locked) continue
      if (row.select) {
        // Seleção única: a chave existe mesmo sem valor usado (as opções entram no fim).
        entry(row.key)
        if (typeof row.value === 'string') add(row.key, row.value.trim())
      } else if (Array.isArray(row.value)) {
        for (const item of row.value) if (typeof item === 'string') add(row.key, item)
      } else if (row.mismatch && LIST_PROPERTY_TYPES.has(row.type) && typeof row.value === 'string') {
        add(row.key, row.value.trim())
      }
    }
  }
  const named = [...byKey].map(([norm, e]) => [e.spellings.size === 1 ? [...e.spellings][0] : norm, e.values] as const)
  for (const key of opts.keys ?? []) {
    if (findKey(named.map(([k]) => k), key) === undefined) named.push([key, new Set()])
  }
  const optionsOf = opts.optionsOf ?? ((key: string) => lookupSelectOptions(config, key))
  return Object.fromEntries(
    named
      .sort(([a], [b]) => compareText(a, b))
      .map(([key, values]) => {
        const declared = optionsOf(key)
        if (!declared) return [key, [...values].sort(compareText)]
        // Opções na ordem do arquivo (usadas ou não, uma vez por forma NFC), depois os usados
        // fora delas.
        const seen = new Set<string>()
        const options = declared.filter(o => !seen.has(nfc(o)) && seen.add(nfc(o)))
        const extra = [...values].filter(v => !seen.has(v)).sort(compareText)
        return [key, [...options, ...extra]]
      }),
  )
}
