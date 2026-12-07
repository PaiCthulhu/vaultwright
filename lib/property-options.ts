// As opções de uma propriedade de seleção no menu de propriedades: a validação do nome de uma
// opção (criar, renomear), a lista de uma chave na configuração da base, e a cor trocada que a
// página mostra na hora, antes de o build trazê-la. Funções puras, sem DOM: o cliente as importa.
import type { PageProperty } from '@/builder/types'
import type { BaseConfigState, OptionItem } from '@/lib/property-config'
import type { ChipColor, ChosenColors } from '@/lib/property-color'
import { customChipVars, customFor, validCustom, type CustomChipVars, type CustomColor } from '@/lib/custom-color'
import { itemLabel } from '@/lib/wikilink-label'
import { visibleText } from '@/lib/dataview-text'
import { findKey, nfc } from '@/lib/nfc'
import { MAX_PROPERTY_TEXT } from '@/lib/property-edit'

// As quebras de linha que a API recusa num texto (as mesmas de um valor de propriedade).
const LINE_BREAK_RE = /[\r\n\u0085\u2028\u2029]/

/** Por que um nome não serve de opção; `same`: é o nome atual (renomear para ele não faz nada). */
export type OptionProblem = 'empty' | 'lineBreak' | 'tooLong' | 'exists' | 'same'

/**
 * O problema do nome de uma opção, aparado como o servidor o grava, ou null. `existing`: os nomes
 * da lista; `current`: no renomear, o nome atual. Os nomes se comparam em NFC, com caixa.
 */
export function optionNameProblem(name: string, existing: readonly string[], current?: string): OptionProblem | null {
  const trimmed = name.trim()
  if (trimmed === '') return 'empty'
  if (LINE_BREAK_RE.test(trimmed)) return 'lineBreak'
  // O servidor mede o nome já em NFC.
  const n = nfc(trimmed)
  if (n.length > MAX_PROPERTY_TEXT) return 'tooLong'
  if (current !== undefined && nfc(current.trim()) === n) return 'same'
  if (existing.some(e => nfc(e.trim()) === n)) return 'exists'
  return null
}

/** A lista de opções da chave na configuração: a chave exata, depois a mesma dobra; sem ela, `[]`. */
export function optionsOf(config: BaseConfigState | null, key: string): OptionItem[] {
  const options = config?.options
  if (!options) return []
  if (Object.hasOwn(options, key)) return options[key]
  const found = findKey(Object.keys(options), key)
  return found === undefined ? [] : options[found]
}

/** As cores escolhidas da lista, para `chipColor`. */
export function optionColors(list: readonly OptionItem[]): ChosenColors {
  return Object.fromEntries(list.flatMap(o => (o.color ? [[o.name, o.color]] : [])))
}

/** Os nomes com o de `from` levado para `to`. */
export function movedNames(names: readonly string[], from: number, to: number): string[] {
  const next = [...names]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

/**
 * A ordem completa depois de arrastar, numa lista que mostra só parte dela. `visible` é um
 * subconjunto de `full` na mesma ordem relativa; `from` e `to` são índices em `visible`. A opção
 * arrastada fica logo depois da que a antecede na lista visível nova (ou, sem antecessora, logo
 * antes da que a sucede); as outras não mudam de lugar entre si, escondidas incluídas.
 */
export function movedAmong(full: readonly string[], visible: readonly string[], from: number, to: number): string[] {
  if (from === to) return [...full]
  const next = movedNames(visible, from, to)
  const at = next.indexOf(visible[from])
  const rest = full.filter(n => n !== visible[from])
  const after = at > 0 ? rest.indexOf(next[at - 1]) + 1 : rest.indexOf(next[at + 1])
  rest.splice(after < 0 ? rest.length : after, 0, visible[from])
  return rest
}

/**
 * As sugestões do seletor de valor com as que são opção declarada na ordem de `options` (a lista da
 * configuração, na ordem que vale agora), antes das outras, que ficam na ordem em que vieram. O
 * índice do build pode estar atrás da configuração (uma ordem nova ainda sem rebuild); assim a lista
 * à mostra é subsequência da ordem completa, como `movedAmong` pede. `valueOf` dá o texto de cada
 * item; os nomes se comparam em NFC, e duas grafias da mesma opção ficam juntas. Sem nenhuma
 * declarada entre elas, devolve `items` como veio.
 */
export function inOptionOrder<T>(
  items: readonly T[], valueOf: (item: T) => string, options: readonly OptionItem[],
): readonly T[] {
  // Por nome em NFC, num Map: o nome vem do vault.
  const rank = new Map<string, number>()
  options.forEach((o, i) => {
    if (o.declared && !rank.has(nfc(o.name))) rank.set(nfc(o.name), i)
  })
  if (rank.size === 0) return items
  const ranked = items.map((item, at) => ({ item, at, rank: rank.get(nfc(valueOf(item))) ?? Infinity }))
  if (ranked.every(r => r.rank === Infinity)) return items
  return ranked.sort((a, b) => (a.rank === b.rank ? a.at - b.at : a.rank - b.rank)).map(r => r.item)
}

// Um chip de texto, como o build o escreve (com ou sem `data-color`, e o `style` das variáveis
// de uma cor personalizada); chip com link (`<a>`, link morto) tem `<` dentro e fica de fora.
const CHIP_RE = /<span class="vault-prop-chip"(?: data-color="[a-z]+")?(?: style="[-a-z0-9#:;]*")?>([^<]*)<\/span>/g

/**
 * Troca a cor dos chips de texto do HTML de uma linha cujo texto (aparado, em NFC) é `name`. Com
 * `custom`, o chip fica só com `data-color="custom"`: as variáveis vão pelo DOM (`style`), nunca
 * concatenadas no HTML. Sem ele, o `style` de uma cor personalizada anterior sai.
 */
export function recolorChips(html: string, name: string, color: ChipColor, custom?: CustomColor): string {
  const n = nfc(name.trim())
  const attr = custom ? 'custom' : color
  return html.replace(CHIP_RE, (chip, text: string) =>
    nfc(visibleText(text).trim()) === n ? `<span class="vault-prop-chip" data-color="${attr}">${text}</span>` : chip)
}

/**
 * As variáveis da cor personalizada de um chip pelo texto dele (aparado): primeiro o nome da
 * opção (exato, depois em NFC), depois o rótulo que a leitura mostra de um wikilink. O texto solto
 * `X` fica com a cor da opção `X`, nunca com a de `[[A|X]]`; com `X` em `custom`, o custom dela
 * decide (inválido: sem cor personalizada). Pelo texto só, o chip de `[[A|X]]` com `X` também em
 * `custom` sai com a cor de `X` (limite conhecido). null sem cor personalizada válida.
 */
export function customVarsForText(custom: PageProperty['custom'], text: string): CustomChipVars | null {
  if (!custom) return null
  const trimmed = text.trim()
  const t = nfc(trimmed)
  const names = Object.keys(custom)
  const vars = (name: string) => {
    const c = validCustom(custom[name])
    return c ? customChipVars(c.hex, c.opacity) : null
  }
  const byName = Object.hasOwn(custom, trimmed) ? trimmed : names.find(name => nfc(name.trim()) === t)
  if (byName !== undefined) return vars(byName)
  for (const name of names) {
    if (nfc(itemLabel(name.trim()).trim()) !== t) continue
    const v = vars(name)
    if (v) return v
  }
  return null
}

/** A cor escolhida do nome na linha (exata, depois em NFC), ou `''` sem cor escolhida. */
export function rowColor(row: PageProperty | undefined, name: string): string {
  const colors = row?.colors
  if (!colors) return ''
  if (Object.hasOwn(colors, name)) return colors[name]
  const n = nfc(name)
  const found = Object.keys(colors).find(k => nfc(k) === n)
  return found === undefined ? '' : colors[found]
}

/**
 * A aparência do nome na linha, para comparar trocas: `custom:<hex>:<opacidade>` com uma cor
 * personalizada válida, senão a cor escolhida (`rowColor`).
 */
export function rowLook(row: PageProperty | undefined, name: string): string {
  const c = customFor(row?.custom, name)
  return c ? lookOf('', c) : rowColor(row, name)
}

function lookOf(color: string, custom: CustomColor | undefined): string {
  return custom ? `custom:${custom.hex}:${custom.opacity}` : color
}

/**
 * A cor trocada de uma opção, enquanto o servidor não a traz. `to` é a cor com nome (com
 * `custom`, a mais próxima, que o arquivo grava junto); sem `custom`, a troca tira a cor
 * personalizada. `stale`: as aparências (`rowLook`) que o servidor pode mostrar e que ela supera
 * (a de quando foi trocada, `''` sem cor, e as trocas locais anteriores ainda sem build); outra
 * no servidor é mudança de outra pessoa, e ganha.
 */
export interface LocalColor {
  name: string
  to: ChipColor
  custom?: CustomColor
  stale: string[]
}

/** Por linha (a chave exata), por nome em NFC. `Map`: `__proto__` é uma chave possível. */
export type LocalColors = ReadonlyMap<string, ReadonlyMap<string, LocalColor>>

export function setLocalColor(
  map: LocalColors, row: PageProperty | undefined, key: string, name: string, to: ChipColor, custom?: CustomColor,
): LocalColors {
  const n = nfc(name)
  const prev = map.get(key)?.get(n)
  const look = lookOf(to, custom)
  const stale = [...new Set([rowLook(row, name), ...(prev?.stale ?? []), ...(prev ? [lookOf(prev.to, prev.custom)] : [])])]
    .filter(c => c !== look)
  const inner = new Map(map.get(key) ?? [])
  inner.set(n, custom ? { name, to, custom, stale } : { name, to, stale })
  const next = new Map(map)
  next.set(key, inner)
  return next
}

/** Desfaz a troca `entry` (a PATCH falhou), voltando a `prev`, só se ela ainda é a da linha. */
export function undoLocalColor(map: LocalColors, key: string, entry: LocalColor, prev: LocalColor | undefined): LocalColors {
  const n = nfc(entry.name)
  if (map.get(key)?.get(n) !== entry) return map
  const inner = new Map(map.get(key))
  if (prev) inner.set(n, prev)
  else inner.delete(n)
  const next = new Map(map)
  if (inner.size > 0) next.set(key, inner)
  else next.delete(key)
  return next
}

/** Chegou um `properties` novo: fica só a troca que o servidor ainda não mostra (nem outra cor). */
export function pruneLocalColors(map: LocalColors, rows: readonly PageProperty[]): LocalColors {
  if (map.size === 0) return map
  let changed = false
  const next = new Map<string, ReadonlyMap<string, LocalColor>>()
  for (const [key, entries] of map) {
    const row = rows.find(r => r.key === key)
    const kept = new Map<string, LocalColor>()
    for (const [n, e] of entries) {
      if (row && e.stale.includes(rowLook(row, e.name))) kept.set(n, e)
    }
    if (kept.size !== entries.size) changed = true
    if (kept.size > 0) next.set(key, kept)
  }
  return changed ? next : map
}

/**
 * A linha com as cores trocadas: as `colors` e o `custom` (o nome em outra grafia sai; uma troca
 * sem cor personalizada tira a do nome) e os chips de texto.
 */
export function withLocalColors(row: PageProperty, entries: ReadonlyMap<string, LocalColor> | undefined): PageProperty {
  if (!entries || entries.size === 0) return row
  // `Object.fromEntries`, não atribuição: `__proto__` é um nome de opção possível.
  const colors: Record<string, ChipColor> = Object.fromEntries([
    ...Object.entries(row.colors ?? {}).filter(([k]) => !entries.has(nfc(k))),
    ...[...entries.values()].map(e => [e.name, e.to] as const),
  ])
  const custom: Record<string, CustomColor> = Object.fromEntries([
    ...Object.entries(row.custom ?? {}).filter(([k]) => !entries.has(nfc(k))),
    ...[...entries.values()].flatMap(e => (e.custom ? [[e.name, e.custom] as const] : [])),
  ])
  let html = row.html
  for (const e of entries.values()) html = recolorChips(html, e.name, e.to, e.custom)
  const out: PageProperty = { ...row, colors, custom, html }
  if (Object.keys(custom).length === 0) delete out.custom
  return out
}
