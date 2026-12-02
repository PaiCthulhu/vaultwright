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
import fsp from 'fs/promises'
import path from 'path'
import { setTimeout as sleep } from 'timers/promises'
import type { VaultConfig } from '@/types'
import { parseVaultwrightProperties, type VaultwrightConfig } from '@/builder/property-types'
import { isValidOptionName, matchBaseEntry, orphanEntries, type PropertyFormat, type Visibility } from '@/builder/vaultwright'
import type { ChipColor } from '@/lib/property-color'
import { findKey, foldKey, nfc } from '@/lib/nfc'
import { CONFIG_UNREADABLE, PropertyError } from '@/lib/property-messages'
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
  /** Toca a chave e declara o `format` dela. */
  setFormat(key: string, format: PropertyFormat): void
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

function parseSnapshot(bytes: Buffer): Snapshot | null {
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
function generalOptions(config: VaultwrightConfig | null, key: string): JValue[] | undefined {
  const select = config && lookupIn(config.select, key)
  if (!select) return undefined
  const colors = generalColors(config, key)
  const colorOf = (name: string): ChipColor | undefined => colorIn(colors, name)
  const seen = new Set<string>()
  const out: JValue[] = []
  const add = (name: string, color: ChipColor | undefined) => {
    const n = nfc(name)
    if (seen.has(n)) return
    seen.add(n)
    out.push(jObject([['name', jString(n)], ...(color ? [['color', jString(color)] as [string, JValue]] : [])]))
  }
  for (const name of select) add(name, colorOf(name))
  for (const [name, color] of colors) add(name, color)
  return out
}

// As cores gerais (`colors`) da chave, e a de um nome (exata, depois NFC).
function generalColors(config: VaultwrightConfig | null, key: string): Map<string, ChipColor> {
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
    const field = config.entries.find(([k]) => k === 'format')
    if (field?.[1].kind === 'string' && field[1].value === format) return
    this.prepare()
    if (field) field[1] = jString(format)
    else config.entries.push(['format', jString(format)])
    this.changed = true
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
    const layout = this.snap.bytes ? layoutOf(this.snap.text) : { indent: '  ', eol: '\n', finalEol: true }
    return (this.snap.bom ? BOM : '') + serialize(this.root, layout.indent, layout.eol) + (layout.finalEol ? layout.eol : '')
  }
}

/**
 * Muda a entrada da base `basePath` no `.vaultwright/properties.json` do vault. `mutate` recebe
 * a entrada (`MutableBase`) e pode ser chamado mais de uma vez: se o arquivo mudar entre a
 * leitura e a troca, a tentativa recomeça do zero (até `MAX_VAULTWRIGHT_ATTEMPTS`; depois,
 * 409). `expectedVersion`, quando vem, é a versão que o cliente viu: outra é 409. Sem mudança
 * nenhuma, nada se grava e volta a versão atual. Arquivo ausente: cria `.vaultwright/` e o
 * arquivo. `diskBases`, quando vem, substitui as bases do último build no casamento da entrada.
 * Só dentro do `withVaultLock` do vault.
 */
export async function updateVaultwright(
  vault: VaultConfig,
  basePath: string,
  mutate: (base: MutableBase) => void,
  expectedVersion?: string,
  diskBases?: readonly string[],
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
      throw new PropertyError(422, 'A gravação foi cancelada: o resultado não conferiu')
    }

    if (snap.bytes === null) {
      try {
        await fsp.mkdir(path.join(vault.path, DIR))
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') throw e
      }
      await checkPlainPaths(vault.path)
      // Outro escritor criou o arquivo no meio: recomeça e passa a ler o dele.
      if (await writeNewFile(abs, bytes)) return { version: sha1(bytes) }
      continue
    }
    if (await replaceFileIfUnchanged(abs, bytes, snap.bytes, () => vaultwrightHooks.beforeCommit(abs))) {
      return { version: sha1(bytes) }
    }
  }
  throw new PropertyError(409, 'A configuração de propriedades mudou enquanto era gravada')
}
