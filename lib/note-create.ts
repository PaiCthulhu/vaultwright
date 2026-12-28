// Criação das notas que uma relação cita, no mesmo pedido que grava o valor (`lib/property-store.ts`).
// Em dois passos: `planNotes` confere tudo e monta o conteúdo sem tocar no disco; `writePlanned` grava, e
// devolve como desfazer se o valor não for gravado. Quem chama já está na fila do vault.
//
// O que este módulo garante:
//   - a pasta é um dos lugares do alvo, refeitos do disco a cada pedido: o que o cliente manda só escolhe
//     entre eles, na grafia que a pasta tem no disco;
//   - a nota nova é visível para o build, não está em `_comments/`, não é comentário nem aba, e o filtro
//     da base alvo, avaliado sobre o texto que vai ser gravado, a aceita ou só espera as chaves de `ask`;
//   - nada se grava por cima de outro arquivo, nem de um que só difere na caixa ou na forma Unicode;
//   - a pasta de destino não passa por link nem junção, conferida antes e depois da gravação;
//   - o desfazer só apaga o que este pedido criou e ninguém mudou, e diz o que ficou.
import fs, { type BigIntStats } from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import type { VaultConfig } from '@/types'
import { evalBaseFilter, type BaseNote } from '@/builder/base-filter'
import { parsedFilterOf, resolveBases } from '@/builder/bases'
import { LinkResolver } from '@/builder/link-resolver'
import { isCommentNote, isInCommentsFolder, noteFamilyFields } from '@/builder/note-family'
import { linkOf } from '@/builder/note-link'
import { valueCitesImage } from '@/builder/plugins/properties'
import { LIST_PROPERTY_TYPES, inferPropertyType, lookupPropertyType, type PropertyConfig } from '@/builder/property-types'
import { canHoldNewNote, diskPlaces, isWaitingNote, type FillValue, type PlaceFolders, type PlaceTarget, type RelationPlace } from '@/builder/relation-places'
import { isScannedPath, scanBases, scanCanvases, scanVault, type ScannedFile } from '@/builder/scanner'
import { vaultFolders } from '@/builder/vault-folders'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { baseView, isBaseTarget, matchBasePath } from '@/builder/vaultwright'
import { expectedValue, formatLines, readFrontmatterData, sameYamlValue, yamlString, type EditNext } from '@/lib/frontmatter-edit'
import { formatKey } from '@/lib/frontmatter-structure'
import { captured, tryHistory } from '@/lib/history-capture'
import type { VersionMeta } from '@/lib/history-store'
import { findKey, foldKey, nfc, sameKey } from '@/lib/nfc'
import { isValidNoteName } from '@/lib/note-name'
import { safePagePath, scannedVaultFile } from '@/lib/pending-page'
import { PropertyError, WRITE_NOT_VERIFIED } from '@/lib/property-messages'
import { notesInFolder } from '@/lib/relation-target'
import { listedNotes, toBaseNote, vaultNotes, type VaultNote } from '@/lib/vault-notes'
import { NotPlainDir, codeOf, ensureVaultDir, markWrote, overLocks, removeFileIfUnchanged, writeNewFile } from '@/lib/vault-write'
import { wikilinkTarget } from '@/lib/wikilink-label'

/** O item do valor (`[[X]]`) cuja nota deve nascer, e em que pasta (`/` é a raiz). */
export interface NoteRequest {
  item: string
  folder: string
}

export interface PlannedNote {
  /** O caminho da nota no vault, sem `.md`. */
  path: string
  /** O link que toma o lugar de `item` no valor. */
  link: string
  item: string
  content: Buffer
}

// Cada pedido refaz os lugares do alvo com o nome dele. A frente do build comporta estas e a nota editada
// (`MAX_FIRST`, lib/rebuild.ts).
export const MAX_CREATE = 20

// Gancho para os testes: roda logo antes de cada nota ser gravada.
export const noteHooks: { beforeWrite: (path: string) => void | Promise<void> } = { beforeWrite: () => {} }

// `item` diz de qual nota do pedido é a recusa, quando é de uma só.
const refusal = (status: number, message: string, code: string, item?: string): PropertyError =>
  new PropertyError(status, message, { code, ...(item === undefined ? {} : { item }) })
const invalid = (message: string, item?: string): PropertyError => refusal(400, message, 'create-invalid', item)
const noPlace = (item?: string, message = 'A nota não pode ser criada nesta pasta'): PropertyError =>
  refusal(409, message, 'create-place', item)
const exists = (item: string): PropertyError => refusal(409, 'Já existe uma nota com esse nome', 'create-exists', item)

/** As recusas do pedido que a permissão, o valor e a chave decidem, para quem grava a propriedade. */
export const createRefusals = {
  disabled: () => new PropertyError(403, 'Este vault não permite criar notas', { code: 'create-disabled' }),
  malformed: () => invalid('create inválido'),
  notRelation: () => invalid('A propriedade não é uma relação'),
  notInValue: (item?: string) => invalid('A nota a criar não está no valor', item),
  linked: (item: string) => invalid('O link já leva a uma nota', item),
}

// ─── Leitura do alvo ──────────────────────────────────────────────────────────

const nameOf = (p: string): string => p.slice(p.lastIndexOf('/') + 1)
const folderOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '/')
const joinPath = (folder: string, name: string): string => (folder === '/' ? name : `${folder}/${name}`)

/** O alvo da relação como está no disco agora. */
interface Target {
  /** O que `diskPlaces` abre em lugares, com o nome de cada nota. */
  source: PlaceTarget
  /** Os caminhos das notas que a relação já oferece. */
  candidates: readonly string[]
  order: readonly string[]
  /** Alguma nota do alvo guarda a chave como lista? */
  isList(key: string): boolean
  /** A nota pronta entra no alvo, já ou quando as chaves de `ask` do lugar forem preenchidas? */
  accepts(note: BaseNote, place: RelationPlace): boolean
}

async function readTarget(
  vault: VaultConfig, ig: VaultIgnore, folders: PlaceFolders, config: PropertyConfig, target: string, files: readonly ScannedFile[],
): Promise<Target> {
  if (!isBaseTarget(target)) {
    const source = { folder: target }
    const [place] = diskPlaces(source, folders).places
    if (!place) throw noPlace(undefined, 'A pasta da relação não foi encontrada')
    return {
      source,
      candidates: notesInFolder(files.map(f => f.relativePath), place.folder),
      order: [],
      isList: () => false,
      accepts: () => true,
    }
  }
  const bases = scanBases(vault.path, ig).filter(b => !isInCommentsFolder(b.relativePath))
  const allBases = bases.map(b => b.relativePath)
  const basePath = matchBasePath(target, allBases)
  const file = bases.find(b => b.relativePath === basePath)
  if (basePath === undefined || !file) throw noPlace(undefined, 'A base da relação não foi encontrada')
  const text = await overLocks(() => fsp.readFile(file.absolutePath, 'utf8'))
  const parsed = parsedFilterOf(text)
  const read: VaultNote[] = []
  for await (const n of vaultNotes(vault.path, ig)) read.push(n)
  const { listed } = listedNotes(read)
  const [group] = resolveBases([{ path: basePath, text }], listed).groups
  if (!parsed.ok || !group.supported) throw noPlace(undefined, 'A base da relação não é suportada')
  const members = new Set(group.notes)
  const notes = listed.filter(n => members.has(n.path))
  return {
    source: { filter: parsed.filter, basePath, group: notes, typeOf: key => lookupPropertyType(config, key) },
    candidates: group.notes,
    order: baseView(config, basePath, allBases).order,
    isList: key => notes.some(n => {
      const own = findKey(Object.keys(n.frontmatter), key)
      return own !== undefined && Array.isArray(n.frontmatter[own])
    }),
    accepts: (note, place) => evalBaseFilter(parsed.filter, note) === true || isWaitingNote(parsed.filter, place, note),
  }
}

// ─── Nome ─────────────────────────────────────────────────────────────

// As entradas de uma pasta do vault; `[]` se ela não existe.
function entriesOf(vaultPath: string, folder: string): fs.Dirent[] {
  try {
    const dir = path.join(fs.realpathSync.native(vaultPath), ...(folder === '/' ? [] : folder.split('/')))
    return fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true })
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return []
    throw e
  }
}

// O nome da nota pedida: o item tem de ser só o link dela, sem apelido, seção nem espaço.
function nameOfItem(item: string): string {
  const target = wikilinkTarget(item)
  if (target === null || item !== `[[${target}]]`) throw invalid('O item da nota a criar não é um link simples', item)
  const name = nfc(target)
  // O nome também vira valor (`titleProperty`): entidades HTML podem esconder nele um embed de imagem.
  if (!isValidNoteName(name) || valueCitesImage(name)) throw invalid('Nome de nota inválido', item)
  return name
}

// ─── Conteúdo ─────────────────────────────────────────────────────────────────

// Texto sai sempre entre aspas, também numa chave de data: é o texto que o filtro comparou.
function fillNext(value: FillValue): EditNext {
  if (Array.isArray(value)) return { type: 'multitext', value }
  if (typeof value === 'number') return { type: 'number', value }
  return typeof value === 'boolean' ? { type: 'checkbox', value } : { type: 'text', value }
}

// O frontmatter da nota nova: o título, o que o filtro exige e o que fica por preencher, na `order` da
// base; o que está fora dela vai para o fim. Sem nada disso o arquivo nasce vazio, como no Obsidian.
function noteText(vault: VaultConfig, config: PropertyConfig, target: Target, place: RelationPlace, name: string): string {
  const isList = (key: string): boolean => {
    const declared = lookupPropertyType(config, key)
    return LIST_PROPERTY_TYPES.has(declared ?? inferPropertyType(key, null)) || (declared === undefined && target.isList(key))
  }
  const rows = new Map<string, { key: string; next: EditNext }>()
  // O título vem primeiro e vence: uma chave pedida pela base que é a do título já fica preenchida.
  const add = (key: string, next: EditNext) => {
    if (!rows.has(foldKey(key))) rows.set(foldKey(key), { key, next })
  }
  const title = vault.titleProperty
  if (typeof title === 'string' && title.trim() !== '') add(title, fillNext(isList(title) ? [name] : name))
  for (const { key, value } of place.fill) add(key, fillNext(value))
  for (const key of place.ask) add(key, isList(key) ? { type: 'multitext', value: [] } : { type: 'text', value: null })
  if (rows.size === 0) return ''

  const rank = (key: string): number => {
    const at = target.order.findIndex(k => sameKey(k, key))
    return at === -1 ? target.order.length : at
  }
  const sorted = [...rows.values()].sort((a, b) => rank(a.key) - rank(b.key))
  const text = ['---', ...sorted.flatMap(r => formatLines(`${formatKey(r.key)}:`, r.next)), '---', ''].join('\n')

  const reread = readFrontmatterData(text)
  const same = reread.ok && Object.keys(reread.data).length === sorted.length &&
    sorted.every(r => Object.hasOwn(reread.data, r.key) && sameYamlValue(reread.data[r.key], expectedValue(r.next)))
  if (!same) throw new PropertyError(422, WRITE_NOT_VERIFIED)
  return text
}

// Uma nota que nasceria comentário ou aba não apareceria na relação.
function isChildNote(frontmatter: Record<string, unknown>): boolean {
  const { noteType, parent } = noteFamilyFields(frontmatter)
  return isCommentNote(frontmatter) || (noteType !== null && parent !== null)
}

// ─── Plano ────────────────────────────────────────────────────────────────────

/**
 * Confere os pedidos contra o alvo da relação como está no disco agora e monta as notas, sem gravar
 * nada. `PropertyError` com `code`: `create-invalid` (400), `create-place` ou `create-exists` (409).
 */
export async function planNotes(
  vault: VaultConfig, target: string, config: PropertyConfig, requests: NoteRequest[],
): Promise<PlannedNote[]> {
  if (requests.length > MAX_CREATE) throw invalid(`Notas demais para criar de uma vez (até ${MAX_CREATE})`)
  const names = requests.map(r => nameOfItem(r.item))
  const folded = names.map(foldKey)
  const twice = folded.findIndex((name, i) => folded.indexOf(name) !== i)
  if (twice !== -1) throw invalid('A mesma nota foi pedida duas vezes', requests[twice].item)

  const ig = loadVaultIgnore(vault.path)
  const files = scanVault(vault.path, ig)
  const folders = vaultFolders(vault.path, ig)
  const read = await readTarget(vault, ig, folders, config, target, files)
  const offered = new Set(read.candidates.map(p => foldKey(nameOf(p))))

  const planned: Omit<PlannedNote, 'link'>[] = []
  for (const [i, { item, folder: asked }] of requests.entries()) {
    const name = names[i]
    // A mesma regra do menu, com o nome: a pasta sai na grafia do disco, e a do cliente só escolhe uma.
    const { places } = diskPlaces(read.source, folders, name)
    const chosen = findKey(places.map(p => p.folder), asked)
    const place = places.find(p => p.folder === chosen)
    if (!place) throw noPlace(item)

    const { folder } = place
    // Um `file.folder ==` em outra caixa não aceitaria a nota: ela fica na pasta que o disco tem.
    const state = folders.folderState(folder)
    if (state.kind === 'blocked' || state.folder !== folder || !canHoldNewNote(folder, folders)) throw noPlace(item)
    const notePath = joinPath(folder, name)
    if (!safePagePath(notePath) || isInCommentsFolder(notePath) || !isScannedPath(`${notePath}.md`, ig)) throw noPlace(item)
    // Uma nota e um canvas de mesmo nome dividiriam a página. Vale o que está na pasta, escondido ou não.
    const taken = new Set([foldKey(`${name}.md`), foldKey(`${name}.canvas`)])
    if (offered.has(foldKey(name)) || entriesOf(vault.path, folder).some(e => taken.has(foldKey(e.name)))) throw exists(item)

    const text = noteText(vault, config, read, place, name)
    const data = readFrontmatterData(text)
    const frontmatter = data.ok ? data.data : {}
    const note = toBaseNote({ path: notePath, title: name, frontmatter })
    if (isChildNote(frontmatter) || !read.accepts(note, place)) throw noPlace(item)
    planned.push({ path: notePath, item, content: Buffer.from(text, 'utf8') })
  }

  // O link que o próximo build resolve para cada nota, com todas as novas já no vault.
  const resolver = new LinkResolver([
    ...files,
    ...planned.map(n => ({ absolutePath: '', relativePath: n.path, title: nameOf(n.path) })),
    ...scanCanvases(vault.path, ig).filter(c => !isInCommentsFolder(c.relativePath)),
  ])
  return planned.map(n => {
    const link = linkOf(n.path, resolver)
    if (link === null) throw noPlace(n.item, 'Nenhum link levaria a uma nota criada nesta pasta')
    return { ...n, link }
  })
}

// ─── Gravação ─────────────────────────────────────────────────────────────────

/** Uma nota que este pedido pôs no disco. `ours` falso: pode ser o nome reservado de uma escrita que falhou. */
interface Written {
  note: PlannedNote
  abs: string
  ours: boolean
}

// O arquivo em `abs` é o do temporário gravado aqui? Uma escrita que devolve erro pode ter valido.
async function isSameFile(abs: string, st: BigIntStats | null): Promise<boolean> {
  if (st === null || st.ino === BigInt(0)) return false
  try {
    const now = await fsp.lstat(abs, { bigint: true })
    return now.ino === st.ino && now.dev === st.dev
  } catch {
    return false
  }
}

async function isMissing(abs: string): Promise<boolean> {
  try {
    await fsp.lstat(abs)
    return false
  } catch (e) {
    return codeOf(e) === 'ENOENT'
  }
}

// As pastas do caminho que ainda não existem, da mais rasa para a mais funda.
function missingDirs(vaultPath: string, folder: string): string[] {
  const parts = folder === '/' ? [] : folder.split('/')
  return parts
    .map((_, i) => path.join(vaultPath, ...parts.slice(0, i + 1)))
    .filter(dir => fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined)
}

/**
 * Junta ao erro as notas criadas que não deu para tirar, para a resposta dizer quais ficaram e a rota
 * pedir o build. Sem nenhuma, o erro sai como veio.
 */
export function withLeftover(e: unknown, leftover: string[]): unknown {
  if (leftover.length === 0) return e
  console.error(`[properties] notas criadas que ficaram no disco: ${leftover.map(yamlString).join(', ')}`)
  if (e instanceof PropertyError) {
    return markWrote(new PropertyError(e.status, e.message, { ...e.extra, leftover }, { cause: e }), null, leftover)
  }
  console.error('[properties] erro ao gravar a propriedade:', e)
  return markWrote(new PropertyError(500, 'Erro ao gravar a propriedade', { leftover }, { cause: e }), null, leftover)
}

/**
 * Grava as notas do plano, cada uma como arquivo novo. Se uma falha, as anteriores saem antes de o erro
 * seguir. `undo` tira as que ainda têm os bytes gravados, e as pastas criadas que ficaram vazias, e
 * devolve os caminhos das que ficaram.
 */
export async function writePlanned(
  vault: VaultConfig, notes: PlannedNote[], author: Pick<VersionMeta, 'username' | 'userUid'> = {},
): Promise<{ undo(): Promise<string[]> }> {
  const ig = loadVaultIgnore(vault.path)
  const written: Written[] = []
  const dirs: string[] = []

  const undo = async (): Promise<string[]> => {
    const left: string[] = []
    for (const { note, abs, ours } of written.splice(0).reverse()) {
      if (ours) await removeFileIfUnchanged(abs, note.content).catch(() => false)
      if (!(await isMissing(abs))) left.push(note.path)
      else if (ours) tryHistory(vault.path, h => h.markDeleted(note.path))
    }
    for (const dir of dirs.splice(0).reverse()) {
      try {
        fs.rmdirSync(dir)
      } catch {
        // Não está vazia, ou já saiu.
      }
    }
    return left
  }

  const writeOne = async (note: PlannedNote): Promise<void> => {
    const folder = folderOf(note.path)
    dirs.push(...missingDirs(vault.path, folder))
    let dir: string
    try {
      dir = ensureVaultDir(vault.path, folder === '/' ? '' : folder)
    } catch (e) {
      throw e instanceof NotPlainDir ? noPlace(note.item) : e
    }
    const abs = path.join(/* turbopackIgnore: true */ dir, `${nameOf(note.path)}.md`)
    const temp: { st: BigIntStats | null } = { st: null }
    let created: boolean
    try {
      created = await captured(vault.path, note.path, null, note.content, { source: 'app', ...author }, async () => {
        await noteHooks.beforeWrite(note.path)
        return (await writeNewFile(abs, note.content, st => { temp.st = st })) || isSameFile(abs, temp.st)
      })
    } catch (e) {
      // Só depois do temporário o nome final pode ter nascido por aqui.
      if (temp.st && !(await isMissing(abs))) written.push({ note, abs, ours: await isSameFile(abs, temp.st) })
      throw e
    }
    if (!created) throw exists(note.item)
    written.push({ note, abs, ours: true })
    // O arquivo está onde o build o acha: a pasta pode ter virado link no meio, e o Windows tem apelidos.
    if (scannedVaultFile(vault.path, `${note.path}.md`, ig)?.rel !== `${note.path}.md`) throw noPlace(note.item)
  }

  try {
    for (const note of notes) await writeOne(note)
  } catch (e) {
    throw withLeftover(e, await undo())
  }
  return { undo }
}
