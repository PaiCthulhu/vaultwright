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
import { isValidOptionName, matchBaseEntry } from '@/builder/vaultwright'
import type { ChipColor } from '@/lib/property-color'
import { findKey, nfc } from '@/lib/nfc'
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
   * Acrescenta a opção no fim das `options` da chave, sem cor, com o nome aparado e em NFC.
   * Não faz nada (e devolve `false`) quando a base não declara `options` para a chave, quando o
   * nome já está lá (em NFC) ou não é um nome válido de opção.
   */
  appendOption(key: string, name: string): boolean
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
type JValue =
  | { kind: 'object'; entries: JEntry[] }
  | { kind: 'array'; items: JValue[] }
  | { kind: 'string'; value: string; raw?: string }
  | { kind: 'raw'; text: string }
type JObject = Extract<JValue, { kind: 'object' }>
// Um par de objeto: a chave, o valor e, quando veio do arquivo, o texto cru da chave.
type JEntry = [key: string, value: JValue, raw?: string]

const jObject = (entries: JEntry[] = []): JObject => ({ kind: 'object', entries })
const jString = (value: string): JValue => ({ kind: 'string', value })
const isObject = (v: JValue | undefined): v is JObject => v?.kind === 'object'
const keysOf = (o: JObject): string[] => o.entries.map(([k]) => k)
const getField = (o: JObject, key: string): JValue | undefined => o.entries.find(([k]) => k === key)?.[1]

class Malformed extends Error {}

// Aninhamento máximo que o parser aceita (a recursão é por nível).
const MAX_DEPTH = 1000
const NUMBER_RE = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y

// JSON estrito (RFC 8259). Chave repetida num objeto é erro: o `JSON.parse` do build ficaria
// com a última, e regravar perderia a outra.
function parseOrdered(text: string): JValue {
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
function serialize(v: JValue, indent: string, eol: string, level = 0): string {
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
function layoutOf(text: string): { indent: string; eol: string; finalEol: boolean } {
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
const decodeUtf8 = (b: Buffer): string => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)
const BOM = '\uFEFF'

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

function unreadable(reason: string): never {
  console.warn(`${REL}: ${reason}; gravação recusada`)
  throw new PropertyError(503, CONFIG_UNREADABLE)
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
      unreadable(`não foi possível ler (${codeOf(e) || 'erro sem código'})`)
    }
    const snap = parseSnapshot(bytes!)
    if (snap) return snap
  }
  return unreadable('JSON inválido, chave repetida, versão ou formato inesperado')
}

/**
 * O `.vaultwright/properties.json` do vault como v2 (`version` 2, `properties` e `bases`
 * sempre objetos) e a versão do arquivo, o sha1 dos bytes (`''` quando ele não existe).
 * Malformado ou ilegível é `PropertyError` 503.
 */
export async function readVaultwright(vaultPath: string): Promise<{ file: VaultwrightFile; version: string }> {
  const snap = await readSnapshot(vaultPath)
  if (!snap.bytes) return { file: { version: 2, properties: {}, bases: {} }, version: '' }
  const raw = JSON.parse(snap.text) as Record<string, unknown>
  const record = (x: unknown): Record<string, unknown> =>
    typeof x === 'object' && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {}
  return {
    file: { ...raw, version: 2, properties: record(raw.properties), bases: record(raw.bases) },
    version: sha1(snap.bytes),
  }
}

// ─── Gravação ─────────────────────────────────────────────────────────────────

async function lstatOrNull(p: string) {
  try {
    return await fsp.lstat(p)
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    return unreadable(`não foi possível conferir (${codeOf(e) || 'erro sem código'})`)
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
  const colors = lookupIn(config.colors, key) ?? new Map<string, ChipColor>()
  const colorOf = (name: string): ChipColor | undefined =>
    colors.get(name) ?? [...colors].find(([n]) => nfc(n) === nfc(name))?.[1]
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
    allBases: readonly string[],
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

  appendOption(key: string, name: string): boolean {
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
    options.items.push(jObject([['name', jString(n)]]))
    this.changed = true
    return true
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
 * arquivo. Só dentro do `withVaultLock` do vault.
 */
export async function updateVaultwright(
  vault: VaultConfig,
  basePath: string,
  mutate: (base: MutableBase) => void,
  expectedVersion?: string,
): Promise<{ version: string }> {
  const abs = path.join(vault.path, DIR, FILE)
  // As bases do último build, que é o que o build usa para casar as entradas.
  const known = getBases(vault.slug).map(b => b.path)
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
