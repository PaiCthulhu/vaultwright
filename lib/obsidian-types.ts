// Gravação do `.obsidian/types.json` do vault pelo app. O arquivo é do próprio Obsidian
// (`{ "types": { "<chave>": "<tipo>" } }`, com outros campos possíveis), então segue as regras
// do `lib/vaultwright-store.ts`, de quem reaproveita o parser de JSON com ordem e o leiaute:
//   - leitura estrita: UTF-8 válido, JSON sem chave repetida, topo objeto e `types` objeto (ou
//     ausente); o que não passa é relido uma vez depois de `MALFORMED_REREAD_MS` e, se
//     continuar, recusa a gravação (503);
//   - só a entrada tocada muda: o resto (campos desconhecidos, ordem, texto cru de chaves e
//     valores) volta como estava, no leiaute do `JSON.stringify` com o recuo, a quebra de linha
//     e a quebra final do original; um BOM no começo volta;
//   - a troca é atômica e conferida contra os bytes lidos (`replaceFileIfUnchanged`); se outro
//     escritor mudou o arquivo no meio, a tentativa recomeça sobre o dele;
//   - nada se grava quando a mudança não muda nada.
// Quem chama já está dentro do `withVaultLock` do vault (que não é reentrante).
import fsp from 'fs/promises'
import path from 'path'
import { setTimeout as sleep } from 'timers/promises'
import type { PropertyType } from '@/builder/types'
import { PROPERTY_TYPES, parseObsidianTypes } from '@/builder/property-types'
import { findKey } from '@/lib/nfc'
import { CONFIG_UNREADABLE, PropertyError, WRITE_NOT_VERIFIED } from '@/lib/property-messages'
import { codeOf, overLocks, replaceFileIfUnchanged, writeNewFile } from '@/lib/vault-write'
import {
  BOM,
  MALFORMED_REREAD_MS,
  MAX_VAULTWRIGHT_ATTEMPTS,
  decodeUtf8,
  getField,
  isObject,
  jObject,
  jString,
  parseOrdered,
  serializeLike,
  type JEntry,
  type JObject,
  type JValue,
} from '@/lib/vaultwright-store'

// A gravação que perdeu a corrida com outro escritor (409): o motor a reconhece pelo texto.
export const TYPES_CHANGED = 'O .obsidian/types.json mudou enquanto era gravado'

const DIR = '.obsidian'
const FILE = 'types.json'
const REL = `${DIR}/${FILE}`

export interface MutableTypes {
  /** O tipo declarado da chave (exata, depois `findKey`), ou undefined. */
  get(key: string): PropertyType | undefined
  /** Declara o tipo: a entrada que casa (exata, depois findKey) troca o valor no lugar, mantendo a grafia; sem entrada, acrescenta no fim de `types`. */
  set(key: string, type: PropertyType): void
  /** Tira a entrada que casa (exata, depois findKey). Sem entrada, nada. */
  remove(key: string): void
}

// Gancho para os testes: roda com o temporário já gravado, logo antes de conferir os bytes
// (simula outro escritor).
export const obsidianTypesHooks: { beforeCommit: (file: string) => void | Promise<void> } = {
  beforeCommit: () => {},
}

const isPropertyType = (x: string): x is PropertyType => (PROPERTY_TYPES as readonly string[]).includes(x)

// ─── Leitura ──────────────────────────────────────────────────────────────────

interface Snapshot {
  // `null` = arquivo ausente.
  bytes: Buffer | null
  // O texto sem o BOM; `bom` diz se ele estava lá.
  text: string
  bom: boolean
  tree: JObject | null
}

// O arquivo interpretado, ou o motivo de não se ler. `types` ausente passa (é criado na
// primeira mudança); presente, tem de ser um objeto que o `parseObsidianTypes` do build lê.
export function parseSnapshot(bytes: Buffer): Snapshot | string {
  let decoded: string
  try {
    decoded = decodeUtf8(bytes)
  } catch {
    return 'não é UTF-8 válido'
  }
  const bom = decoded.startsWith(BOM)
  const text = bom ? decoded.slice(1) : decoded
  let tree: JValue
  try {
    tree = parseOrdered(text)
  } catch {
    return 'JSON inválido ou chave repetida'
  }
  if (!isObject(tree)) return 'o topo não é um objeto'
  const types = getField(tree, 'types')
  if (types !== undefined && (!isObject(types) || parseObsidianTypes(text) === null)) return '"types" não é um objeto'
  return { bytes, text, bom, tree }
}

function unreadable(reason: string, cause?: unknown): never {
  console.warn(`${REL}: ${reason}; gravação recusada`)
  throw new PropertyError(503, CONFIG_UNREADABLE, {}, { cause })
}

// O arquivo lido e interpretado. Malformado ou ilegível (fora a ausência) é relido uma vez
// depois de `MALFORMED_REREAD_MS` e, se continuar, é 503.
async function readSnapshot(file: string): Promise<Snapshot> {
  let reason = ''
  let cause: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(MALFORMED_REREAD_MS)
    let bytes: Buffer
    try {
      bytes = await overLocks(() => fsp.readFile(file))
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return { bytes: null, text: '', bom: false, tree: null }
      reason = `não foi possível ler (${codeOf(e) || 'erro sem código'})`
      cause = e
      continue
    }
    const snap = parseSnapshot(bytes)
    if (typeof snap !== 'string') return snap
    reason = snap
    cause = undefined
  }
  return unreadable(reason, cause)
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

// A árvore sem o texto cru: duas árvores com o mesmo conteúdo, na mesma ordem, dão o mesmo
// texto. Serve para saber se a mudança mudou algo de verdade.
function canonical(v: JValue): string {
  switch (v.kind) {
    case 'raw':
      return v.text
    case 'string':
      return JSON.stringify(v.value)
    case 'array':
      return `[${v.items.map(canonical).join(',')}]`
    case 'object':
      return `{${v.entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`
  }
}

// A entrada de `entries` que casa com `key`: a exata, depois `findKey` (NFC, sem caixa).
function matchEntry(entries: JEntry[], key: string): JEntry | undefined {
  const name = findKey(entries.map(([k]) => k), key)
  return name === undefined ? undefined : entries.find(([k]) => k === name)
}

// A mudança de uma tentativa, sobre a árvore lida.
class Draft implements MutableTypes {
  private readonly root: JObject
  private readonly before: string
  // `types` não existia e foi criado por esta mudança.
  private createdTypes = false

  constructor(private readonly snap: Snapshot) {
    this.root = snap.tree ?? jObject()
    this.before = canonical(this.root)
  }

  private types(): JObject | undefined {
    const types = getField(this.root, 'types')
    if (types === undefined) return undefined
    // O parse já recusou um `types` que não é objeto; isto só protege a árvore.
    if (!isObject(types)) return unreadable('"types" não é um objeto')
    return types
  }

  // As entradas que o build lê (valor texto e tipo conhecido), na ordem do arquivo: é entre
  // elas que o `lookupPropertyType` do build procura, então `get` e `remove` também.
  private validEntries(): JEntry[] {
    return (this.types()?.entries ?? []).filter(([, v]) => v.kind === 'string' && isPropertyType(v.value))
  }

  get(key: string): PropertyType | undefined {
    const entry = matchEntry(this.validEntries(), key)
    return entry && entry[1].kind === 'string' ? (entry[1].value as PropertyType) : undefined
  }

  // Casa entre todas as entradas, as de tipo desconhecido também: trocar a que casa primeiro
  // (exata, NFC, sem caixa) garante que o build passe a achar o tipo novo por essa mesma
  // chave, sem criar outra grafia ao lado.
  set(key: string, type: PropertyType): void {
    if (!isPropertyType(type)) throw new Error(`Tipo de propriedade desconhecido: ${JSON.stringify(type)}`)
    let types = this.types()
    const entry = types && matchEntry(types.entries, key)
    if (entry) {
      if (entry[1].kind === 'string' && entry[1].value === type) return
      entry[1] = jString(type)
      return
    }
    if (!types) {
      types = jObject()
      this.root.entries.push(['types', types])
      this.createdTypes = true
    }
    types.entries.push([key, jString(type)])
  }

  remove(key: string): void {
    const types = this.types()
    const entry = matchEntry(this.validEntries(), key)
    if (!types || !entry) return
    types.entries.splice(types.entries.indexOf(entry), 1)
  }

  // Mudou algo de verdade? Um `types` criado aqui e que terminou vazio sai antes.
  changed(): boolean {
    if (this.createdTypes && this.types()?.entries.length === 0) {
      this.root.entries = this.root.entries.filter(([k]) => k !== 'types')
      this.createdTypes = false
    }
    return canonical(this.root) !== this.before
  }

  serialize(): string {
    return serializeLike(this.snap, this.root)
  }
}

/**
 * Muda o `.obsidian/types.json` do vault. `mutate` recebe os tipos (`MutableTypes`) e pode ser
 * chamado mais de uma vez: se o arquivo mudar entre a leitura e a troca, a tentativa recomeça
 * do zero (até `MAX_VAULTWRIGHT_ATTEMPTS`; depois, 409). Devolve true quando gravou; sem
 * mudança de verdade, nada se grava e volta false. Arquivo ausente: cria `.obsidian/` e o
 * arquivo. Malformado ou ilegível é `PropertyError` 503. Quem chama já está no `withVaultLock`.
 * `onReplace` recebe os bytes trocados (null = arquivo ausente) e os gravados.
 */
export async function updateObsidianTypes(
  vaultPath: string,
  mutate: (t: MutableTypes) => void,
  onReplace?: (before: Buffer | null, after: Buffer) => void,
): Promise<boolean> {
  const abs = path.join(vaultPath, DIR, FILE)

  for (let attempt = 0; attempt < MAX_VAULTWRIGHT_ATTEMPTS; attempt++) {
    await checkPlainPaths(vaultPath)
    const snap = await readSnapshot(abs)

    const draft = new Draft(snap)
    mutate(draft)
    if (!draft.changed()) return false
    const text = draft.serialize()
    const bytes = Buffer.from(text, 'utf8')
    // Rede de segurança: o que se grava tem de ser um types.json que o build lê.
    const check = parseSnapshot(bytes)
    if (typeof check === 'string' || parseObsidianTypes(check.text) === null) {
      throw new PropertyError(422, WRITE_NOT_VERIFIED)
    }

    if (snap.bytes === null) {
      try {
        await fsp.mkdir(path.join(vaultPath, DIR))
      } catch (e) {
        if (codeOf(e) !== 'EEXIST') throw e
      }
      await checkPlainPaths(vaultPath)
      // Outro escritor criou o arquivo no meio: recomeça e passa a ler o dele.
      if (!(await writeNewFile(abs, bytes))) continue
    } else if (!(await replaceFileIfUnchanged(abs, bytes, snap.bytes, () => obsidianTypesHooks.beforeCommit(abs)))) {
      continue
    }
    onReplace?.(snap.bytes, bytes)
    return true
  }
  throw new PropertyError(409, TYPES_CHANGED)
}
