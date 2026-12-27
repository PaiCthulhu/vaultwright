// Leitura e gravação do `.vaultwright/properties.json` pelo app (o formato v2 está em
// `builder/vaultwright.ts`). É contrato com uma ferramenta de fora que lê o arquivo, então:
//   - a gravação é atômica (temporário + `rename`), com os bytes lidos conferidos de novo logo
//     antes da troca (`replaceFileIfUnchanged`); se mudaram, a tentativa recomeça do zero;
//   - nada do que o app não conhece se perde: o arquivo é lido por um parser de JSON próprio,
//     que guarda a ordem das chaves e o texto cru dos números, dos textos e das chaves;
//   - o arquivo é regravado inteiro no leiaute do `JSON.stringify`, com a quebra de linha, o
//     recuo e a quebra final do original (sem original: `\n` e 2 espaços), então só o
//     espaçamento de um trecho formatado à mão muda fora da parte tocada; um BOM no começo volta;
//   - um arquivo que o build não lê (JSON inválido, versão desconhecida, chave repetida) recusa
//     a gravação (503), como a edição de valor já faz;
//   - nada se grava quando a mudança não muda nada, e um vault em v1 só vira v2 na primeira
//     mudança de verdade.
// Quem chama já está dentro do `withVaultLock` do vault (que não é reentrante): a gravação do
// `.vaultwright` e a das notas andam na mesma fila.
import { createHash } from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { setTimeout as sleep } from 'timers/promises'
import type { VaultConfig } from '@/types'
import { parseVaultwrightProperties, type VaultwrightConfig } from '@/builder/property-types'
import { isValidOptionName, matchBaseEntry, orphanEntries, type BaseView, type PropertyFormat, type Visibility } from '@/builder/vaultwright'
import { isChipColor, type ChipColor } from '@/lib/property-color'
import { nearestChipColor, validCustom, type CustomColor } from '@/lib/custom-color'
import { findKey, foldKey, nfc } from '@/lib/nfc'
import type { RelationSetting } from '@/lib/relation-target'
import { CONFIG_UNREADABLE, CUSTOM_COLOR_INVALID, PropertyError, WRITE_NOT_VERIFIED } from '@/lib/property-messages'
import { getBases } from '@/lib/vault'
import { codeOf, overLocks, replaceFileIfUnchanged, writeNewFile } from '@/lib/vault-write'

const DIR = '.vaultwright'
const FILE = 'properties.json'
const REL = `${DIR}/${FILE}`

// A primeira tentativa mais até 3 refeitas, quando o arquivo muda entre a leitura e a troca.
export const MAX_VAULTWRIGHT_ATTEMPTS = 4

// Espera antes de reler um arquivo malformado: o tempo de uma regravação que não é atômica
// (esvaziar e escrever de novo) terminar.
export const MALFORMED_REREAD_MS = 100

/** O arquivo como a v2 o vê. Campos desconhecidos vêm junto. */
export interface VaultwrightFile {
  version: 2
  properties: Record<string, unknown>
  bases: Record<string, unknown>
  [field: string]: unknown
}

/** O que a mudança pode fazer na entrada de uma base. */
export interface MutableBase {
  /** O caminho do `.base`, como a entrada fica gravada. */
  readonly path: string
  /**
   * Toca a chave na base. Sem entrada para ela, cria uma com o que a configuração geral dizia
   * da chave: `select` vira `options` inteira, com a cor de `colors` de cada opção, e uma cor
   * de valor fora do `select` vira opção no fim. Sem `select` geral, a entrada nasce sem
   * `options` (nem `[]`).
   */
  touch(key: string): void
  /**
   * Acrescenta a opção no fim das `options` da chave, com o nome aparado e em NFC (e a cor dada).
   * Não faz nada (e devolve `false`) quando a base não declara `options` para a chave, quando o
   * nome já está lá (em NFC) ou não é um nome válido de opção.
   */
  appendOption(key: string, name: string, color?: ChipColor): boolean
  /**
   * Renomeia a chave na base: a entrada dela vai inteira para o nome novo, no mesmo lugar (uma
   * entrada que já houvesse para o nome novo sai), e o item da `order` também. Antes, a entrada
   * é tocada (sem entrada, nasce como em `touch`, e a chave fica gerida) e, sem `options` e com
   * `select` geral, ganha a lista inteira do `select`, com as cores.
   * A `relation` geral da chave, e as `colors` gerais quando não há `select` geral, são copiadas
   * para o nome novo na configuração geral; as do nome velho ficam (outra base pode usá-las).
   * Repetir não muda nada.
   */
  renameKey(from: string, to: string): void
  /** Tira a entrada da chave e o item dela na `order`. A configuração geral fica. */
  removeKey(key: string): void
  /**
   * Cria a entrada de `copy` logo depois da de `key`, com tudo dela menos `protected`. Antes, a
   * entrada de `key` é tocada e semeada como em `renameKey`, e as duas ficam geridas. `copy` entra na `order` logo depois de
   * `key`, quando `key` está lá. Copia a `relation` e as `colors` gerais como `renameKey`. Uma
   * entrada de `copy` que já exista não muda.
   */
  duplicateKey(key: string, copy: string): void
  /** Toca a chave e declara o `format` dela. Um que não é `relation` tira `relation` e `limit` da entrada. */
  setFormat(key: string, format: PropertyFormat): void
  /**
   * Toca a chave e a declara relação: `relation` com o alvo, `limit` (sem ele, o campo sai) e sempre
   * o `format`, sem o qual a chave que nenhuma nota tem viraria uma linha de texto. Chave cuja
   * configuração não é objeto é 503.
   */
  setRelation(key: string, setting: RelationSetting): void
  /**
   * Toca a chave e declara a `visibility` dela. `always` é o padrão: tira o campo, e numa chave
   * sem entrada não muda nada.
   */
  setVisibility(key: string, visibility: Visibility): void
  /**
   * Toca a chave e garante as opções `names` (aparadas, em NFC, na ordem dada) no fim das
   * `options` dela. O `select` e as `colors` gerais só entram quando a base ainda não declarava
   * `options`: com `select` geral, a lista inteira dele, com as cores; sem ele, cada valor colorido
   * entra com a sua cor (os que não estão em `names`, no fim). Nunca cria `options: []`.
   */
  ensureOptions(key: string, names: readonly string[]): void
  /**
   * Antes de uma mudança explícita nas opções: toca a chave e, quando a base ainda não declara
   * `options` para ela, grava a lista inteira que a tela mostrava (`optionSeed` com `used`, os
   * valores usados nas notas da base em ordem pt-BR), para a lista nunca ficar parcial. Uma lista
   * vazia vira `options: []`. Chave cuja configuração não é objeto, ou `options` que não é lista,
   * é 503.
   */
  fillOptions(key: string, used: readonly string[]): void
  /**
   * Renomeia a opção `from` para `to` (aparados, em NFC) no mesmo lugar, com o `color` e o `custom`
   * dela; sem cor válida, grava `color` (a cor que a opção tinha na tela) e tira um `custom` que não
   * valia. Outra opção de mesmo nome que `from` sai. Uma opção não declarada entra no fim com `to`
   * e `color`. Quando `to` já é opção é 422 (duas opções nunca se fundem), a não ser com `resumed` (a
   * troca pode já ter sido gravada por uma tentativa anterior) e sem `from` na lista: aí nada muda.
   * Precisa de `options` (chame `fillOptions`).
   */
  renameOption(key: string, from: string, to: string, color: ChipColor, resumed?: boolean): void
  /** Tira a opção (em NFC) das `options`; a lista pode ficar `[]`. Precisa de `options`. */
  removeOption(key: string, name: string): void
  /**
   * Põe as `options` na ordem de `names` (em NFC), com os objetos que já estavam (cor e `custom`
   * vão junto); um nome não declarado entra como `{ name }`. As que não vieram ficam no fim, na
   * ordem em que estavam. Precisa de `options`.
   */
  orderOptions(key: string, names: readonly string[]): void
  /**
   * Dá a cor com nome à opção (em NFC) e sempre tira o `custom`: escolher uma cor com nome, mesmo a
   * que já estava em `color`, deixa de lado a cor personalizada. Uma opção não declarada entra no fim
   * com a cor. Precisa de `options`.
   */
  colorOption(key: string, name: string, color: ChipColor): void
  /**
   * Dá a cor personalizada à opção (em NFC): `custom` `{ hex, opacity }`, com o hex minúsculo, e em
   * `color` a cor com nome mais próxima do hex (`nearestChipColor`), já que `custom` só vale ao lado
   * de `color`. Uma opção não declarada entra no fim com os dois. Hex ou opacidade inválidos são 400.
   * Precisa de `options`.
   */
  customColorOption(key: string, name: string, custom: CustomColor): void
  /**
   * Toca a chave e a põe no fim da `order` quando ela não está lá. `order` ausente, vazia (sem item
   * de texto) ou que não é lista não se toca.
   */
  appendToOrder(key: string): void
  /**
   * Troca a `order` da base por `keys` (na grafia dada; uma repetida em NFC sem caixa fica só a
   * primeira). Um item da `order` velha que não veio fica logo depois do item anterior a ele que
   * veio (no começo, quando nenhum veio), na ordem em que estava. Só mexe na `order`: não toca as
   * chaves nem cria `options`. Sem entrada, ela nasce; `order` que não é lista é 503.
   */
  setOrder(keys: readonly string[]): void
  /**
   * Leva uma entrada para o caminho da base, no mesmo lugar. Sem `entry`: a que já casa com a
   * base por caixa ou por nome de arquivo (casada no caminho exato, ou sem entrada, nada muda).
   * Com `entry`: essa entrada exata, que tem de ser objeto e estar órfã (ou já casada com esta
   * base); a base já ter entrada no caminho exato, ou a entrada ser de outra base, é 409.
   */
  relink(entry?: string): void
}

// Gancho para os testes: roda com o temporário já gravado, logo antes de conferir os bytes
// (simula outro escritor).
export const vaultwrightHooks: { beforeCommit: (file: string) => void | Promise<void> } = {
  beforeCommit: () => {},
}

// ─── JSON com ordem ───────────────────────────────────────────────────────────

// Árvore de um JSON que guarda a ordem das chaves (uma lista de pares, não um objeto: chave
// numérica não pula para a frente e `__proto__` é só uma chave) e o texto cru de número,
// `true`, `false` e `null`, e o de cada texto e chave lidos do arquivo (`raw`), para que um
// escape como `\u00e9` ou `\/` volte como estava.
export type JValue =
  | { kind: 'object'; entries: JEntry[] }
  | { kind: 'array'; items: JValue[] }
  | { kind: 'string'; value: string; raw?: string }
  | { kind: 'raw'; text: string }
export type JObject = Extract<JValue, { kind: 'object' }>
// Um par de objeto: a chave, o valor e, quando veio do arquivo, o texto cru da chave.
export type JEntry = [key: string, value: JValue, raw?: string]

export const jObject = (entries: JEntry[] = []): JObject => ({ kind: 'object', entries })
export const jString = (value: string): JValue => ({ kind: 'string', value })
export const isObject = (v: JValue | undefined): v is JObject => v?.kind === 'object'
const keysOf = (o: JObject): string[] => o.entries.map(([k]) => k)
export const getField = (o: JObject, key: string): JValue | undefined => o.entries.find(([k]) => k === key)?.[1]

class Malformed extends Error {}

// Aninhamento máximo que o parser aceita (a recursão é por nível).
const MAX_DEPTH = 1000
const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y

// JSON estrito (RFC 8259). Chave repetida num objeto é erro: o `JSON.parse` do build ficaria
// com a última, e regravar perderia a outra.
export function parseOrdered(text: string): JValue {
  let i = 0
  const fail = (): never => {
    throw new Malformed()
  }
  const skipSpace = () => {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i++
  }
  const readString = (): { value: string; raw: string } => {
    const start = i++
    while (i < text.length) {
      const c = text.charCodeAt(i)
      if (c === 0x22) {
        i++
        // O `JSON.parse` do trecho confere os escapes e decodifica.
        const raw = text.slice(start, i)
        return { value: JSON.parse(raw) as string, raw }
      }
      if (c < 0x20) fail()
      i += c === 0x5c ? 2 : 1
    }
    return fail()
  }
  const readValue = (depth: number): JValue => {
    if (depth > MAX_DEPTH) fail()
    skipSpace()
    const c = text[i]
    if (c === '{' || c === '[') {
      i++
      const close = c === '{' ? '}' : ']'
      const entries: JEntry[] = []
      const items: JValue[] = []
      const seen = new Set<string>()
      skipSpace()
      if (text[i] === close) {
        i++
      } else {
        for (;;) {
          if (c === '{') {
            skipSpace()
            if (text[i] !== '"') fail()
            const { value: key, raw } = readString()
            if (seen.has(key)) fail()
            seen.add(key)
            skipSpace()
            if (text[i] !== ':') fail()
            i++
            entries.push([key, readValue(depth + 1), raw])
          } else {
            items.push(readValue(depth + 1))
          }
          skipSpace()
          if (text[i] === ',') {
            i++
            continue
          }
          if (text[i] !== close) fail()
          i++
          break
        }
      }
      return c === '{' ? { kind: 'object', entries } : { kind: 'array', items }
    }
    if (c === '"') {
      const { value, raw } = readString()
      return { kind: 'string', value, raw }
    }
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, i)) {
        i += literal.length
        return { kind: 'raw', text: literal }
      }
    }
    NUMBER_RE.lastIndex = i
    const m = NUMBER_RE.exec(text)
    if (!m) fail()
    i += m![0].length
    return { kind: 'raw', text: m![0] }
  }
  const root = readValue(0)
  skipSpace()
  if (i !== text.length) fail()
  return root
}

// O mesmo leiaute do `JSON.stringify(x, null, recuo)`, com a quebra de linha escolhida.
export function serialize(v: JValue, indent: string, eol: string, level = 0): string {
  const pad = indent.repeat(level + 1)
  const end = `${eol}${indent.repeat(level)}`
  switch (v.kind) {
    case 'raw':
      return v.text
    case 'string':
      return v.raw ?? JSON.stringify(v.value)
    case 'array':
      if (v.items.length === 0) return '[]'
      return `[${eol}${v.items.map(x => pad + serialize(x, indent, eol, level + 1)).join(`,${eol}`)}${end}]`
    case 'object':
      if (v.entries.length === 0) return '{}'
      return `{${eol}${v.entries
        .map(([k, x, raw]) => `${pad}${raw ?? JSON.stringify(k)}: ${serialize(x, indent, eol, level + 1)}`)
        .join(`,${eol}`)}${end}}`
  }
}

// Quebra de linha, recuo e quebra final do arquivo original.
export function layoutOf(text: string): { indent: string; eol: string; finalEol: boolean } {
  const indent = /^[ \t]*[{[][ \t]*\r?\n([ \t]+)\S/.exec(text)?.[1] ?? '  '
  return { indent, eol: text.includes('\r\n') ? '\r\n' : '\n', finalEol: text.endsWith('\n') }
}

/** O texto da árvore com o BOM, o recuo, a quebra de linha e a quebra final do arquivo lido. */
export function serializeLike(snap: { bytes: Buffer | null; text: string; bom: boolean }, root: JObject): string {
  const layout = snap.bytes ? layoutOf(snap.text) : { indent: '  ', eol: '\n', finalEol: true }
  return (snap.bom ? BOM : '') + serialize(root, layout.indent, layout.eol) + (layout.finalEol ? layout.eol : '')
}

// ─── Leitura ──────────────────────────────────────────────────────────────────

interface Snapshot {
  // `null` = arquivo ausente.
  bytes: Buffer | null
  // O texto sem o BOM; `bom` diz se ele estava lá.
  text: string
  bom: boolean
  tree: JObject | null
  config: VaultwrightConfig | null
}

const sha1 = (b: Buffer): string => createHash('sha1').update(b).digest('hex')

// UTF-8 estrito: byte inválido não vira U+FFFD para ser regravado. O BOM fica no texto
// decodificado (`ignoreBOM`) para ser tirado à mão: o build o tira antes do `JSON.parse`, então
// aqui ele sai do parse e volta na gravação.
export const decodeUtf8 = (b: Buffer): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)
export const BOM = '\uFEFF'

/** O arquivo interpretado, ou `null` quando o build (ou o parser com ordem) não o lê. */
export function parseSnapshot(bytes: Buffer): Snapshot | null {
  let decoded: string
  try {
    decoded = decodeUtf8(bytes)
  } catch {
    return null
  }
  const bom = decoded.startsWith(BOM)
  const text = bom ? decoded.slice(1) : decoded
  const config = parseVaultwrightProperties(text, () => {})
  if (!config) return null
  try {
    const tree = parseOrdered(text)
    return isObject(tree) ? { bytes, text, bom, tree, config } : null
  } catch {
    return null
  }
}

function unreadable(reason: string, cause?: unknown): never {
  console.warn(`${REL}: ${reason}; gravação recusada`)
  throw new PropertyError(503, CONFIG_UNREADABLE, {}, { cause })
}

// O arquivo lido e interpretado. Malformado é relido uma vez depois de `MALFORMED_REREAD_MS`
// e, se continuar, é 503; erro de leitura que não seja ausência também.
async function readSnapshot(vaultPath: string): Promise<Snapshot> {
  const file = path.join(vaultPath, DIR, FILE)
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(MALFORMED_REREAD_MS)
    let bytes: Buffer
    try {
      bytes = await overLocks(() => fsp.readFile(file))
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return { bytes: null, text: '', bom: false, tree: null, config: null }
      unreadable(`não foi possível ler (${codeOf(e) || 'erro sem código'})`, e)
    }
    const snap = parseSnapshot(bytes!)
    if (snap) return snap
  }
  return unreadable('JSON inválido, chave repetida, versão ou formato inesperado')
}

/**
 * O `.vaultwright/properties.json` do vault como v2 (`version` 2, `properties` e `bases`
 * sempre objetos), a versão do arquivo, o sha1 dos bytes (`''` quando ele não existe), e o que o
 * parser do build leu dos mesmos bytes (`null` sem arquivo).
 * Malformado ou ilegível é `PropertyError` 503.
 */
export async function readVaultwright(
  vaultPath: string,
): Promise<{ file: VaultwrightFile; version: string; config: VaultwrightConfig | null }> {
  const snap = await readSnapshot(vaultPath)
  if (!snap.bytes) return { file: { version: 2, properties: {}, bases: {} }, version: '', config: null }
  const raw = JSON.parse(snap.text) as Record<string, unknown>
  const record = (x: unknown): Record<string, unknown> =>
    typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {}
  return {
    file: { ...raw, version: 2, properties: record(raw.properties), bases: record(raw.bases) },
    version: sha1(snap.bytes),
    config: snap.config,
  }
}

// ─── Gravação ─────────────────────────────────────────────────────────────────

async function lstatOrNull(p: string) {
  try {
    return await fsp.lstat(p)
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    return unreadable(`não foi possível conferir (${codeOf(e) || 'erro sem código'})`, e)
  }
}

// A pasta e o arquivo têm de ser comuns: um link ou uma junção levaria a gravação para fora.
async function checkPlainPaths(vaultPath: string): Promise<void> {
  const dir = await lstatOrNull(path.join(vaultPath, DIR))
  if (!dir) return
  if (dir.isSymbolicLink() || !dir.isDirectory()) unreadable(`${DIR} não é uma pasta comum`)
  const file = await lstatOrNull(path.join(vaultPath, DIR, FILE))
  if (file && (file.isSymbolicLink() || !file.isFile())) unreadable('não é um arquivo comum')
}

// O valor de uma chave da configuração geral: exata, depois `findKey` (NFC, sem caixa).
function lookupIn<T>(map: Map<string, T>, key: string): T | undefined {
  if (map.has(key)) return map.get(key)
  const found = findKey(map.keys(), key)
  return found === undefined ? undefined : map.get(found)
}

// As `options` que uma chave ganha ao ser tocada numa base: o `select` geral inteiro, cada
// opção com a cor de `colors` (exata, depois NFC), e as cores de valor fora do `select` como
// opções no fim. Nomes em NFC, uma vez cada. Sem `select` geral, nada.
function generalOptions(config: GeneralConfig, key: string): JValue[] | undefined {
  return generalSeed(config, key)?.map(optionJ)
}

type GeneralConfig = Pick<VaultwrightConfig, 'select' | 'colors'> | null
/** Uma opção como a semente a grava. */
export type SeedOption = { name: string; color?: ChipColor }

export const optionJ = (o: SeedOption): JValue =>
  jObject([['name', jString(o.name)], ...(o.color ? [['color', jString(o.color)] as [string, JValue]] : [])])

function generalSeed(config: GeneralConfig, key: string): SeedOption[] | undefined {
  const select = config && lookupIn(config.select, key)
  if (!select) return undefined
  const colors = generalColors(config, key)
  const seen = new Set<string>()
  const out: SeedOption[] = []
  const add = (name: string, color: ChipColor | undefined) => {
    const n = nfc(name)
    if (seen.has(n)) return
    seen.add(n)
    out.push(color ? { name: n, color } : { name: n })
  }
  for (const name of select) add(name, colorIn(colors, name))
  for (const [name, color] of colors) add(name, color)
  return out
}

/**
 * As `options` que a primeira mudança explícita nas opções grava numa chave que a base não
 * declara: com `select` geral, ele inteiro com as cores (a regra do `touch`); sem ele, os valores
 * de `used` (aparados, em NFC, uma vez cada, na ordem dada) com a cor geral de cada um, e depois os
 * valores coloridos em `colors` que ninguém usa. É também a lista que a tela mostra antes disso.
 */
export function optionSeed(config: GeneralConfig, key: string, used: readonly string[]): SeedOption[] {
  const general = generalSeed(config, key)
  if (general) return general
  const colors = generalColors(config, key)
  const seen = new Set<string>()
  const out: SeedOption[] = []
  const add = (raw: string, color: ChipColor | undefined) => {
    const n = nfc(raw.trim())
    if (!isValidOptionName(n) || seen.has(n)) return
    seen.add(n)
    out.push(color ? { name: n, color } : { name: n })
  }
  for (const name of used) add(name, colorIn(colors, name.trim()))
  for (const [name, color] of colors) add(name, color)
  return out
}

// A gravação que perdeu a corrida com outro escritor (409): o motor a reconhece pelo texto.
export const CONFIG_CHANGED = 'A configuração de propriedades mudou enquanto era gravada'

/** A mensagem de renomear uma opção para um nome que já está na lista. */
export const OPTION_EXISTS = 'Já existe uma opção com esse nome nesta propriedade'

/**
 * Uma opção da lista de uma chave de seleção, como a tela a mostra: as `options` da base (ou, sem
 * elas, as que a primeira mudança gravaria) e, depois, os valores usados nas notas da base que não
 * são opção (`declared: false`), na ordem pt-BR.
 */
export interface OptionItem {
  name: string
  color?: ChipColor
  custom?: { hex: string; opacity: number }
  declared: boolean
}

/**
 * A lista de opções da chave: as `options` que a base declara (ou, sem elas, as que a primeira
 * mudança gravaria: `optionSeed` com os valores usados, os coloridos fora do select geral
 * inclusos) e, depois, os valores usados que não estão nelas (`declared: false`). É a mesma lista
 * para a tela (`lib/property-config.ts`) e para o motor (`lib/property-ops.ts`).
 */
export function optionList(config: GeneralConfig, view: BaseView, key: string, used: readonly string[]): OptionItem[] {
  const own = view.declared(key)?.options
  const declared: OptionItem[] = own
    ? own.map((o) => ({
        name: o.name, ...(o.color ? { color: o.color } : {}), ...(o.custom ? { custom: { ...o.custom } } : {}), declared: true,
      }))
    : optionSeed(config, key, used).map((o) => ({ ...o, declared: true }))
  const names = new Set(declared.map((o) => nfc(o.name)))
  return [...declared, ...used.filter((n) => !names.has(n)).map((name) => ({ name, declared: false }))]
}

// O nome de uma opção da árvore, aparado e em NFC (undefined quando não tem nome de texto).
export function optionName(o: JValue): string | undefined {
  const n = isObject(o) ? getField(o, 'name') : undefined
  return n?.kind === 'string' ? nfc(n.value.trim()) : undefined
}

// Troca (ou acrescenta) um campo de um objeto da árvore, no mesmo lugar.
export function setField(o: JObject, key: string, value: JValue): void {
  const at = o.entries.findIndex(([k]) => k === key)
  if (at < 0) o.entries.push([key, value])
  else o.entries[at] = [key, value]
}
export function dropField(o: JObject, key: string): void {
  const at = o.entries.findIndex(([k]) => k === key)
  if (at >= 0) o.entries.splice(at, 1)
}

const sameScalar = (a: JValue, b: JValue): boolean =>
  a.kind === 'string' ? b.kind === 'string' && a.value === b.value : a.kind === 'raw' && b.kind === 'raw' && a.text === b.text

// As cores gerais (`colors`) da chave, e a de um nome (exata, depois NFC).
function generalColors(config: GeneralConfig, key: string): Map<string, ChipColor> {
  return (config && lookupIn(config.colors, key)) ?? new Map<string, ChipColor>()
}
function colorIn(colors: Map<string, ChipColor>, name: string): ChipColor | undefined {
  return colors.get(name) ?? [...colors].find(([n]) => nfc(n) === nfc(name))?.[1]
}

// Cópia profunda de um valor da árvore (o texto cru vai junto).
function cloneJ(v: JValue): JValue {
  if (v.kind === 'object') return jObject(v.entries.map(([k, x, raw]): JEntry => [k, cloneJ(x), raw]))
  if (v.kind === 'array') return { kind: 'array', items: v.items.map(cloneJ) }
  return { ...v }
}

// A mudança de uma tentativa, sobre a árvore lida. Só mexe na estrutura (versão, `bases`,
// entrada da base) quando alguma operação muda algo de verdade.
class Draft implements MutableBase {
  changed = false
  private readonly root: JObject
  private entry: JValue | undefined
  private entryKey: string | undefined
  private prepared = false

  constructor(
    private readonly snap: Snapshot,
    readonly path: string,
    private readonly allBases: readonly string[],
  ) {
    this.root = snap.tree ?? jObject()
    const bases = getField(this.root, 'bases')
    if (isObject(bases)) {
      // Só as entradas que são objeto, como o build (`parseBases` larga as outras).
      const candidates = bases.entries.filter(([, v]) => isObject(v)).map(([k]) => k)
      this.entryKey = matchBaseEntry(candidates, this.path, allBases)
      if (this.entryKey !== undefined) this.entry = getField(bases, this.entryKey)
    }
  }

  // Deixa a árvore pronta para mudar: `version` 2, `properties` e `bases` objetos, a entrada
  // da base no caminho dela (casou por caixa ou nome: muda de nome no mesmo lugar) com
  // `properties`. Devolve o `properties` da entrada.
  private prepare(): JObject {
    const root = this.root
    if (!this.prepared) {
      this.prepared = true
      const version = root.entries.find(([k]) => k === 'version')
      if (version) version[1] = { kind: 'raw', text: '2' }
      else root.entries.unshift(['version', { kind: 'raw', text: '2' }])
      if (getField(root, 'properties') === undefined) {
        root.entries.splice(root.entries.findIndex(([k]) => k === 'version') + 1, 0, ['properties', jObject()])
      }
      let bases = getField(root, 'bases')
      if (bases === undefined) root.entries.push(['bases', (bases = jObject())])
      if (!isObject(bases)) unreadable('"bases" não é um objeto')
      // Uma entrada que não é objeto no caminho da base: criar ou renomear daria chave repetida.
      const clash = getField(bases, this.path)
      if (clash !== undefined && clash !== this.entry) unreadable(`base ${JSON.stringify(this.path)} não é um objeto`)
      if (this.entryKey !== undefined) {
        // Casou por caixa ou nome: muda de nome no mesmo lugar (e perde o texto cru da chave).
        if (this.entryKey !== this.path) {
          const at = bases.entries.findIndex(([k]) => k === this.entryKey)
          bases.entries[at] = [this.path, bases.entries[at][1]]
        }
        this.entryKey = this.path
      } else {
        this.entry = jObject([['order', { kind: 'array', items: [] }], ['properties', jObject()]])
        bases.entries.push([this.path, this.entry])
        this.entryKey = this.path
      }
      const entry = this.entry as JObject
      if (getField(entry, 'properties') === undefined) entry.entries.push(['properties', jObject()])
      if (!isObject(getField(entry, 'properties'))) unreadable(`base ${JSON.stringify(this.path)}: "properties" não é um objeto`)
    }
    return getField(this.entry as JObject, 'properties') as JObject
  }

  // A configuração da chave na entrada da base, casada por `findKey`.
  private keyConfig(key: string): JValue | undefined {
    const props = isObject(this.entry) ? getField(this.entry, 'properties') : undefined
    if (!isObject(props)) return undefined
    const name = findKey(keysOf(props), key)
    return name === undefined ? undefined : getField(props, name)
  }

  touch(key: string): void {
    if (this.keyConfig(key) !== undefined) return
    const options = generalOptions(this.snap.config, key)
    this.prepare().entries.push([key, jObject(options ? [['options', { kind: 'array', items: options }]] : [])])
    this.changed = true
  }

  // Entrada da chave que já existe sem `options`, com `select` geral: as `options` nascem com a
  // lista inteira do `select` (e as cores), que é o que a visão já mostrava. Antes de qualquer
  // mudança, para a lista não ficar parcial nem se perder ao ir para outro nome.
  private seedOptions(key: string): void {
    const config = this.keyConfig(key)
    if (!isObject(config) || getField(config, 'options') !== undefined) return
    const options = generalOptions(this.snap.config, key)
    if (!options) return
    this.prepare()
    config.entries.push(['options', { kind: 'array', items: options }])
    this.changed = true
  }

  appendOption(key: string, name: string, color?: ChipColor): boolean {
    const n = nfc(name.trim())
    if (!isValidOptionName(n)) return false
    const config = this.keyConfig(key)
    const options = isObject(config) ? getField(config, 'options') : undefined
    if (options?.kind !== 'array') return false
    const has = options.items.some(o => {
      const on = isObject(o) ? getField(o, 'name') : undefined
      return on?.kind === 'string' && nfc(on.value.trim()) === n
    })
    if (has) return false
    this.prepare()
    options.items.push(jObject([['name', jString(n)], ...(color ? [['color', jString(color)] as [string, JValue]] : [])]))
    this.changed = true
    return true
  }

  // ─── Operações de estrutura ───────────────────────────────────────────────────

  // O `properties` da entrada, sem preparar a árvore.
  private props(): JObject | undefined {
    const props = isObject(this.entry) ? getField(this.entry, 'properties') : undefined
    return isObject(props) ? props : undefined
  }

  // O nome da entrada da chave em `properties`, por `findKey`.
  private propName(key: string): string | undefined {
    const props = this.props()
    return props ? findKey(keysOf(props), key) : undefined
  }

  // Os itens da `order` da entrada quando ela é lista (uma que não é lista não se toca).
  private orderItems(): JValue[] | undefined {
    const order = isObject(this.entry) ? getField(this.entry, 'order') : undefined
    return order?.kind === 'array' ? order.items : undefined
  }

  // O índice do item da `order` que é a chave (exato, depois NFC, depois sem caixa), ou -1.
  private orderIndex(key: string): number {
    const items = this.orderItems() ?? []
    const at = items.findIndex((v) => v.kind === 'string' && v.value === key)
    return at >= 0 ? at : items.findIndex((v) => v.kind === 'string' && foldKey(v.value) === foldKey(key))
  }

  // A configuração geral (`properties` do topo) da chave, quando é objeto.
  private generalEntry(key: string): { name: string; entry: JObject } | undefined {
    const general = getField(this.root, 'properties')
    if (!isObject(general)) return undefined
    const name = findKey(keysOf(general), key)
    const entry = name === undefined ? undefined : getField(general, name)
    return name !== undefined && isObject(entry) ? { name, entry } : undefined
  }

  // Copia para `to`, na configuração geral, a `relation` de `from` e, quando `from` não tem
  // `select`, as `colors` (com `select`, elas já foram como cores das `options` da base). Só os
  // campos que `to` ainda não tem.
  private copyGeneral(from: string, to: string): void {
    const source = this.generalEntry(from)
    if (!source) return
    const fields = ['relation', ...(getField(source.entry, 'select') === undefined ? ['colors'] : [])]
    const target = this.generalEntry(to)
    if (target?.name === source.name) return // só a caixa: a mesma entrada serve aos dois nomes
    const missing = fields.filter(
      (f) => getField(source.entry, f) !== undefined && (!target || getField(target.entry, f) === undefined),
    )
    if (missing.length === 0) return
    let entry = target?.entry
    if (!entry) {
      const general = getField(this.root, 'properties') as JObject
      if (findKey(keysOf(general), to) !== undefined) return // existe e não é objeto: não se toca
      this.prepare()
      entry = jObject()
      general.entries.push([to, entry])
    }
    this.prepare()
    for (const f of missing) entry.entries.push([f, cloneJ(getField(source.entry, f) as JValue)])
    this.changed = true
  }

  renameKey(from: string, to: string): void {
    if (from === to) return
    // A chave renomeada fica gerida pela base (sem entrada, ganha uma, `{}` sem `select` geral),
    // e a entrada vai inteira para o nome novo, com as `options` que a visão já mostrava.
    if (this.propName(from) !== undefined || this.propName(to) === undefined) {
      this.touch(from)
      this.seedOptions(from)
    }
    const fromName = this.propName(from)
    const toName = this.propName(to)
    if (fromName !== undefined && fromName !== to) {
      const props = this.prepare()
      if (toName !== undefined && toName !== fromName) props.entries.splice(props.entries.findIndex(([k]) => k === toName), 1)
      const at = props.entries.findIndex(([k]) => k === fromName)
      props.entries[at] = [to, props.entries[at][1]]
      this.changed = true
    }
    const items = this.orderItems()
    const at = this.orderIndex(from)
    const current = items?.[at]
    if (items && current && !(current.kind === 'string' && current.value === to)) {
      this.prepare()
      items[at] = jString(to)
      // Um item que já fosse o nome novo sai: a chave fica no lugar da velha.
      for (let i = items.length - 1; i >= 0; i--) {
        const v = items[i]
        if (i !== at && v.kind === 'string' && foldKey(v.value) === foldKey(to)) items.splice(i, 1)
      }
      this.changed = true
    }
    this.copyGeneral(from, to)
  }

  removeKey(key: string): void {
    const name = this.propName(key)
    if (name !== undefined) {
      const props = this.prepare()
      props.entries.splice(props.entries.findIndex(([k]) => k === name), 1)
      this.changed = true
    }
    const items = this.orderItems()
    const same = (v: JValue) => v.kind === 'string' && foldKey(v.value) === foldKey(key)
    if (items?.some(same)) {
      this.prepare()
      for (let i = items.length - 1; i >= 0; i--) if (same(items[i])) items.splice(i, 1)
      this.changed = true
    }
  }

  duplicateKey(key: string, copy: string): void {
    if (this.propName(copy) === undefined) {
      // As duas ficam geridas pela base, e a cópia leva a entrada inteira (sem `protected`),
      // com as `options` que a visão já mostrava.
      this.touch(key)
      this.seedOptions(key)
      const name = this.propName(key)!
      const props = this.prepare()
      const at = props.entries.findIndex(([k]) => k === name)
      const source = props.entries[at][1]
      const clone = isObject(source)
        ? jObject(source.entries.filter(([k]) => k !== 'protected').map(([k, v, raw]): JEntry => [k, cloneJ(v), raw]))
        : cloneJ(source)
      props.entries.splice(at + 1, 0, [copy, clone])
      this.changed = true
    }
    const items = this.orderItems()
    const at = this.orderIndex(key)
    if (items && at >= 0 && this.orderIndex(copy) < 0) {
      this.prepare()
      items.splice(at + 1, 0, jString(copy))
      this.changed = true
    }
    this.copyGeneral(key, copy)
  }

  setFormat(key: string, format: PropertyFormat): void {
    this.touch(key)
    const config = this.keyConfig(key)
    if (!isObject(config)) return
    this.setFields(config, {
      format: jString(format),
      ...(format === 'relation' ? {} : { relation: undefined, limit: undefined }),
    })
  }

  setRelation(key: string, { target, limit }: RelationSetting): void {
    const existing = this.keyConfig(key)
    if (existing !== undefined && !isObject(existing)) {
      unreadable(`base ${JSON.stringify(this.path)}: ${JSON.stringify(key)} não é um objeto`)
    }
    this.touch(key)
    this.setFields(this.keyConfig(key) as JObject, {
      format: jString('relation'),
      relation: jString(target),
      limit: limit === undefined ? undefined : { kind: 'raw', text: String(limit) },
    })
  }

  // Deixa os campos da entrada com estes valores (`undefined` tira); o que já está igual não se mexe.
  private setFields(config: JObject, fields: Record<string, JValue | undefined>): void {
    for (const [name, value] of Object.entries(fields)) {
      const field = config.entries.find(([k]) => k === name)
      if (value === undefined ? !field : field && sameScalar(field[1], value)) continue
      this.prepare()
      if (value === undefined) dropField(config, name)
      else if (field) field[1] = value
      else config.entries.push([name, value])
      this.changed = true
    }
  }

  setVisibility(key: string, visibility: Visibility): void {
    const existing = this.keyConfig(key)
    // Entrada que não é objeto: o build a descarta, e gravar por cima apagaria o que a pessoa escreveu.
    if (existing !== undefined && !isObject(existing)) {
      unreadable(`base ${JSON.stringify(this.path)}: ${JSON.stringify(key)} não é um objeto`)
    }
    if (visibility === 'always' && this.propName(key) === undefined) return
    this.touch(key)
    const config = this.keyConfig(key)
    if (!isObject(config)) return
    const at = config.entries.findIndex(([k]) => k === 'visibility')
    const now = at < 0 ? undefined : config.entries[at][1]
    if (now === undefined ? visibility === 'always' : now.kind === 'string' && now.value === visibility) return
    this.prepare()
    if (visibility === 'always') config.entries.splice(at, 1)
    else if (at < 0) config.entries.push(['visibility', jString(visibility)])
    else config.entries[at][1] = jString(visibility)
    this.changed = true
  }

  ensureOptions(key: string, names: readonly string[]): void {
    const valid = [...new Set(names.map((n) => nfc(n.trim())))].filter(isValidOptionName)
    this.touch(key)
    this.seedOptions(key)
    const config = this.keyConfig(key)
    if (!isObject(config)) return
    // As opções já declaradas pela base (ou semeadas do `select` geral, com as cores dele) mandam:
    // só entram os nomes que faltam, sem cor.
    if (getField(config, 'options') !== undefined) {
      for (const name of valid) this.appendOption(key, name)
      return
    }
    // Sem `options` nem `select` geral, as cores gerais (`colors`) não se perdem: cada opção nova
    // leva a cor do valor, e um valor colorido que não está em uso entra no fim.
    const colors = generalColors(this.snap.config, key)
    const colored = [...colors.keys()].map((n) => nfc(n.trim())).filter(isValidOptionName)
    if (valid.length === 0 && colored.length === 0) return
    this.prepare()
    config.entries.push(['options', { kind: 'array', items: [] }])
    this.changed = true
    for (const name of [...valid, ...colored]) this.appendOption(key, name, colorIn(colors, name))
  }

  fillOptions(key: string, used: readonly string[]): void {
    const existing = this.keyConfig(key)
    if (existing !== undefined && !isObject(existing)) {
      unreadable(`base ${JSON.stringify(this.path)}: ${JSON.stringify(key)} não é um objeto`)
    }
    this.touch(key)
    this.seedOptions(key)
    const config = this.keyConfig(key) as JObject
    const options = getField(config, 'options')
    if (options !== undefined) {
      if (options.kind !== 'array') unreadable(`base ${JSON.stringify(this.path)}: ${JSON.stringify(key)}: "options" não é uma lista`)
      return
    }
    this.prepare()
    config.entries.push(['options', { kind: 'array', items: optionSeed(this.snap.config, key, used).map(optionJ) }])
    this.changed = true
  }

  // As `options` declaradas da chave; sem elas (ou não sendo lista) é 503: `fillOptions` vem antes.
  private optionItems(key: string): JValue[] {
    const config = this.keyConfig(key)
    const options = isObject(config) ? getField(config, 'options') : undefined
    if (options?.kind !== 'array') unreadable(`base ${JSON.stringify(this.path)}: ${JSON.stringify(key)} não tem "options"`)
    return options.items
  }

  // Troca o conteúdo da lista quando ele muda.
  private replaceItems(items: JValue[], next: JValue[]): void {
    if (next.length === items.length && next.every((v, i) => v === items[i])) return
    this.prepare()
    items.splice(0, items.length, ...next)
    this.changed = true
  }

  renameOption(key: string, from: string, to: string, color: ChipColor, resumed = false): void {
    const items = this.optionItems(key)
    const f = nfc(from.trim())
    const t = nfc(to.trim())
    if (!isValidOptionName(t) || f === t) return
    const first = items.find((o) => optionName(o) === f)
    if (items.some((o) => optionName(o) === t)) {
      // Já renomeada por uma tentativa anterior da mesma operação: fica como está.
      if (resumed && !first) return
      // Duas opções nunca se fundem: o motor recusa antes (`exists`), e isto é a rede de segurança.
      throw new PropertyError(422, OPTION_EXISTS)
    }
    if (!first) {
      this.replaceItems(items, [...items, optionJ({ name: t, color })])
      return
    }
    this.replaceItems(items, items.filter((o) => o === first || optionName(o) !== f))
    this.prepare()
    const obj = first as JObject
    setField(obj, 'name', jString(t))
    const now = getField(obj, 'color')
    if (!(now?.kind === 'string' && isChipColor(now.value))) {
      // Sem cor válida, o `custom` não valia (só conta ao lado de uma cor): não passa a valer agora.
      setField(obj, 'color', jString(color))
      dropField(obj, 'custom')
    }
    this.changed = true
  }

  removeOption(key: string, name: string): void {
    const items = this.optionItems(key)
    const n = nfc(name.trim())
    this.replaceItems(items, items.filter((o) => optionName(o) !== n))
  }

  orderOptions(key: string, names: readonly string[]): void {
    const items = this.optionItems(key)
    const wanted = [...new Set(names.map((n) => nfc(n.trim())))].filter(isValidOptionName)
    const pool = [...items]
    const next: JValue[] = []
    for (const n of wanted) {
      const at = pool.findIndex((o) => optionName(o) === n)
      next.push(at >= 0 ? pool.splice(at, 1)[0] : optionJ({ name: n }))
    }
    this.replaceItems(items, [...next, ...pool])
  }

  colorOption(key: string, name: string, color: ChipColor): void {
    const items = this.optionItems(key)
    const n = nfc(name.trim())
    if (!isValidOptionName(n)) return
    const item = items.find((o) => optionName(o) === n)
    if (!item) {
      this.replaceItems(items, [...items, optionJ({ name: n, color })])
      return
    }
    const obj = item as JObject
    const now = getField(obj, 'color')
    if (now?.kind === 'string' && now.value === color && getField(obj, 'custom') === undefined) return
    this.prepare()
    setField(obj, 'color', jString(color))
    dropField(obj, 'custom')
    this.changed = true
  }

  customColorOption(key: string, name: string, custom: CustomColor): void {
    const valid = validCustom(custom)
    if (!valid) throw new PropertyError(400, CUSTOM_COLOR_INVALID)
    const items = this.optionItems(key)
    const n = nfc(name.trim())
    if (!isValidOptionName(n)) return
    const color = nearestChipColor(valid.hex)
    const customJ = jObject([['hex', jString(valid.hex)], ['opacity', { kind: 'raw', text: String(valid.opacity) }]])
    const item = items.find((o) => optionName(o) === n)
    if (!item) {
      this.replaceItems(items, [...items, jObject([['name', jString(n)], ['color', jString(color)], ['custom', customJ]])])
      return
    }
    const obj = item as JObject
    const nowColor = getField(obj, 'color')
    const nowCustom = getField(obj, 'custom')
    const nowHex = isObject(nowCustom) ? getField(nowCustom, 'hex') : undefined
    const nowOpacity = isObject(nowCustom) ? getField(nowCustom, 'opacity') : undefined
    if (
      nowColor?.kind === 'string' && nowColor.value === color &&
      nowHex?.kind === 'string' && nowHex.value === valid.hex &&
      nowOpacity?.kind === 'raw' && Number(nowOpacity.text) === valid.opacity
    ) return
    this.prepare()
    setField(obj, 'color', jString(color))
    // Um custom que já existe muda só no hex e na opacidade: um campo que outra ferramenta pôs
    // nele fica, como em todo o arquivo.
    if (isObject(nowCustom)) {
      setField(nowCustom, 'hex', jString(valid.hex))
      setField(nowCustom, 'opacity', { kind: 'raw', text: String(valid.opacity) })
    } else {
      setField(obj, 'custom', customJ)
    }
    this.changed = true
  }

  appendToOrder(key: string): void {
    this.touch(key)
    if (this.orderIndex(key) >= 0) return
    const items = this.orderItems()
    // `order` ausente, vazia (como o build a lê: sem item de texto) ou que não é lista: não se
    // toca. Numa `order` vazia a chave apareceria primeiro na tela, e não no fim, onde a nota a põe.
    if (!items || !items.some((v) => v.kind === 'string')) return
    this.prepare()
    items.push(jString(key))
    this.changed = true
  }

  setOrder(keys: readonly string[]): void {
    const wanted: string[] = []
    for (const k of keys) if (!wanted.some((w) => foldKey(w) === foldKey(k))) wanted.push(k)
    const field = isObject(this.entry) ? getField(this.entry, 'order') : undefined
    if (field !== undefined && field.kind !== 'array') {
      unreadable(`base ${JSON.stringify(this.path)}: "order" não é uma lista`)
    }
    const old = field?.kind === 'array' ? field.items : []
    // Os itens que não vieram, presos ao último item que veio antes deles.
    const came = (v: JValue) => v.kind === 'string' && wanted.some((w) => foldKey(w) === foldKey(v.value))
    const head: JValue[] = []
    const after = new Map<string, JValue[]>()
    let anchor: string | null = null
    for (const v of old) {
      if (came(v)) anchor = foldKey((v as { value: string }).value)
      else if (anchor === null) head.push(v)
      else after.set(anchor, [...(after.get(anchor) ?? []), v])
    }
    const next: JValue[] = [...head]
    for (const k of wanted) {
      // O item velho de mesma grafia fica (com o texto cru dele).
      next.push(old.find((v) => v.kind === 'string' && v.value === k) ?? jString(k))
      next.push(...(after.get(foldKey(k)) ?? []))
    }
    const same = next.length === old.length && next.every((v, i) => v === old[i])
    if (same && (field !== undefined || next.length === 0)) return
    this.prepare()
    const entry = this.entry as JObject
    const at = entry.entries.findIndex(([k]) => k === 'order')
    const value: JValue = { kind: 'array', items: next }
    if (at < 0) entry.entries.push(['order', value])
    else entry.entries[at][1] = value
    this.changed = true
  }

  relink(entry?: string): void {
    if (entry === undefined || entry === this.entryKey) {
      if (this.entryKey === undefined || this.entryKey === this.path) return
      this.prepare()
      this.changed = true
      return
    }
    const bases = getField(this.root, 'bases')
    const target = isObject(bases) ? getField(bases, entry) : undefined
    if (!isObject(target)) throw new PropertyError(404, 'A entrada não existe no .vaultwright')
    if (this.entryKey === this.path) throw new PropertyError(409, 'A base já tem entrada própria')
    const candidates = (bases as JObject).entries.filter(([, v]) => isObject(v)).map(([k]) => k)
    if (!orphanEntries(candidates, this.allBases).includes(entry)) {
      throw new PropertyError(409, 'A entrada pertence a outra base')
    }
    // A entrada que casava por caixa ou nome (se havia) fica onde está, para quem a quiser.
    this.entryKey = entry
    this.entry = target
    this.prepare()
    this.changed = true
  }

  serialize(): string {
    return serializeLike(this.snap, this.root)
  }
}

// A última gravação deste processo no `.vaultwright/properties.json` de cada vault (pela pasta do
// vault): o momento logo depois dela, o sha1 e o mtime do que se gravou. Fica em `globalThis`,
// como o estado do build, porque o Turbopack roda páginas e rotas em runtimes separados.
interface OwnWrite {
  at: number
  version: string
  mtimeMs: number
}

function ownWrites(): Map<string, OwnWrite> {
  const g = globalThis as unknown as Record<symbol, Map<string, OwnWrite> | undefined>
  const key = Symbol.for('vault-viewer.vaultwright-writes')
  return (g[key] ??= new Map())
}

/** Quem grava o arquivo sem o `updateVaultwright` (o desfazer) conta aqui o que gravou. */
export function recordWrite(vaultPath: string, abs: string, bytes: Buffer): void {
  try {
    const { mtimeMs } = fs.statSync(abs)
    ownWrites().set(path.resolve(vaultPath), { at: Date.now(), version: sha1(bytes), mtimeMs })
  } catch {
    // Sem o mtime não há como saber depois se o arquivo é o que se gravou: fica sem registro.
  }
}

/**
 * O momento da última gravação deste processo no `.vaultwright/properties.json` do vault, quando
 * o arquivo ainda é o que ela gravou (os mesmos bytes e o mesmo mtime); null quando não houve
 * gravação neste processo, ou o arquivo mudou ou sumiu depois dela. Um build que começou depois
 * desse momento leu a configuração atual.
 */
export function ownWriteAt(vaultPath: string): number | null {
  const write = ownWrites().get(path.resolve(vaultPath))
  if (!write) return null
  try {
    const abs = path.join(vaultPath, DIR, FILE)
    if (fs.statSync(abs).mtimeMs !== write.mtimeMs) return null
    return sha1(fs.readFileSync(abs)) === write.version ? write.at : null
  } catch {
    return null
  }
}

/**
 * Muda a entrada da base `basePath` no `.vaultwright/properties.json` do vault. `mutate` recebe
 * a entrada (`MutableBase`) e pode ser chamado mais de uma vez: se o arquivo mudar entre a
 * leitura e a troca, a tentativa recomeça do zero (até `MAX_VAULTWRIGHT_ATTEMPTS`; depois,
 * 409). `expectedVersion`, quando vem, é a versão que o cliente viu: outra é 409. Sem mudança
 * nenhuma, nada se grava e volta a versão atual. Arquivo ausente: cria `.vaultwright/` e o
 * arquivo. `diskBases`, quando vem, substitui as bases do último build no casamento da entrada.
 * `onReplace` recebe os bytes trocados (null = arquivo ausente) e os gravados.
 * Só dentro do `withVaultLock` do vault.
 */
export async function updateVaultwright(
  vault: VaultConfig,
  basePath: string,
  mutate: (base: MutableBase) => void,
  expectedVersion?: string,
  diskBases?: readonly string[],
  onReplace?: (before: Buffer | null, after: Buffer) => void,
): Promise<{ version: string }> {
  const abs = path.join(vault.path, DIR, FILE)
  // As bases do último build, que é o que o build usa para casar as entradas; uma operação de
  // estrutura passa as do disco (`diskBases`), que ela acabou de ler.
  const known = diskBases ? [...diskBases] : getBases(vault.slug).map(b => b.path)
  const allBases = known.includes(basePath) ? known : [...known, basePath]

  for (let attempt = 0; attempt < MAX_VAULTWRIGHT_ATTEMPTS; attempt++) {
    await checkPlainPaths(vault.path)
    const snap = await readSnapshot(vault.path)
    const version = snap.bytes ? sha1(snap.bytes) : ''
    if (expectedVersion !== undefined && expectedVersion !== version) {
      throw new PropertyError(409, 'A configuração de propriedades mudou desde que foi aberta')
    }

    const draft = new Draft(snap, basePath, allBases)
    mutate(draft)
    if (!draft.changed) return { version }
    const bytes = Buffer.from(draft.serialize(), 'utf8')
    // Rede de segurança: o que se grava tem de ser uma v2 que o build lê.
    if (parseSnapshot(bytes)?.config?.version !== 2) {
      throw new PropertyError(422, WRITE_NOT_VERIFIED)
    }

    if (snap.bytes === null) {
      try {
        await fsp.mkdir(path.join(vault.path, DIR))
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') throw e
      }
      await checkPlainPaths(vault.path)
      // Outro escritor criou o arquivo no meio: recomeça e passa a ler o dele.
      if (!(await writeNewFile(abs, bytes))) continue
    } else if (!(await replaceFileIfUnchanged(abs, bytes, snap.bytes, () => vaultwrightHooks.beforeCommit(abs)))) {
      continue
    }
    recordWrite(vault.path, abs, bytes)
    onReplace?.(snap.bytes, bytes)
    return { version: sha1(bytes) }
  }
  throw new PropertyError(409, CONFIG_CHANGED)
}
