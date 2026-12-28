// Operações de estrutura nas propriedades de uma base: criar, renomear, duplicar, trocar o tipo
// e excluir uma propriedade em todas as notas do grupo, mais o que isso pede fora das notas (o
// `.base`, o `.obsidian/types.json` e a entrada da base no `.vaultwright/properties.json`).
// Servem à rota (Tasks seguintes) e ao script `scripts/properties.ts`, com o mesmo motor.
//
// O que este módulo garante:
//   - o grupo é reconferido no disco no início (não pelo último build) e congelado na
//     pendência; nota em duas bases ou escondida pelo `.viewerignore` fica de fora e conta na
//     prévia;
//   - a prévia não grava nada e usa a mesma função por nota que a execução (`planNote`);
//   - cada nota usa a edição segura de frontmatter (`lib/frontmatter-*.ts`, que recusa o que não
//     consegue garantir e confere relendo) e só é trocada se ainda tem os bytes lidos
//     (`replaceFileIfUnchanged`, até `MAX_EDIT_ATTEMPTS`); nota recusada vira falha e as outras
//     seguem; nota que já está no estado final não é gravada, então Continuar não aplica duas
//     vezes. Ao trocar o formato, o valor convertido nem sempre se distingue de um por converter,
//     então a nota em curso vai para a pendência antes de ser escrita (`writing`);
//   - cada análise lê cada `.md` uma vez, em lotes, e devolve o controle ao event loop;
//   - a chave é alcançada em qualquer caixa e forma Unicode (`foldKey`); nota com duas grafias
//     da chave vira falha e não é tocada;
//   - uma operação por vault: pendência em `data/<slug>/pending-operation.json`, criada com
//     criação exclusiva antes da análise do início (`preparing`), com carimbo de vida; Continuar
//     refaz só as que faltam e Abandonar conclui a configuração e desiste delas;
//   - a ordem dos passos é pendência, notas, `.base`, `types.json`, `.vaultwright`, fim da
//     pendência e um `runRebuild` só; com falhas, a configuração é gravada mesmo assim e a
//     pendência fica com as que faltam;
//   - com `manageProperties` desligado nada grava (`disabled`); a prévia só lê e funciona.
// Desfazer uma operação inteira é a rodada de `lib/property-undo.ts`, que usa daqui a reserva, a
// pendência e o fim da rodada; Continuar e Abandonar reconhecem a pendência dela (`undoOf`). Os dois
// módulos se importam: nenhum usa o outro ao carregar, só dentro de funções.
import { isUtf8 } from 'buffer'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { randomUUID } from 'crypto'
import type { VaultConfig } from '@/types'
import type { PropertyType, PropertyValue } from '@/builder/types'
import type { BaseNote } from '@/builder/base-filter'
import { baseTester, resolveBases, type BaseGroup } from '@/builder/bases'
import { isInCommentsFolder, noteFamilyFields } from '@/builder/note-family'
import { compareText, imageTarget, isHiddenProperty, valueCitesImage } from '@/builder/plugins/properties'
import {
  LIST_PROPERTY_TYPES,
  inferPropertyType,
  isNestedObject,
  isReadonlyProperty,
  listItem,
  lookupPropertyType,
  normalizePropertyValue,
  resolvePropertyType,
  type PropertyConfig,
} from '@/builder/property-types'
import { isScannedPath, scanBases } from '@/builder/scanner'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { FORMAT_DISK_TYPE, baseView, isBaseTarget, isValidOptionName, matchBaseEntry, orphanEntries, type BaseView, type PropertyFormat } from '@/builder/vaultwright'
import { renameBaseKey, removeBaseKey } from '@/lib/base-edit'
import {
  editFrontmatterValue,
  readFrontmatterData,
  VALUE_ERRORS,
  validateEditValue,
  yamlString,
  type EditRefusal,
  type EditResult,
  type ValueError,
} from '@/lib/frontmatter-edit'
import {
  duplicateFrontmatterKey,
  editListItems,
  insertFrontmatterKey,
  removeFrontmatterKey,
  renameFrontmatterKey,
  reorderFrontmatterKeys,
} from '@/lib/frontmatter-structure'
import { findKey, foldKey, nfc } from '@/lib/nfc'
import { TYPES_CHANGED, updateObsidianTypes, type MutableTypes } from '@/lib/obsidian-types'
import { convertValue, hasSeconds, keepsSeconds, relationItems, type CreatableFormat, type NoteNames } from '@/lib/property-convert'
import { CONFIG_UNREADABLE, CUSTOM_COLOR_INVALID, PropertyError, WRITE_NOT_VERIFIED } from '@/lib/property-messages'
import { chipColor, isChipColor, type ChipColor } from '@/lib/property-color'
import {
  STAMP_EVERY_MS,
  STOPPED_STAMP,
  claimPending,
  createPending,
  isStale,
  readPending,
  readPendingSync,
  removePending,
  writePending,
  type KeptNote,
  type PendingFailure,
  type PendingOperation,
  type PendingRead,
  type UndoneFile,
} from '@/lib/property-pending'
import { MAX_EDIT_ATTEMPTS, readPropertyConfig } from '@/lib/property-store'
import { reasonOf } from '@/lib/error-reason'
import {
  candidateNames, noteFolders, notesInFolder, parseLinks, parseRelationSetting, parseWhole, resolveTarget, type RelationSetting,
} from '@/lib/relation-target'
import { captured, flushCaptures, isHistoryPaused, pauseIfLocked } from '@/lib/history-capture'
import { historyFile } from '@/lib/history-store'
import { sweepVault } from '@/lib/history-sweep'
import { CONFIG_FILE, TYPES_FILE, newRecord, operationHistory, type OnReplace, type OperationHistory } from '@/lib/operation-history'
import { scannedVaultFile } from '@/lib/pending-page'
import { UndoSettingsChanged, abandonUndo, loadUndo, previewContinueUndo, runUndo, type Undoing } from '@/lib/property-undo'
import { runRebuild, type RebuildResult } from '@/lib/rebuild'
import { CONFIG_CHANGED, OPTION_EXISTS, decodeUtf8, optionList, readVaultwright, updateVaultwright } from '@/lib/vaultwright-store'
import { brokenBlock, listedNotes, noteFields, slicer, systemCode, toBaseNote, vaultNotes, type Unread, type VaultNote } from '@/lib/vault-notes'
import { codeOf, isLocked, overLocks, replaceFileIfUnchanged, vaultLinkResolver, withVaultLock } from '@/lib/vault-write'
import { isNoteItem } from '@/lib/wikilink-label'

// ─── Tipos públicos ───────────────────────────────────────────────────────────

export type { CreatableFormat, RelationSetting }

export type PropertyOp =
  // `relation` vem com o formato `relation`, e só com ele.
  | { kind: 'create'; key: string; format: CreatableFormat; relation?: RelationSetting }
  | { kind: 'rename'; key: string; to: string }
  | { kind: 'duplicate'; key: string }
  | { kind: 'retype'; key: string; format: CreatableFormat; relation?: RelationSetting }
  | { kind: 'delete'; key: string }
  // Opções de uma chave de seleção (única ou múltipla): trocam o valor nas notas do grupo.
  | { kind: 'rename-option'; key: string; option: string; to: string }
  | { kind: 'delete-option'; key: string; option: string }

export type RefusalCode =
  | 'name'
  | 'reserved'
  | 'exists'
  | 'filter'
  | 'protected'
  | 'readonly'
  | 'title-property'
  | 'nested'
  | 'other-base'
  | 'other-type'
  | 'unsupported-base'
  | 'orphan'
  | 'pending'
  | 'running'
  | 'disabled'
  | 'option'
  | 'other-operation'
  // Só com o formato relação
  | 'target'
  // Só ao desfazer: a operação não pode ser desfeita, ou há uma mais nova por desfazer na base.
  | 'not-undoable'
  | 'not-latest'

export interface OpPreview {
  /** Notas do grupo que a operação considera (sem as que ficam de fora). */
  total: number
  /** Quantas seriam gravadas. */
  changed: number
  /** Quantas perderiam valor (conversão que joga fora, exclusão de valor não vazio). */
  lost: number
  /** Notas listadas fora do grupo que também têm a chave. */
  outside: number
  /**
   * Notas do grupo que já se sabe que vão falhar (a chave em duas grafias, frontmatter ilegível,
   * arquivo que não é UTF-8): ficam como falha da rodada, para o Continuar.
   */
  failing: number
  skipped: { reason: 'conflict' | 'hidden' | 'unreadable'; count: number }[]
  warnings: ('formula' | 'view-filter' | 'base-file')[]
  refusal?: { code: RefusalCode; detail?: string }
  /**
   * Só ao trocar o tipo para relação: os itens das notas que não falhariam que já são links, os que
   * viram link e os que ficam como texto solto.
   */
  relation?: { links: number; linked: number; loose: number }
  /**
   * Só na prévia do que falta (`previewContinue`): as notas que ficariam sem a operação num
   * Abandonar agora (as que faltam e ainda não estão no estado final), o número que o resultado
   * do Abandonar lista.
   */
  left?: number
  /** Só na prévia do que falta de um desfazer: as notas que vão ficar como estão. */
  kept?: number
  /** Idem: saem também ajustes feitos depois na propriedade que a operação criou (`confirmedDrops`). */
  dropsSettings?: true
}

export interface OpStatus {
  state: 'idle' | 'running' | 'incomplete' | 'done'
  /** A identidade da operação (a da pendência); ausente numa pendência de antes do campo. */
  id?: string
  base?: string
  op?: PropertyOp
  /** Notas já conferidas (gravadas, já no estado final ou com falha): o progresso. */
  done: number
  /** Notas gravadas por esta operação, em todas as rodadas: o número do log. */
  written: number
  total: number
  failures: OpFailure[]
  /**
   * Os campos daqui para baixo só vêm quando a rodada é um desfazer. `undoOf` é o id da operação
   * desfeita; `op` é o que ela tinha feito, e `id`, a identidade da pendência do desfazer.
   */
  undoOf?: string
  /** Notas que já estão como antes da operação. */
  back?: number
  /** Notas que ficam como estão: não é falha. Os motivos vão em `keptNotes`. */
  kept?: number
  keptNotes?: KeptNote[]
  /** Notas apagadas depois da operação, que não se recriam. */
  deleted?: number
  /** Os arquivos de configuração já tratados. */
  files?: UndoneFile[]
  /** Parado antes de decidir as notas: nada foi gravado, e só resta Abandonar e pedir de novo. */
  preparing?: true
  /** O `done` veio do Abandonar: a operação não foi desfeita, e continua no histórico. */
  abandoned?: true
}

export const REFUSAL_MESSAGES: Record<RefusalCode, string> = {
  name: 'Nome de propriedade inválido',
  reserved: 'Essa propriedade é reservada pelo app',
  exists: 'Já existe uma propriedade com esse nome nas notas da base',
  filter: 'A propriedade é usada no filtro da base',
  protected: 'A propriedade é protegida nesta base',
  readonly: 'A propriedade é somente leitura',
  'title-property': 'A propriedade é o título ou a capa do vault',
  nested: 'Há notas com valor aninhado ou imagem nessa propriedade',
  'other-base': 'A propriedade é protegida em outra base',
  'other-type': 'Esse nome já é usado fora da base com outro tipo',
  'unsupported-base': 'A base não é suportada',
  orphan: 'Há configuração de base órfã no .vaultwright; religue-a antes',
  pending: 'Há uma operação pendente neste vault',
  running: 'Há uma operação em andamento neste vault',
  disabled: 'A gestão de propriedades está desligada neste vault',
  option: 'A opção não existe nesta propriedade',
  target: 'O alvo da relação não existe ou não é suportado',
  'other-operation': 'A operação pendente neste vault não é a que foi pedida',
  'not-undoable': 'Esta operação não pode ser desfeita',
  'not-latest': 'Há uma operação mais nova nesta base ou nas mesmas notas; desfaça-a antes',
}

/**
 * Nas operações de opção, `exists` e `name` falam da opção, não da propriedade. Só o texto muda:
 * o código é o mesmo.
 */
export const OPTION_REFUSAL_MESSAGES: Partial<Record<RefusalCode, string>> = {
  exists: 'Já existe uma opção com esse nome nesta propriedade',
  name: 'Nome de opção inválido',
}

/** O texto de uma recusa, com o das operações de opção quando é uma delas. */
export function refusalMessage(code: RefusalCode, op?: Pick<PropertyOp, 'kind'>): string {
  const option = op?.kind === 'rename-option' || op?.kind === 'delete-option'
  return (option ? OPTION_REFUSAL_MESSAGES[code] : undefined) ?? REFUSAL_MESSAGES[code]
}

// ─── Motivos de falha ─────────────────────────────────────────────────────────

const BASE_MISSING = 'O .base não foi encontrado'
const BASE_NOT_FOUND = 'Base não encontrada'
const BASE_NOT_UTF8 = 'O .base não é UTF-8 válido'
const BASE_UNSAFE =
  'O .base não pôde ser reescrito com segurança; o filtro ficaria diferente ou a forma não é reconhecida'
export const BASE_CHANGED = 'O .base mudou enquanto era gravado'
const UNREADABLE_PLAN = 'O plano da operação não pôde ser lido: nenhuma nota foi conferida nem convertida, e a configuração não foi gravada'

/**
 * O motivo de uma falha de nota ou de arquivo de configuração. A pendência e o status guardam o
 * código (com o `detail` opcional, só o código de erro do sistema); o texto é de quem mostra: a faixa
 * traduz na língua da tela e o script imprime `FAILURE_MESSAGES` (pt-BR).
 */
export type FailureCode =
  // O que o editor de frontmatter recusa (`EditRefusal`)
  | EditRefusal
  | 'two-spellings'
  | 'new-name-taken'
  | 'nested-value'
  | 'image-value'
  | 'list-not-rewritable'
  // O valor convertido não passa na validação (`VALUE_ERRORS`)
  | ValueError
  | 'note-missing'
  | 'note-not-utf8'
  | 'note-unreadable'
  | 'note-changed'
  | 'pending-not-saved'
  | 'write-error'
  | 'recheck-failed'
  | 'unsupported-base'
  | 'base-not-found'
  | 'plan-unreadable'
  | 'unchecked'
  | 'untreated'
  | 'base-missing'
  | 'base-not-utf8'
  | 'base-unsafe'
  | 'base-changed'
  | 'config-unreadable'
  | 'types-changed'
  | 'config-changed'
  | 'option-exists'
  | 'color-invalid'
  // O desfazer sem o banco do histórico, ou com um conteúdo guardado que não se lê
  | 'history-unavailable'
  | 'history-damaged'

/** O texto pt-BR de cada código: o que o script imprime e a chave do mapa reverso de `failureOf`. */
export const FAILURE_MESSAGES: Record<FailureCode, string> = {
  'no-frontmatter': 'A nota não tem propriedades',
  'too-heavy': 'As propriedades da nota são pesadas demais para o app editar: texto ou referências do YAML demais',
  unreadable: 'As propriedades da nota não puderam ser lidas',
  'duplicate-key': 'A nota tem uma propriedade repetida',
  'not-a-map': 'O bloco de propriedades da nota não é uma lista de nomes e valores',
  'missing-key': 'A propriedade não existe na nota',
  anchor: 'A propriedade usa uma âncora do YAML, ou uma referência a uma, e não pode ser reescrita',
  unsupported: 'As propriedades desta nota estão escritas de uma forma que não dá para reescrever com segurança',
  'verify-failed': WRITE_NOT_VERIFIED,
  'two-spellings': 'A nota tem a propriedade em mais de uma grafia',
  'new-name-taken': 'A nota já tem a propriedade com o nome novo',
  'nested-value': 'A propriedade tem valor aninhado',
  'image-value': 'A propriedade cita imagem do vault',
  'list-not-rewritable': 'A lista não pode ser reescrita sem mudar outros itens dela',
  ...VALUE_ERRORS,
  'note-missing': 'A nota não foi encontrada',
  'note-not-utf8': 'A nota não é UTF-8 válido',
  'note-unreadable': 'A nota não pôde ser lida',
  'note-changed': 'A nota mudou enquanto era gravada',
  'pending-not-saved': 'A pendência não pôde ser gravada',
  'write-error': 'Erro ao gravar',
  'recheck-failed': 'A nota não pôde ser conferida',
  'unsupported-base': REFUSAL_MESSAGES['unsupported-base'],
  'base-not-found': BASE_NOT_FOUND,
  'plan-unreadable': UNREADABLE_PLAN,
  unchecked: 'Não conferida',
  untreated: 'Não tratada',
  'base-missing': BASE_MISSING,
  'base-not-utf8': BASE_NOT_UTF8,
  'base-unsafe': BASE_UNSAFE,
  'base-changed': BASE_CHANGED,
  'config-unreadable': CONFIG_UNREADABLE,
  'types-changed': TYPES_CHANGED,
  'config-changed': CONFIG_CHANGED,
  'option-exists': OPTION_EXISTS,
  'color-invalid': CUSTOM_COLOR_INVALID,
  'history-unavailable': 'O histórico do vault não pôde ser lido ou gravado',
  'history-damaged': 'O conteúdo guardado no histórico está danificado',
}

/** Uma falha do status: `reason` é um `FailureCode` ou, numa pendência antiga, o texto. */
export interface OpFailure {
  path: string
  reason: string
  detail?: string
}

const isFailureCode = (reason: string): reason is FailureCode => Object.hasOwn(FAILURE_MESSAGES, reason)

/** O texto pt-BR da falha: o do código (ou o próprio `reason`, se não é código) e o `detail` entre parênteses. */
export function failureMessage(f: { reason: string; detail?: string }): string {
  const text = isFailureCode(f.reason) ? FAILURE_MESSAGES[f.reason] : f.reason
  return f.detail ? `${text} (${f.detail})` : text
}

// O código de um texto de erro que vem de outro módulo como `PropertyError`. `Map`, não objeto: a
// chave é texto e `FAILURE_MESSAGES` não tem de ser indexada por ele.
const CODE_OF_TEXT: ReadonlyMap<string, FailureCode> = new Map(
  (Object.entries(FAILURE_MESSAGES) as [FailureCode, string][]).map(([code, text]) => [text, code]),
)

/** O motivo de uma falha antes de ter caminho: o código (ou o texto) e o `detail`, quando há. */
export type Failed = { reason: string; detail?: string }

/** O motivo de um erro: `PropertyError` de texto conhecido vira código, desconhecido fica como texto. */
export function failureOf(e: unknown): Failed {
  if (e instanceof PropertyError) return { reason: CODE_OF_TEXT.get(e.message) ?? e.message }
  const code = systemCode(e)
  return code ? { reason: 'write-error', detail: code } : { reason: 'write-error' }
}

/** A operação por onde começar, quando outra mais nova tem de ser desfeita antes (`not-latest`). */
export interface BlockingOperation {
  id: string
  base: string
  /** O pedido como está guardado no histórico: pode não ter a forma de um `PropertyOp`. */
  op: Record<string, unknown>
  /** Quem a fez, e quando ela terminou. */
  username: string
  userUid: string | null
  at: number
}

export class OperationRefused extends Error {
  /** `op`: a operação recusada, para o texto de `exists` e `name` falar da opção quando é uma delas. */
  constructor(
    readonly code: RefusalCode,
    readonly detail?: string,
    readonly preview?: OpPreview,
    op?: Pick<PropertyOp, 'kind'>,
    readonly blockedBy?: BlockingOperation,
  ) {
    super(detail ? `${refusalMessage(code, op)}: ${detail}` : refusalMessage(code, op))
  }
}

/** A perda reconferida no início é maior que a confirmada: leva a prévia nova. */
export class OperationLostChanged extends Error {
  constructor(readonly preview: OpPreview) {
    super('Mais notas perderiam valor do que o confirmado; confira a prévia nova')
  }
}

// Ganchos para os testes. `beforeNote` e `afterNote` rodam fora da proteção da nota: lançar ali
// simula uma interrupção (processo que morre). `afterNote` roda depois de a nota ser tratada e
// antes de a pendência registrar isso. `beforeCommit` roda com o temporário já gravado, logo antes
// de conferir os bytes (simula outro escritor). `beforePending` roda com a base, logo antes da
// criação da pendência.
type NoteHook = (path: string) => void | Promise<void>
export const opHooks: { beforeNote: NoteHook; afterNote: NoteHook; beforeCommit: NoteHook; beforePending: NoteHook } = {
  beforeNote: () => {},
  afterNote: () => {},
  beforeCommit: () => {},
  beforePending: () => {},
}

// ─── Regras de nome ───────────────────────────────────────────────────────────

export const MAX_KEY_NAME = 100
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const LIST_NAME_RE = /^(?:tags|aliases)$/i
const BANNER_KEY_RE = /^(?:cover|banner)_(?:x|y|height)$/i
const CREATABLE: readonly CreatableFormat[] = [
  'text', 'number', 'select', 'multi-select', 'date', 'datetime', 'checkbox', 'url', 'email', 'phone',
  'relation',
]
export const isCreatableFormat = (x: unknown): x is CreatableFormat =>
  typeof x === 'string' && (CREATABLE as readonly string[]).includes(x)

/** Nome de chave como o app o grava: aparado e em NFC. */
export const normalizeKeyName = (name: string): string => nfc(name.trim())

function invalidName(name: string): boolean {
  return name === '' || CONTROL_RE.test(name) || name.length > MAX_KEY_NAME
}

// Escondida em toda nota (ou em nota filha), `tags`/`aliases`, as chaves de posição e altura
// do banner, e o título e a capa do vault com as dele.
function reservedName(name: string, vault: VaultConfig): boolean {
  if (isHiddenProperty(name, true) || LIST_NAME_RE.test(name) || BANNER_KEY_RE.test(name)) return true
  const f = foldKey(name)
  for (const p of [vault.titleProperty, vault.coverProperty]) {
    if (!p) continue
    if (f === foldKey(p)) return true
  }
  const cover = vault.coverProperty
  return !!cover && ['_x', '_y', '_height'].some(s => f === foldKey(cover + s))
}

function isTitleOrCover(key: string, vault: VaultConfig): boolean {
  return [vault.titleProperty, vault.coverProperty].some(p => !!p && foldKey(p) === foldKey(key))
}

/**
 * O que impede renomear, trocar o formato ou excluir uma chave da base, sem olhar as notas: a
 * mesma ordem das recusas do motor (`reserved`, `filter`, `protected`, `readonly`,
 * `title-property`). `null` = nada impede por aqui (a prévia ainda confere o resto).
 */
export function keyLock(
  key: string,
  ctx: { vault: VaultConfig; config: PropertyConfig; view: BaseView; filterKeys: readonly string[] },
): RefusalCode | null {
  if (isHiddenProperty(key, true) || LIST_NAME_RE.test(key)) return 'reserved'
  if (ctx.filterKeys.some(k => foldKey(k) === foldKey(key))) return 'filter'
  if (ctx.view.isProtected(key)) return 'protected'
  if (isReadonlyProperty(ctx.config, key)) return 'readonly'
  if (isTitleOrCover(key, ctx.vault)) return 'title-property'
  return null
}

/**
 * O que impede renomear ou excluir uma opção da chave: a chave escondida (`reserved`), `filter`,
 * `protected` e `readonly`. Ao contrário do `keyLock`, `tags`, `aliases` e as propriedades de título
 * e de capa aceitam: a operação só troca valores, não a chave.
 */
export function optionKeyLock(
  key: string,
  ctx: { config: PropertyConfig; view: BaseView; filterKeys: readonly string[] },
): RefusalCode | null {
  if (isHiddenProperty(key, true)) return 'reserved'
  if (ctx.filterKeys.some(k => foldKey(k) === foldKey(key))) return 'filter'
  if (ctx.view.isProtected(key)) return 'protected'
  if (isReadonlyProperty(ctx.config, key)) return 'readonly'
  return null
}

// ─── Leitura do vault ─────────────────────────────────────────────────────────

const variantsOf = (keys: readonly string[], key: string): string[] => {
  const f = foldKey(key)
  return keys.filter(k => foldKey(k) === f)
}

export { noteFields, slicer, vaultNotes, type VaultNote }

// Valor vazio para contar perda e para o tipo de fora: ausente, nulo, texto em branco, lista
// vazia e checkbox desmarcado.
const isEmptyValue = (raw: unknown): boolean =>
  raw === undefined ||
  raw === null ||
  raw === false ||
  (typeof raw === 'string' && raw.trim() === '') ||
  (Array.isArray(raw) && raw.length === 0)

// O valor que a operação grava passa a citar imagem do vault, pela regra da API de valor
// (`valueCitesImage`), sem que o de antes citasse. Um valor gravado pela API nunca cita, então o
// que já citava veio do vault (Obsidian) e só é preservado.
const introducesImage = (before: unknown, after: unknown): boolean => valueCitesImage(after) && !valueCitesImage(before)

const citesImage = (raw: unknown): boolean =>
  (typeof raw === 'string' && imageTarget(raw) !== null) ||
  (Array.isArray(raw) && raw.some(item => typeof item === 'string' && imageTarget(item) !== null))

export interface VaultBases {
  all: string[]
  texts: Map<string, string | null>
}

export function readBases(vaultPath: string, ig: VaultIgnore): VaultBases {
  const files = scanBases(vaultPath, ig).filter(b => !isInCommentsFolder(b.relativePath))
  const texts = new Map<string, string | null>()
  for (const b of files) {
    let text: string | null
    try {
      text = fs.readFileSync(b.absolutePath, 'utf-8')
    } catch {
      text = null
    }
    texts.set(b.relativePath, text)
  }
  return { all: files.map(b => b.relativePath), texts }
}

// O caminho exato; senão o único igual sem caixa (o script recebe o caminho digitado).
export function resolveBasePath(all: readonly string[], base: string): string {
  if (all.includes(base)) return base
  const found = all.filter(b => foldKey(b) === foldKey(base))
  if (found.length === 1) return found[0]
  throw new PropertyError(404, BASE_NOT_FOUND)
}

interface Analysis {
  vault: VaultConfig
  config: PropertyConfig
  ig: VaultIgnore
  bases: VaultBases
  base: string
  group: BaseGroup
  /** O grupo de cada base suportada (as notas em conflito inclusive). */
  groups: Map<string, string[]>
  /** As bases que o app entende. */
  supported: Set<string>
  /** O grupo sem as notas em conflito, em ordem pt-BR. */
  notes: string[]
  conflicts: number
  hidden: number
  listed: Map<string, Record<string, unknown>>
  /** Os bytes lidos das notas de `notes`. */
  bytes: Map<string, Buffer>
  /**
   * Toda `.md` do vault que se lê, fora `_comments/`: abas e as que o `.viewerignore` esconde
   * inclusive. É o alcance do `types.json`.
   */
  everyNote: Map<string, Record<string, unknown>>
  /** Alguma `.md` do vault que se lê, `_comments/` inclusive, usa a chave? */
  usesKey: (key: string) => boolean
  /** As listadas cujas propriedades não se sabem (`listedNotes`). */
  unknown: BaseNote[]
  /** Alguma nota do grupo tem frontmatter ou bytes que não se leem: os valores dela não se sabem. */
  opaque: boolean
  /** As que não se leram e são, ou podem ser, do grupo: caminho → motivo. */
  unread: Map<string, Unread>
  /** Quantas não se leram e são, ou podem ser, de fora do grupo (sem `_comments/`). */
  unreadOutside: number
  /** Alguma `.md` do vault, `_comments/` inclusive, não se leu. */
  anyUnread: boolean
}

async function analyze(vault: VaultConfig, base: string): Promise<Analysis> {
  const config = await readPropertyConfig(vault.path)
  const ig = loadVaultIgnore(vault.path)
  const bases = readBases(vault.path, ig)
  const basePath = resolveBasePath(bases.all, base)

  const every: VaultNote[] = []
  for await (const n of vaultNotes(vault.path)) every.push(n)
  const isShown = (p: string) => isScannedPath(`${p}.md`, ig)
  const { listed, unknown } = listedNotes(every.filter(n => isShown(n.path)))
  const set = resolveBases(
    bases.all.map(p => ({ path: p, text: bases.texts.get(p) ?? null })),
    listed,
  )
  const group = set.groups.find(g => g.path === basePath)!
  const notes = group.notes.filter(n => !set.conflicts.has(n))

  const everyNote = new Map<string, Record<string, unknown>>()
  for (const n of every) if (n.unread === undefined && !isInCommentsFolder(n.path)) everyNote.set(n.path, n.frontmatter)

  // Escondidas pelo `.viewerignore` que o filtro aceitaria.
  let hidden = 0
  if (group.supported) {
    const hiddenNotes = every
      .filter(n => n.unread === undefined && !n.heavy && !isInCommentsFolder(n.path) && !isShown(n.path))
      .map(toBaseNote)
    if (hiddenNotes.length > 0) {
      const g = resolveBases([{ path: basePath, text: bases.texts.get(basePath) ?? null }], hiddenNotes).groups[0]
      hidden = g.supported ? g.notes.length : 0
    }
  }

  // As não lidas: o caminho diz se a nota é do grupo quando o filtro não lê propriedade. A que talvez
  // seja entra nas duas contas. A pesada demais também não se sabe se é do grupo, mas fora dele não
  // impede nada, como a de frontmatter ilegível: o bloco cru diz se ela usa a chave.
  const unreadNotes = every.filter(n => n.unread !== undefined || n.heavy)
  const unread = new Map<string, Unread>()
  let unreadOutside = 0
  let unreadConflicts = 0
  if (group.supported && unreadNotes.length > 0) {
    const tester = (p: string) => baseTester(bases.texts.get(p) ?? null)
    const here = tester(basePath)
    const others = set.groups.filter(g => g.supported && g.path !== basePath).map(g => tester(g.path))
    for (const n of unreadNotes) {
      if (isInCommentsFolder(n.path)) continue
      const note: BaseNote = { ...toBaseNote(n), unread: true }
      const accepted = here(note)
      const shown = isShown(n.path)
      const conflict = shown && accepted === true && others.some(accepts => accepts(note) === true)
      if (!shown && accepted === true) hidden++
      if (conflict) unreadConflicts++
      if (shown && !conflict && accepted !== false) unread.set(n.path, n.unread ?? { reason: 'too-heavy' })
      if (n.heavy) continue
      if (!shown || conflict || accepted !== true) unreadOutside++
    }
  }

  const inGroup = new Set(notes)
  const bytes = new Map<string, Buffer>()
  for (const n of every) if (inGroup.has(n.path)) bytes.set(n.path, n.bytes)
  const users = every.map(({ frontmatter, block }) => ({ frontmatter, block }))

  return {
    vault,
    config,
    ig,
    bases,
    base: basePath,
    everyNote,
    group,
    groups: new Map(set.groups.map(g => [g.path, g.notes])),
    supported: new Set(set.groups.filter(g => g.supported).map(g => g.path)),
    notes,
    conflicts: group.notes.length - notes.length + unreadConflicts,
    hidden,
    listed: new Map(listed.map(n => [n.path, n.frontmatter])),
    bytes,
    usesKey: key => users.some(n => noteUsesKey(n, key)),
    unknown,
    opaque: every.some(n => inGroup.has(n.path) && (brokenBlock(n) || !isUtf8(n.bytes))),
    unread,
    unreadOutside,
    anyUnread: every.some(n => n.unread !== undefined),
  }
}

// ─── Plano ────────────────────────────────────────────────────────────────────

/** O que o início decide e Continuar repete igual; vai na pendência. */
export interface OpPlan {
  kind: 'create' | 'rename' | 'duplicate' | 'retype' | 'delete' | 'rename-option' | 'delete-option'
  /** A chave (no criar, o nome novo já normalizado). */
  key: string
  to?: string
  copy?: string
  format?: CreatableFormat
  toType?: PropertyType
  /** Criar ou trocar para relação: o alvo, na grafia do disco, e o limite. */
  relation?: RelationSetting
  /**
   * Trocar para relação: o link de cada texto que leva a um candidato só, pelo `foldKey` do texto.
   * Decidido no início, para Continuar converter igual mesmo que as notas do alvo mudem.
   */
  links?: [text: string, link: string][]
  /**
   * Trocar para relação: os textos com vírgula (`foldKey`) que são o nome de candidatos, mas não levam
   * a um só. Ficam soltos, sem se partir nas vírgulas. Decidido no início, como `links`.
   */
  whole?: string[]
  /**
   * Tipo declarado no `types.json` da chave de origem no início (renomear, duplicar, trocar o
   * formato). No trocar, é ele que diz o tipo de partida de cada nota, também ao Continuar,
   * quando o `types.json` já pode ter o tipo novo.
   */
  fromType?: PropertyType
  /**
   * Trocar o formato: o formato de partida na base, quando é de valor único em texto (`select`,
   * `url`, `email`, `phone`). O texto dele vira um item só, sem separar por vírgula.
   */
  fromFormat?: PropertyFormat
  /**
   * Renomear e duplicar sem tipo declarado na origem: o nome novo tem uma declaração que nenhuma
   * nota usa, e ela sai, para as notas manterem o tipo que tinham.
   */
  dropType?: boolean
  /** Ao virar seleção: os valores convertidos do grupo, em ordem pt-BR. */
  options?: string[]
  /**
   * A `order` da base depois da operação, como o passo do `.vaultwright` a deixa; só quando não
   * é vazia. Cada nota gravada tem as chaves visíveis reordenadas por ela. Uma pendência gravada
   * antes deste campo não o tem, e as notas dela não se reordenam.
   */
  order?: string[]
  /** Renomear e excluir opção: a opção (aparada, em NFC). O nome novo vai em `to`. */
  option?: string
  /** Renomear opção: a cor que a opção tinha na tela, gravada quando ela não tinha cor. */
  color?: ChipColor
  /**
   * Opções: os valores usados no grupo no início (aparados, em NFC, em ordem pt-BR), a semente da
   * lista quando a base ainda não declara `options` (`MutableBase.fillOptions`).
   */
  seed?: string[]
}

type Decision = { ok: true; plan: OpPlan } | { ok: false; code: RefusalCode; detail?: string }

const refuse = (code: RefusalCode, detail?: string): Decision => ({ ok: false, code, detail })

function groupKeys(a: Analysis, key: string): { path: string; key: string; raw: unknown }[] {
  const out: { path: string; key: string; raw: unknown }[] = []
  for (const p of a.notes) {
    const fm = a.listed.get(p)
    if (!fm) continue
    for (const k of variantsOf(Object.keys(fm), key)) out.push({ path: p, key: k, raw: fm[k] })
  }
  return out
}

// Os tipos com que a chave aparece fora do grupo, com quantas notas cada um. O `types.json` é do
// vault inteiro: contam toda `.md` fora do grupo (as em conflito, as abas e as que o
// `.viewerignore` esconde inclusive; nunca `_comments/`) e a chave que a entrada de outra base
// gere, mesmo sem nota que a tenha: com o tipo declarado, senão o do formato que a entrada declara,
// senão o mais usado nas notas dessa base.
function outsideTypes(a: Analysis, name: string): { types: Map<PropertyType, number>; bases: Map<PropertyType, string> } {
  const inGroup = new Set(a.notes)
  const declared = lookupPropertyType(a.config, name)
  const types = new Map<PropertyType, number>()
  for (const [p, fm] of a.everyNote) {
    if (inGroup.has(p)) continue
    for (const k of variantsOf(Object.keys(fm), name)) {
      if (declared === undefined && isEmptyValue(fm[k])) continue
      const t = resolvePropertyType(k, fm[k], a.config)
      types.set(t, (types.get(t) ?? 0) + 1)
    }
  }
  // A não lida conta como uso; sem declaração, o tipo dela não se sabe (`checkOtherType`).
  if (declared !== undefined && a.unreadOutside > 0) types.set(declared, (types.get(declared) ?? 0) + a.unreadOutside)
  const bases = new Map<PropertyType, string>()
  for (const b of a.bases.all) {
    if (b === a.base) continue
    const managed = baseView(a.config, b, a.bases.all).declared(name)
    if (managed === undefined) continue
    const t = declared ?? (managed.format !== undefined ? FORMAT_DISK_TYPE[managed.format] : observedType(a, b, name))
    if (t !== undefined && !bases.has(t)) bases.set(t, b)
  }
  return { types, bases }
}

// O tipo mais usado para a chave nas notas de uma base, com a regra do build para a linha `missing`
// (nulo, texto em branco e valor aninhado não contam; no empate, o primeiro visto).
function observedType(a: Analysis, base: string, key: string): PropertyType | undefined {
  const count = new Map<PropertyType, number>()
  for (const p of a.groups.get(base) ?? []) {
    const fm = a.listed.get(p)
    const k = fm && findKey(Object.keys(fm), key)
    if (!fm || k === undefined) continue
    const raw = fm[k]
    if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '') || isNestedObject(raw)) continue
    const t = resolvePropertyType(k, raw, a.config)
    count.set(t, (count.get(t) ?? 0) + 1)
  }
  return mostUsed(count)
}

function mostUsed(count: Map<PropertyType, number>): PropertyType | undefined {
  let best: PropertyType | undefined
  for (const [t, n] of count) if (best === undefined || n > count.get(best)!) best = t
  return best
}

// O tipo da chave no grupo: o declarado, senão o mais usado entre os valores não vazios.
function groupType(a: Analysis, key: string): PropertyType | undefined {
  const declared = lookupPropertyType(a.config, key)
  if (declared) return declared
  const count = new Map<PropertyType, number>()
  for (const u of groupKeys(a, key)) {
    if (isEmptyValue(u.raw) || isNestedObject(u.raw)) continue
    const t = resolvePropertyType(u.key, u.raw, a.config)
    count.set(t, (count.get(t) ?? 0) + 1)
  }
  return mostUsed(count)
}

// O alvo pedido, na grafia do disco, ou a recusa.
function decideTarget(a: Analysis, setting: RelationSetting | undefined): { setting: RelationSetting } | { refused: Decision } {
  if (setting === undefined) return { refused: refuse('target') }
  const found = resolveTarget(setting.target, { bases: a.bases.all, supported: a.supported, folders: noteFolders([...a.listed.keys(), ...a.unknown.map(n => n.path)]) })
  if (found.target === undefined) return { refused: refuse('target', found.detail) }
  return { setting: { target: found.target, ...(setting.limit === 1 ? { limit: 1 } : {}) } }
}

// Os textos que as notas do grupo usam e que são nome de candidato do alvo (`links` e `whole` do
// plano); `itemsOf` dá os itens delas com esses nomes. Com nota cujos valores não se sabem agora, vão
// todos os nomes: Continuar a converte depois com esta mesma lista.
function decideLinks(a: Analysis, target: string, itemsOf: (names: NoteNames) => string[]): Pick<OpPlan, 'links' | 'whole'> {
  const accepts = isBaseTarget(target) ? baseTester(a.bases.texts.get(target) ?? null) : null
  const paths = accepts ? a.groups.get(target) ?? [] : notesInFolder(a.listed.keys(), target)
  // Num `.base`, a nota que talvez seja do grupo também conta.
  const unread = accepts
    ? a.unknown.filter(n => accepts(n) !== false).map(n => n.path)
    : notesInFolder(a.unknown.map(n => n.path), target)
  const names = candidateNames(
    paths.map(p => ({ path: p, frontmatter: a.listed.get(p) ?? {} })), a.vault.titleProperty, vaultLinkResolver(a.vault.path, a.ig), unread,
  )
  const every = a.opaque || a.unread.size > 0
  const used = new Set(every ? [] : itemsOf(names).map(i => foldKey(i)))
  const links: [string, string][] = []
  const whole: string[] = []
  for (const [text, link] of names) {
    if (!every && !used.has(text)) continue
    if (link !== null) links.push([text, link])
    else if (text.includes(',')) whole.push(text)
  }
  return { links, ...(whole.length > 0 ? { whole } : {}) }
}

// O índice do item da `order` que é a chave (exato, depois sem caixa), ou -1: a regra do
// `MutableBase.orderIndex`.
function orderIndex(items: readonly string[], key: string): number {
  const at = items.indexOf(key)
  return at >= 0 ? at : items.findIndex(v => foldKey(v) === foldKey(key))
}

// A `order` da base depois da operação, com as regras de `appendToOrder`, `renameKey`,
// `duplicateKey` e `removeKey` do store. Trocar o formato não a muda.
function orderAfter(order: readonly string[], plan: OpPlan): string[] {
  const items = [...order]
  switch (plan.kind) {
    case 'create':
      if (orderIndex(items, plan.key) < 0) items.push(plan.key)
      return items
    case 'rename': {
      const to = plan.to!
      const at = orderIndex(items, plan.key)
      if (at < 0 || items[at] === to) return items
      items[at] = to
      for (let i = items.length - 1; i >= 0; i--) if (i !== at && foldKey(items[i]) === foldKey(to)) items.splice(i, 1)
      return items
    }
    case 'duplicate': {
      const at = orderIndex(items, plan.key)
      if (at >= 0 && orderIndex(items, plan.copy!) < 0) items.splice(at + 1, 0, plan.copy!)
      return items
    }
    case 'delete':
      return items.filter(v => foldKey(v) !== foldKey(plan.key))
    case 'retype':
    case 'rename-option':
    case 'delete-option':
      return items
  }
}

// Numa base sem `order` (ou com uma vazia ou que não é lista, lida como vazia) as notas não se
// reordenam, e o passo do `.vaultwright` também não põe item na `order` (`appendToOrder` e
// `duplicateKey` não tocam uma `order` vazia): a chave nova fica onde a nota a põe, no fim ao criar
// e logo depois da origem ao duplicar.
function decide(a: Analysis, op: PropertyOp): Decision {
  const d = decideOp(a, op)
  if (!d.ok) return d
  const before = baseView(a.config, a.base, a.bases.all).order
  const order = before.length > 0 ? orderAfter(before, d.plan) : []
  return order.length > 0 ? { ok: true, plan: { ...d.plan, order } } : d
}

function decideOp(a: Analysis, op: PropertyOp): Decision {
  if (!a.group.supported) return refuse('unsupported-base', a.group.reason)
  const entries = a.config.bases ? [...a.config.bases.keys()] : []
  if (matchBaseEntry(entries, a.base, a.bases.all) === undefined) {
    // Sem o nome da entrada: ela pode ser de uma base que o `.viewerignore` esconde.
    if (orphanEntries(entries, a.bases.all).length > 0) return refuse('orphan')
  }
  const view = baseView(a.config, a.base, a.bases.all)
  const inGroup = (name: string) => groupKeys(a, name).length > 0 || view.declared(name) !== undefined
  const readsFilter = (name: string) => a.group.filterKeys.some(k => foldKey(k) === foldKey(name))

  const checkNewName = (name: string, self: string | null): Decision | null => {
    if (invalidName(name)) return refuse('name')
    if (reservedName(name, a.vault)) return refuse('reserved')
    const sameAsSelf = self !== null && foldKey(self) === foldKey(name)
    if (!sameAsSelf && inGroup(name)) return refuse('exists')
    // A nota do grupo que não se leu pode ter o nome novo: a operação falharia nela, e o tipo que o
    // `types.json` ganharia podia não bater com o valor dela. Recusar aqui cobre também o
    // `other-type`, que vem depois. A pesada demais só falha, como a de frontmatter ilegível.
    const unread = [...a.unread.values()].filter(u => u.reason === 'note-unreadable').length
    if (!sameAsSelf && unread > 0) {
      return refuse('exists', `pode existir em ${unread} ${unread === 1 ? 'nota que não pôde ser lida' : 'notas que não puderam ser lidas'}`)
    }
    // O filtro global lê o nome novo: notas sairiam ou entrariam no grupo sem aparecer na prévia.
    if (!sameAsSelf && readsFilter(name)) return refuse('filter')
    return null
  }
  const checkOtherType = (name: string, type: PropertyType | undefined): Decision | null => {
    if (type === undefined) return null
    const { types, bases } = outsideTypes(a, name)
    for (const [t, n] of types) {
      if (t !== type) return refuse('other-type', `${t} em ${n} ${n === 1 ? 'nota' : 'notas'} fora do grupo`)
    }
    for (const [t, b] of bases) if (t !== type) return refuse('other-type', `${t} na base ${b}`)
    const n = a.unreadOutside
    if (n > 0 && lookupPropertyType(a.config, name) === undefined) {
      return refuse('other-type', `tipo desconhecido em ${n} ${n === 1 ? 'nota que não pôde ser lida' : 'notas que não puderam ser lidas'}`)
    }
    return null
  }
  // Chave existente que a operação muda ou tira.
  const checkExisting = (key: string, strict: boolean): Decision | null => {
    if (isHiddenProperty(key, true) || (strict && LIST_NAME_RE.test(key))) return refuse('reserved')
    if (!inGroup(key)) return refuse('name', 'A propriedade não existe nesta base')
    if (!strict) return null
    const lock = keyLock(key, { vault: a.vault, config: a.config, view, filterKeys: a.group.filterKeys })
    return lock ? refuse(lock) : null
  }

  switch (op.kind) {
    case 'create': {
      const name = normalizeKeyName(op.key)
      const toType = FORMAT_DISK_TYPE[op.format]
      const r = checkNewName(name, null) ?? checkOtherType(name, toType)
      if (r) return r
      const plan: OpPlan = { kind: 'create', key: name, format: op.format, toType }
      if (op.format === 'relation') {
        const target = decideTarget(a, op.relation)
        if ('refused' in target) return target.refused
        plan.relation = target.setting
      }
      return { ok: true, plan }
    }
    case 'rename': {
      const to = normalizeKeyName(op.to)
      const r = checkExisting(op.key, true) ?? checkNewName(to, op.key)
      if (r) return r
      const fromType = lookupPropertyType(a.config, op.key)
      const sameName = foldKey(to) === foldKey(op.key)
      const t = sameName ? null : checkOtherType(to, groupType(a, op.key))
      if (t) return t
      // Nenhuma nota do grupo tem o nome novo (`exists`); se nenhuma do vault tem, a declaração
      // dele no `types.json` sobrou e mudaria o tipo das notas renomeadas.
      const dropType =
        !fromType && !sameName && lookupPropertyType(a.config, to) !== undefined && !a.usesKey(to) && !a.anyUnread
      return {
        ok: true,
        plan: { kind: 'rename', key: op.key, to, ...(fromType ? { fromType } : {}), ...(dropType ? { dropType } : {}) },
      }
    }
    case 'duplicate': {
      const r = checkExisting(op.key, false)
      if (r) return r
      // A grafia do disco; o nome da cópia não pode ser usado por nota nenhuma do vault. Com nota não
      // lida, um nome que o `types.json` declara também não serve: ela pode usá-lo.
      const spelling = groupKeys(a, op.key)[0]?.key ?? op.key
      const taken = (name: string) =>
        inGroup(name) || a.usesKey(name) || (a.anyUnread && lookupPropertyType(a.config, name) !== undefined)
      let copy = `${spelling} (cópia)`
      for (let n = 2; taken(copy); n++) copy = `${spelling} (cópia ${n})`
      if (invalidName(copy)) return refuse('name', 'O nome da cópia passaria do limite')
      if (reservedName(copy, a.vault)) return refuse('reserved')
      if (readsFilter(copy)) return refuse('filter')
      const fromType = lookupPropertyType(a.config, op.key)
      const dropType = !fromType && lookupPropertyType(a.config, copy) !== undefined
      return {
        ok: true,
        plan: { kind: 'duplicate', key: op.key, copy, ...(fromType ? { fromType } : {}), ...(dropType ? { dropType } : {}) },
      }
    }
    case 'retype': {
      const r = checkExisting(op.key, true)
      if (r) return r
      const fromType = lookupPropertyType(a.config, op.key)
      const elsewhere = a.bases.all.find(b => b !== a.base && baseView(a.config, b, a.bases.all).isProtected(op.key))
      if (elsewhere !== undefined) return refuse('other-base', elsewhere)
      const uses = groupKeys(a, op.key)
      const bad = uses.filter(u => isNestedObject(u.raw) || citesImage(u.raw)).length
      if (bad > 0) return refuse('nested', String(bad))
      const toType = FORMAT_DISK_TYPE[op.format]
      const viewFormat = baseView(a.config, a.base, a.bases.all).format(op.key, fromType ?? 'text')
      const fromFormat = SINGLE_TEXT_FORMATS.has(viewFormat) ? viewFormat : undefined
      const plan: OpPlan = {
        kind: 'retype', key: op.key, format: op.format, toType,
        ...(fromType ? { fromType } : {}), ...(fromFormat ? { fromFormat } : {}),
      }
      if (op.format === 'relation') {
        const target = decideTarget(a, op.relation)
        if ('refused' in target) return target.refused
        plan.relation = target.setting
        Object.assign(plan, decideLinks(a, target.setting.target, names => uses.flatMap(u => relationItems(valueAtStart(u.key, u.raw, plan), names))))
      }
      if (op.format === 'select' || op.format === 'multi-select') {
        const names = new Set<string>()
        for (const u of uses) {
          const { value } = convertValue(valueAtStart(u.key, u.raw, plan), op.format)
          for (const item of Array.isArray(value) ? value : [value]) {
            if (typeof item !== 'string') continue
            const name = nfc(item.trim())
            if (isValidOptionName(name)) names.add(name)
          }
        }
        plan.options = [...names].sort(compareText)
      }
      return { ok: true, plan }
    }
    case 'delete': {
      const r = checkExisting(op.key, true)
      return r ?? { ok: true, plan: { kind: 'delete', key: op.key } }
    }
    case 'rename-option':
    case 'delete-option': {
      // Só a chave escondida, o filtro, `protected` e `readonly` impedem: tags, aliases, título e
      // capa aceitam, já que a operação só troca valores. Sem a chave não há opção.
      if (isHiddenProperty(op.key, true)) return refuse('reserved')
      if (!inGroup(op.key)) return refuse('option', 'A propriedade não existe nesta base')
      const lock = optionKeyLock(op.key, { config: a.config, view, filterKeys: a.group.filterKeys })
      if (lock) return refuse(lock)
      const uses = groupKeys(a, op.key)
      const declaredFormat = view.declared(op.key)?.format
      const fromType = lookupPropertyType(a.config, op.key)
      const type = groupType(a, op.key) ?? (declaredFormat ? FORMAT_DISK_TYPE[declaredFormat] : 'text')
      const format = view.format(op.key, type)
      if (format !== 'select' && format !== 'multi-select') return refuse('option', 'A propriedade não é de seleção')
      const seed = usedOptions(uses, a.config)
      // A lista da tela (`optionList`): as opções declaradas, ou a semente com os valores coloridos
      // fora do select geral, e depois os usados.
      const list = new Set(optionList(a.config, view, op.key, seed).map(o => nfc(o.name.trim())))
      const option = nfc(op.option.trim())
      if (!list.has(option)) return refuse('option')
      const plan: OpPlan = { kind: op.kind, key: op.key, option, seed, ...(fromType ? { fromType } : {}) }
      if (op.kind === 'rename-option') {
        const to = nfc(op.to.trim())
        if (!isValidOptionName(to)) return refuse('name')
        // O nome novo vira o valor das notas: a regra da API de valor (`valueCitesImage`).
        if (valueCitesImage(to)) return refuse('name', 'o nome novo citaria imagem do vault')
        if (list.has(to)) return refuse('exists')
        // A cor do hash é a da grafia da linha na tela (a da operação), quando alguma nota a usa.
        const spelling = uses.some(u => u.key === op.key) ? op.key : uses[0]?.key ?? op.key
        // Um nome com cara de data mudaria o tipo inferido do valor de texto, como a edição de valor
        // recusa: na seleção única, e em cada nota que guarda a opção como valor solto.
        const changesType = (key: string, raw: unknown) =>
          resolvePropertyType(key, to, a.config) !== resolvePropertyType(key, raw, a.config)
        if ((format === 'select' && changesType(spelling, option))
          || uses.some(u => !Array.isArray(u.raw) && scalarText(u.key, u.raw, fromType) === option && changesType(u.key, u.raw))) {
          return refuse('name', 'o nome novo mudaria o tipo da propriedade nas notas')
        }
        plan.to = to
        plan.color = chipColor(spelling, option, Object.fromEntries(view.colors(op.key) ?? []))
      }
      return { ok: true, plan }
    }
  }
}

/**
 * Os valores de seleção que as notas do grupo da base usam agora, lidos do disco uma vez: a função
 * devolve os de cada chave (a regra de `usedOptions`). É o que a configuração da base usa para
 * decidir uma mudança, e para mostrar a lista quando o índice do último build (`base-values.json`)
 * já não vale (`lib/property-config.ts`).
 */
export async function groupUsedOptions(vault: VaultConfig, base: string): Promise<(key: string) => string[]> {
  const a = await analyze(vault, base)
  return key => usedOptions(groupKeys(a, key), a.config)
}

/**
 * O texto de um item de lista como o build o mostra e o põe no índice de valores (`listItem`:
 * texto aparado, número e booleano como texto, data como `YYYY-MM-DD`), em NFC; null quando o
 * item não tem texto (vazio, nulo, mapa, lista).
 */
function itemText(item: unknown): string | null {
  const t = listItem(item)
  return typeof t === 'string' ? nfc(t) : null
}

/**
 * O texto de um valor solto (não lista) como o build o põe no índice: no tipo `text` (o declarado,
 * senão o inferido), o valor como texto (`listItem`); num tipo de lista, o texto solto aparado
 * (`tags: foo`); em outro tipo (número, data, checkbox sem declaração de texto), null. `fromType`
 * é o tipo declarado no `types.json` (o do início, no plano).
 */
function scalarText(key: string, raw: unknown, fromType: PropertyType | undefined): string | null {
  const type = fromType ?? inferPropertyType(key, raw)
  if (type === 'text') return itemText(raw)
  if (LIST_PROPERTY_TYPES.has(type) && typeof raw === 'string') return itemText(raw)
  return null
}

// Os valores de uma seleção usados nas notas, como o build os põe no índice de valores: os valores
// soltos (`scalarText`) e os itens das listas (`itemText`), aparados, em NFC, uma vez cada, em ordem
// pt-BR. A linha que o build trava (chave `readonly`, valor aninhado, imagem do vault) não entra, e
// um nome que não serve de opção (vazio, quebra de linha, longo demais) fica de fora.
function usedOptions(uses: readonly { key: string; raw: unknown }[], config: PropertyConfig): string[] {
  const names = new Set<string>()
  for (const { key, raw } of uses) {
    if (isReadonlyProperty(config, key) || isNestedObject(raw) || citesImage(raw)) continue
    const texts = Array.isArray(raw) ? raw.map(itemText) : [scalarText(key, raw, lookupPropertyType(config, key))]
    for (const n of texts) if (n !== null && isValidOptionName(n)) names.add(n)
  }
  return [...names].sort(compareText)
}

// ─── Uma nota ─────────────────────────────────────────────────────────────────

// `value` (só ao trocar o formato): o valor que a nota passa a ter, lido de volta no tipo de destino.
type NotePlan =
  | { kind: 'same' }
  | { kind: 'write'; text: string; lost: boolean; value?: PropertyValue }
  | { kind: 'fail'; reason: string; detail?: string }
/** O valor que uma rodada anterior registrou na pendência antes de escrever a nota. */
type Done = { value: PropertyValue }

const SAME: NotePlan = { kind: 'same' }
const fail = (reason: FailureCode): NotePlan => ({ kind: 'fail', reason })
const fromEdit = (r: EditResult, lost = false): NotePlan =>
  r.ok ? { kind: 'write', text: r.text, lost } : fail(r.reason)

function sameJson(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return nfc(a) === nfc(b)
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]))
  }
  return a === b
}

// Formatos de valor único em texto: ao virar seleção múltipla, o valor é um item só.
const SINGLE_TEXT_FORMATS: ReadonlySet<PropertyFormat> = new Set<PropertyFormat>(['select', 'url', 'email', 'phone'])

// O valor de uma nota como a conversão o recebe. O tipo de partida é o do início (`fromType`, senão o
// inferido), não o do `types.json` de agora: ao Continuar, ele já pode declarar o tipo novo.
function valueAtStart(key: string, raw: unknown, plan: OpPlan): Parameters<typeof convertValue>[0] {
  const type = plan.fromType ?? inferPropertyType(key, raw)
  return { type, value: normalizePropertyValue(type, raw).value as PropertyValue, format: plan.fromFormat }
}

// Os nomes de nota decididos no início, ao trocar para relação.
const planNames = (plan: OpPlan): NoteNames | undefined =>
  plan.links && new Map<string, string | null>([...plan.links, ...(plan.whole ?? []).map(t => [t, null] as const)])

/**
 * O que a operação faz no texto de uma nota. Puro: a prévia e a execução usam o mesmo. `done`, só ao
 * Continuar ou Abandonar, é o que uma rodada interrompida registrou logo antes de escrever a nota.
 * Exportado para os testes.
 *
 * Só a nota que a operação grava se reordena (`plan.order`): as chaves visíveis trocam de lugar
 * entre si, e as escondidas ficam onde estão. Se a reordenação recusar (comentário de coluna 0,
 * âncora, forma que não se reconhece), a nota se grava sem ela.
 */
export function planNote(text: string, plan: OpPlan, done?: Done): NotePlan {
  const r = planEdit(text, plan, done)
  if (r.kind !== 'write' || !plan.order || plan.order.length === 0) return r
  const read = readFrontmatterData(r.text)
  const family = read.ok && noteFamilyFields(read.data).noteType !== null
  const sorted = reorderFrontmatterKeys(r.text, plan.order, k => isHiddenProperty(k, family))
  return sorted.ok ? { ...r, text: sorted.text } : r
}

function planEdit(text: string, plan: OpPlan, done?: Done): NotePlan {
  const read = readFrontmatterData(text)
  let data: Record<string, unknown>
  if (read.ok) data = read.data
  else if (read.reason === 'no-frontmatter') data = {}
  else return fail(read.reason)
  const keys = Object.keys(data)
  const from = variantsOf(keys, plan.key)

  switch (plan.kind) {
    case 'create': {
      if (from.length > 0) return SAME
      const type = plan.toType!
      const value: PropertyValue = type === 'checkbox' ? false : LIST_PROPERTY_TYPES.has(type) ? [] : null
      // `after` ausente da nota: a chave entra depois da última.
      return fromEdit(insertFrontmatterKey(text, plan.key, { type, value }, plan.key))
    }
    case 'rename': {
      const to = plan.to!
      if (foldKey(to) === foldKey(plan.key)) {
        if (from.length > 1) return fail('two-spellings')
        if (from.length === 0 || from[0] === to) return SAME
        return fromEdit(renameFrontmatterKey(text, from[0], to))
      }
      if (from.length > 1) return fail('two-spellings')
      if (variantsOf(keys, to).length > 0) {
        return from.length === 0 ? SAME : fail('new-name-taken')
      }
      if (from.length === 0) return SAME
      return fromEdit(renameFrontmatterKey(text, from[0], to))
    }
    case 'duplicate': {
      if (from.length > 1) return fail('two-spellings')
      if (from.length === 0 || variantsOf(keys, plan.copy!).length > 0) return SAME
      return fromEdit(duplicateFrontmatterKey(text, from[0], plan.copy!))
    }
    case 'delete': {
      if (from.length > 1) return fail('two-spellings')
      if (from.length === 0) return SAME
      return fromEdit(removeFrontmatterKey(text, from[0]), !isEmptyValue(data[from[0]]))
    }
    case 'retype': {
      if (from.length > 1) return fail('two-spellings')
      if (from.length === 0) return SAME
      const key = from[0]
      const raw = data[key]
      if (isNestedObject(raw)) return fail('nested-value')
      const target = plan.toType!
      const onDisk = normalizePropertyValue(target, raw)
      // Nota já no estado final, gravada logo antes de uma queda: tem o valor que a rodada
      // interrompida registrou, em qualquer grafia. Sem isso o Continuar converteria duas vezes
      // (`1e-7` lido como texto viraria vazio; `"2024-01-05"` viraria `05/01/2024`).
      if (done && !onDisk.mismatch && sameJson(onDisk.value, done.value)) return SAME
      if (citesImage(raw)) return fail('image-value')
      const converted = convertValue(valueAtStart(key, raw, plan), plan.format!, planNames(plan))
      if (!onDisk.mismatch && sameJson(onDisk.value, converted.value)) return SAME
      const valid = validateEditValue(target, converted.value)
      if (!valid.ok) return { kind: 'fail', reason: CODE_OF_TEXT.get(valid.error) ?? valid.error }
      // O valor convertido não passa a citar imagem do vault (`introducesImage`): um texto separado
      // nas vírgulas pode dar um item que é caminho de imagem (`y.png, x`), e itens que viram texto
      // podem formar um embed.
      if (introducesImage(raw, valid.value)) return fail('image-value')
      // Os segundos de uma data e hora só se perdem quando o resultado não os tem.
      const lost = converted.lost || (hasSeconds(raw) && !keepsSeconds(raw, valid.value))
      const r = fromEdit(editFrontmatterValue(text, key, { type: target, value: valid.value }), lost)
      if (r.kind !== 'write') return r
      const after = readFrontmatterData(r.text)
      if (!after.ok) return fail(after.reason)
      return { ...r, value: normalizePropertyValue(target, after.data[key]).value as PropertyValue }
    }
    case 'rename-option':
    case 'delete-option':
      return planOptionEdit(text, data, from, plan)
  }
}

// Renomear ou excluir a opção numa nota. Um valor solto igual à opção (`scalarText`) vira o nome
// novo ou fica vazio. Numa lista, só o item da opção (`itemText`) muda: vira o nome novo (ou sai, se
// a nota já tem o nome novo ou se a opção se repete) ou sai, e os outros itens ficam como estão
// escritos (`editListItems`); o item trocado é escrito de novo e perde o comentário de fim de linha.
// Quando a lista não se reescreve item por item (lista em flow, item em várias linhas), ela se
// regrava inteira, em bloco, só se os outros itens forem textos: saem as aspas originais, os
// comentários de dentro da lista (e o da linha da chave) e os espaços nas pontas dos itens, e
// nenhum outro texto muda; senão a nota é falha prevista. Só excluir perde valor.
function planOptionEdit(text: string, data: Record<string, unknown>, from: string[], plan: OpPlan): NotePlan {
  const option = plan.option!
  const to = plan.kind === 'rename-option' ? plan.to! : null
  const holds = (k: string, raw: unknown) =>
    Array.isArray(raw) ? raw.some(item => itemText(item) === option) : scalarText(k, raw, plan.fromType) === option
  if (from.length > 1) return from.some(k => holds(k, data[k])) ? fail('two-spellings') : SAME
  if (from.length === 0) return SAME
  const key = from[0]
  const raw = data[key]
  if (!holds(key, raw)) return SAME
  if (!Array.isArray(raw)) {
    return fromEdit(editFrontmatterValue(text, key, { type: 'text', value: to }), to === null)
  }
  if (isNestedObject(raw)) return fail('nested-value')
  const texts = raw.map(itemText)
  const edits = new Map<number, string | null>()
  let placed = to === null || texts.some(t => t === to)
  texts.forEach((t, i) => {
    if (t !== option) return
    edits.set(i, placed ? null : to)
    placed = true
  })
  // A lista que a nota fica não passa a citar imagem do vault (`introducesImage`): itens que,
  // colados, formam um embed (dois nomes de opção, ou um item que sai do meio).
  const after = texts.flatMap((t, i) => (!edits.has(i) ? [t] : edits.get(i) == null ? [] : [edits.get(i)]))
  if (introducesImage(texts, after)) return fail('image-value')
  const r = editListItems(text, key, edits)
  if (r.ok || r.reason !== 'unsupported') return fromEdit(r, to === null)
  // A lista inteira de novo, em bloco: só quando os outros itens são textos. Saem as aspas, os
  // comentários de dentro da lista e os espaços nas pontas; o texto dos itens não muda.
  if (!raw.every((item, i) => edits.has(i) || (typeof item === 'string' && item.trim() !== ''))) {
    return fail('list-not-rewritable')
  }
  const next = raw.flatMap((item, i) => {
    if (!edits.has(i)) return [(item as string).trim()]
    const v = edits.get(i)
    return v === null || v === undefined ? [] : [v]
  })
  return fromEdit(editFrontmatterValue(text, key, { type: 'multitext', value: next }), to === null)
}

export interface NoteBytes {
  abs: string
  /** O caminho do disco, sem `.md`: a caixa pode ter mudado desde que o grupo foi congelado. */
  path: string
  bytes: Buffer
}

/** Os bytes da nota; null = ela não está no disco, ou o scanner não a visitaria. */
export async function readNoteBytes(vaultPath: string, p: string, ig: VaultIgnore): Promise<NoteBytes | null> {
  const file = scannedVaultFile(vaultPath, `${p}.md`, ig)
  return file && { abs: file.abs, path: file.rel.slice(0, -3), bytes: await overLocks(() => fsp.readFile(file.abs)) }
}

// Devolve a nota lida ou, quando não dá, o código da falha (`failed`).
async function readNote(
  vaultPath: string,
  p: string,
  ig: VaultIgnore,
): Promise<(NoteBytes & { text: string }) | { failed: FailureCode }> {
  const note = await readNoteBytes(vaultPath, p, ig)
  if (!note) return { failed: 'note-missing' }
  try {
    return { ...note, text: decodeUtf8(note.bytes) }
  } catch {
    return { failed: 'note-not-utf8' }
  }
}

type NoteOutcome = { kind: 'same' } | { kind: 'written' } | { kind: 'fail'; reason: string; detail?: string }

interface NoteContext extends RunContext {
  history: OperationHistory
  /** O que a rodada interrompida tinha registrado (`PendingOperation.writing`). */
  done: Map<string, Done>
  /** Registra na pendência a nota que vai ser escrita; `false` = não gravou, e a nota não se escreve. */
  recordWrite(p: string, value: PropertyValue): Promise<boolean>
}

async function applyToNote(ctx: NoteContext, p: string): Promise<NoteOutcome> {
  const meta = { source: 'operation', ...authorOf(ctx.pending, ctx.by), operationId: ctx.pending.id } as const
  try {
    for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
      const note = await readNote(ctx.vault.path, p, ctx.ig)
      if ('failed' in note) return { kind: 'fail', reason: note.failed }
      const r = planNote(note.text, ctx.plan, ctx.done.get(p))
      if (r.kind === 'same') await ctx.history.seen(note.path, note.bytes)
      if (r.kind !== 'write') return r
      if (r.value !== undefined && !(await ctx.recordWrite(p, r.value))) {
        return { kind: 'fail', reason: 'pending-not-saved' satisfies FailureCode }
      }
      const content = Buffer.from(r.text, 'utf8')
      const write = () => replaceFileIfUnchanged(note.abs, content, note.bytes, () => opHooks.beforeCommit(p))
      const replaced = await captured(ctx.vault.path, note.path, note.bytes, content, meta, write, 'later', ctx.history.lose)
      if (replaced) {
        ctx.history.wrote(note.path)
        state().noteWrites.set(path.resolve(ctx.vault.path), Date.now())
        return { kind: 'written' }
      }
    }
    return { kind: 'fail', reason: 'note-changed' satisfies FailureCode }
  } catch (e) {
    return { kind: 'fail', ...failureOf(e) }
  }
}

// ─── Prévia ───────────────────────────────────────────────────────────────────

// Sobre os bytes que a análise já leu.
// `failing`: as notas em que a execução falharia (frontmatter que não se lê, a chave em duas
// grafias, uma edição recusada, bytes que não são UTF-8, a nota que sumiu). As que não se leram não
// estão em `a.notes`: contam em `skipped`.
async function countNotes(a: Analysis, plan: OpPlan): Promise<Pick<OpPreview, 'changed' | 'lost' | 'failing' | 'relation'>> {
  const names = planNames(plan)
  const relation = { links: 0, linked: 0, loose: 0 }
  let changed = 0
  let lost = 0
  let failing = 0
  const pause = slicer()
  for (const p of a.notes) {
    await pause()
    const bytes = a.bytes.get(p)
    if (!bytes || !scannedVaultFile(a.vault.path, `${p}.md`, a.ig)) {
      failing++
      continue
    }
    let text: string
    try {
      text = decodeUtf8(bytes)
    } catch {
      // Não é UTF-8 válido: não muda, e entra nas falhas na execução.
      failing++
      continue
    }
    const r = planNote(text, plan)
    if (r.kind === 'write') {
      changed++
      if (r.lost) lost++
    } else if (r.kind === 'fail') failing++
    if (!names || r.kind === 'fail') continue
    const fm = a.listed.get(p) ?? {}
    for (const k of variantsOf(Object.keys(fm), plan.key)) {
      for (const item of relationItems(valueAtStart(k, fm[k], plan), names)) {
        relation[isNoteItem(item) ? 'links' : names.get(foldKey(item)) ? 'linked' : 'loose']++
      }
    }
  }
  return { changed, lost, failing, ...(names ? { relation } : {}) }
}

// Notas fora do grupo com a chave: toda `.md` do vault, como em `outsideTypes`.
function outsideCount(a: Analysis, key: string): number {
  const inGroup = new Set(a.group.notes)
  let n = 0
  for (const [p, fm] of a.everyNote) if (!inGroup.has(p) && variantsOf(Object.keys(fm), key).length > 0) n++
  return n
}

function warningsFor(a: Analysis, key: string): OpPreview['warnings'] {
  const f = foldKey(key)
  const out: OpPreview['warnings'] = []
  if (a.group.formulaKeys.some(k => foldKey(k) === f)) out.push('formula')
  if (a.group.viewFilterKeys.some(k => foldKey(k) === f)) out.push('view-filter')
  return out
}

// Renomear e apagar mexem no `.base`; quando a edição dele não conferiria (uma forma que o
// remendo não reescreve com segurança), a prévia avisa: as notas mudam e o `.base` vira falha.
function baseFileEditable(a: Analysis, plan: OpPlan): boolean {
  if (plan.kind !== 'rename' && plan.kind !== 'delete') return true
  const text = a.bases.texts.get(a.base)
  if (text === null || text === undefined) return false
  return (plan.kind === 'rename' ? renameBaseKey(text, plan.key, plan.to!) : removeBaseKey(text, plan.key)).ok
}

function skippedOf(a: Analysis): OpPreview['skipped'] {
  const out: OpPreview['skipped'] = []
  if (a.conflicts > 0) out.push({ reason: 'conflict', count: a.conflicts })
  if (a.hidden > 0) out.push({ reason: 'hidden', count: a.hidden })
  if (a.unread.size > 0) out.push({ reason: 'unreadable', count: a.unread.size })
  return out
}

/**
 * O que impede uma mudança só de configuração na base `base`: `'base'` quando há operação em
 * andamento ou parada nela (ou numa base que não se sabe); `'running'` quando há uma rodando neste
 * processo noutra base, que segura a fila do vault até o fim e faria a mudança esperar por ela
 * inteira. Pergunta-se fora da fila e de novo dentro dela (`inLock`), onde só a pendência em disco
 * conta: uma reserva deste processo, então atrás na fila, ainda não fez nada.
 */
export async function operationBlocksConfig(
  slug: string, base: string, inLock = false,
): Promise<'base' | 'running' | null> {
  const same = (b: string | undefined) => b === undefined || b === base || foldKey(b) === foldKey(base)
  const slot = state().slots.get(slug)
  // Uma que ainda analisa o vault não tem base: não se sabe se é esta, e o vault está ocupado.
  if (!inLock && slot?.running) return slot.status.base !== undefined && same(slot.status.base) ? 'base' : 'running'
  let read: PendingRead
  try {
    read = await readPending(slug)
  } catch {
    return 'base' // presa além das tentativas: não se sabe de que base é
  }
  if (read.kind === 'none') return null
  if (read.kind === 'malformed') return 'base'
  return same(read.pending.base) ? 'base' : null
}

// A pendência ou a operação em memória que impede começar outra. `self`: a reserva de quem
// pergunta, que não conta.
export async function busyRefusal(slug: string, self?: Slot): Promise<{ code: RefusalCode } | null> {
  const slot = state().slots.get(slug)
  if (slot?.running && slot !== self) return { code: 'running' }
  const code = await pendingRefusal(slug)
  return code && { code }
}

/**
 * A pendência em disco: `'running'` = de outro processo, vivo; `'pending'` = parada, ou que não se
 * lê. Dentro da fila do vault é só ela que conta: uma reserva deste processo está atrás na fila.
 */
export async function pendingRefusal(slug: string): Promise<'running' | 'pending' | null> {
  try {
    const read = await readPending(slug)
    if (read.kind === 'none') return null
    if (read.kind === 'ok' && read.pending.owner !== state().id && !isStale(read.pending)) return 'running'
  } catch {
    // Presa além das tentativas: nada começa por cima dela.
  }
  return 'pending'
}

async function buildPreview(a: Analysis, op: PropertyOp, busy: { code: RefusalCode } | null): Promise<{ preview: OpPreview; plan?: OpPlan }> {
  const decision = decide(a, op)
  const key = op.kind === 'create' ? normalizeKeyName(op.key) : op.key
  const base: OpPreview = {
    total: a.notes.length,
    changed: 0,
    lost: 0,
    failing: 0,
    outside: outsideCount(a, key),
    skipped: skippedOf(a),
    warnings: op.kind === 'create' || op.kind === 'duplicate' ? [] : warningsFor(a, op.key),
  }
  if (decision.ok) {
    Object.assign(base, await countNotes(a, decision.plan))
    if (!baseFileEditable(a, decision.plan)) base.warnings.push('base-file')
  }
  if (busy) base.refusal = { code: busy.code }
  else if (!decision.ok) base.refusal = { code: decision.code, ...(decision.detail ? { detail: decision.detail } : {}) }
  return { preview: base, plan: decision.ok ? decision.plan : undefined }
}

/** O ensaio da operação: nada se grava. Funciona com `manageProperties` desligado. */
export async function previewOperation(vault: VaultConfig, base: string, op: PropertyOp): Promise<OpPreview> {
  const a = await analyze(vault, base)
  return (await buildPreview(a, op, await busyRefusal(vault.slug))).preview
}

// ─── Estado ───────────────────────────────────────────────────────────────────

export interface Slot {
  running: boolean
  status: OpStatus
  done: Promise<OpStatus> | null
  rebuild: Promise<RebuildResult> | null
  /**
   * A identidade da pendência em que o slot age, depois de conferida: o `id` dela, `null` para a
   * pendência sem identidade (antiga ou ilegível), `undefined` enquanto não se sabe (antes de a
   * pendência existir ou de ser lida). Não sai do `status`: o do Abandonar não traz `id`.
   */
  target?: string | null
}

interface OpsState {
  /** Esta instância do processo; vai na pendência como dona. */
  id: string
  slots: Map<string, Slot>
  /** Por vault (caminho resolvido), o momento da última nota que uma operação gravou. */
  noteWrites: Map<string, number>
}

// Em `globalThis` pelo mesmo motivo do estado do build (`lib/rebuild.ts`).
const STATE_KEY = Symbol.for('vault-viewer.property-ops')
type GlobalWithOps = typeof globalThis & { [STATE_KEY]?: OpsState }

export function state(): OpsState {
  const g = globalThis as GlobalWithOps
  const s = (g[STATE_KEY] ??= { id: randomUUID(), slots: new Map(), noteWrites: new Map() })
  // Um estado criado por uma versão anterior do módulo (recarga no dev) não tem o campo.
  s.noteWrites ??= new Map()
  return s
}

/**
 * O momento da última nota que uma operação deste processo gravou no vault, ou null. Um build que
 * começou antes dele (ou no mesmo instante) não viu a nota: o índice de valores dele ainda traz o
 * valor que a operação tirou (uma opção excluída ou renomeada).
 */
export function opNotesWrittenAt(vaultPath: string): number | null {
  return state().noteWrites.get(path.resolve(vaultPath)) ?? null
}

const IDLE: OpStatus = { state: 'idle', done: 0, written: 0, total: 0, failures: [] }

export function statusOf(p: PendingOperation, st: OpStatus['state']): OpStatus {
  return {
    state: st,
    ...(p.id !== undefined ? { id: p.id } : {}),
    base: p.base,
    op: p.op as unknown as PropertyOp,
    done: p.notes.length - p.remaining.length,
    written: p.written.length,
    total: p.notes.length,
    failures: p.failures.map(f => ({ ...f })),
    ...undoStatus(p),
    ...(st === 'incomplete' && p.preparing && p.undoOf !== undefined && { preparing: true as const }),
  }
}

function undoStatus({ undoOf, undo, notes, remaining }: PendingOperation): Partial<OpStatus> {
  if (undoOf === undefined || !undo) return {}
  return {
    undoOf,
    back: notes.length - remaining.length - undo.kept.length - undo.deleted.length,
    kept: undo.kept.length,
    keptNotes: undo.kept.map(k => ({ ...k })),
    deleted: undo.deleted.length,
    files: undo.files.map(({ file, result, partial, reason, dropsSettings }) => ({
      file, result, ...(partial && { partial }), ...(reason && { reason }), ...(dropsSettings && { dropsSettings }),
    })),
  }
}

const copyStatus = (s: OpStatus): OpStatus => ({
  ...s,
  failures: s.failures.map(f => ({ ...f })),
  ...(s.keptNotes && { keptNotes: s.keptNotes.map(k => ({ ...k })) }),
  ...(s.files && { files: s.files.map(f => ({ ...f })) }),
})

/** O estado da operação do vault: em andamento, parada (pendência sem dono vivo), ou a última. */
export function getOperation(slug: string): OpStatus {
  const slot = state().slots.get(slug)
  if (slot?.running) return copyStatus(slot.status)
  const read = readPendingSync(slug)
  if (read.kind === 'malformed') return { state: 'incomplete', done: 0, written: 0, total: 0, failures: [] }
  if (read.kind === 'ok') {
    const p = read.pending
    return statusOf(p, p.owner !== state().id && !isStale(p) ? 'running' : 'incomplete')
  }
  return slot ? copyStatus(slot.status) : { ...IDLE, failures: [] }
}

/**
 * Marca opaca da última operação reservada no vault por este processo: muda a cada início que
 * passa da reserva. Quem espera na fila do vault compara a de antes com a de depois para saber
 * se uma operação começou (e talvez terminou) enquanto esperava.
 */
export function operationToken(slug: string): object | undefined {
  return state().slots.get(slug)
}

/** Há operação de estrutura rodando neste processo no vault (pendência em disco não conta). */
export function operationRunning(slug: string): boolean {
  return state().slots.get(slug)?.running === true
}

/** Espera a operação do vault que está rodando neste processo terminar (script e testes). */
export function operationDone(slug: string): Promise<OpStatus> {
  return state().slots.get(slug)?.done ?? Promise.resolve(getOperation(slug))
}

/** O build pedido pela última operação do vault neste processo (o script espera por ele). */
export function operationRebuild(slug: string): Promise<RebuildResult> | null {
  return state().slots.get(slug)?.rebuild ?? null
}

// Reserva o vault neste processo, de forma síncrona: duas chamadas seguidas não passam juntas.
// `expected` é a identidade que a pessoa viu (Continuar e Abandonar): com outra operação rodando
// aqui, de identidade conhecida e diferente, a recusa é `other-operation`, não `running`.
function reserve(slug: string, expected?: string | null): Slot {
  const slots = state().slots
  const current = slots.get(slug)
  if (current?.running) {
    const other = expected !== undefined && current.target !== undefined && current.target !== expected
    throw new OperationRefused(other ? 'other-operation' : 'running')
  }
  const slot: Slot = { running: true, status: { state: 'running', done: 0, written: 0, total: 0, failures: [] }, done: null, rebuild: null }
  slots.set(slug, slot)
  return slot
}

// Roda `body` na fila do vault com o vault reservado. Devolve o status assim que `body` chama
// `started` (a operação segue em segundo plano), ou o erro, se vier antes.
export function launch(
  vault: VaultConfig,
  body: (slot: Slot, started: (s: OpStatus) => void) => Promise<OpStatus>,
  expected?: string | null,
): Promise<OpStatus> {
  if (!vault.manageProperties) return Promise.reject(new OperationRefused('disabled'))
  const slots = state().slots
  const previous = slots.get(vault.slug)
  let slot: Slot
  let wasStarted = false
  try {
    slot = reserve(vault.slug, expected)
  } catch (e) {
    return Promise.reject(e)
  }
  return new Promise<OpStatus>((resolve, reject) => {
    slot.done = withVaultLock(vault.slug, async () => {
      try {
        const result = await body(slot, s => {
          wasStarted = true
          slot.status = s
          resolve(copyStatus(s))
        })
        slot.status = result
        resolve(copyStatus(result))
        return copyStatus(result)
      } catch (e) {
        // Recusa (ou erro) antes de começar: o vault volta ao estado de antes, com o resultado da
        // operação anterior quando havia, em vez de ficar `running`.
        if (!wasStarted && slots.get(vault.slug) === slot) {
          if (previous) slots.set(vault.slug, previous)
          else slots.delete(vault.slug)
        }
        reject(e)
        throw e
      } finally {
        slot.running = false
      }
    })
    // Quem quer o erro depois do início espera por `operationDone`.
    slot.done.catch(() => undefined)
  })
}

// ─── Execução ─────────────────────────────────────────────────────────────────

interface RunContext {
  vault: VaultConfig
  /** `null` só ao Abandonar com a configuração que não se lê. */
  config: PropertyConfig | null
  ig: VaultIgnore
  allBases: string[]
  plan: OpPlan
  pending: PendingOperation
  slot: Slot
  /** As que não se leram na análise, com o motivo: não se aplicam. Ausente (Continuar): confere antes. */
  unread?: Map<string, Unread>
  /** Quem pediu a rodada; ausente = quem começou. */
  by?: Author
}

// A pendência ainda é deste dono? Ausente ou de outro dono, não. Uma que não se lê (JSON pela
// metade) depois das releituras de `readPending` ainda é: só o dono a regrava. Lança quando o
// Windows a segura além das tentativas.
export async function stillOwner(slug: string, owner: string): Promise<boolean> {
  const read = await readPending(slug)
  return read.kind === 'malformed' || (read.kind === 'ok' && read.pending.owner === owner)
}

// Antes de cada gravação, confere que a pendência ainda é desta rodada: um bloqueio longo do
// processo deixa o carimbo velho, e outro processo pode tê-la assumido ou apagado (Abandonar).
// Perdida, nada mais se grava (nem ela é recriada) e `lost` fica ligado; a rodada para antes da
// próxima nota e da configuração. Uma trava que passa das tentativas não é perda: aquela gravação
// falha com aviso, e a seguinte tenta de novo. Depois que a rodada termina ou lança (`closed`), um
// `persist` atrasado do timer não grava mais nada. Devolve se gravou.
export function persistQueue(slug: string, pending: PendingOperation) {
  let chain: Promise<boolean> = Promise.resolve(true)
  const persist = (): Promise<boolean> => {
    const snapshot = { ...pending, stamp: Date.now() }
    pending.stamp = snapshot.stamp
    chain = chain
      .then(async () => {
        if (persist.lost || persist.closed) return false
        if (!(await stillOwner(slug, snapshot.owner))) {
          persist.lost = true
          return false
        }
        if (persist.closed) return false
        await writePending(slug, snapshot)
        return true
      })
      .catch(e => {
        console.warn(`[properties] pendência não gravada: ${yamlString(slug)} (${codeOf(e) || 'erro'})`)
        return false
      })
    return chain
  }
  persist.lost = false
  persist.closed = false
  const timer = setInterval(() => void persist(), STAMP_EVERY_MS)
  timer.unref?.()
  /** Para o carimbo e espera a gravação em curso. */
  persist.close = async () => {
    clearInterval(timer)
    persist.closed = true
    await chain
  }
  return persist
}

export const OWNERSHIP_LOST = 'Outro processo assumiu a operação parada; esta rodada parou'

// A nota usa a chave? Uma de frontmatter ilegível (YAML quebrado, chave repetida, outro motor) que
// a cita numa linha de coluna 0 do bloco cru também conta: o Obsidian pode lê-la.
export function noteUsesKey(n: Pick<VaultNote, 'frontmatter' | 'block'>, key: string): boolean {
  return variantsOf(Object.keys(n.frontmatter), key).length > 0 || (n.block !== undefined && blockCites(n.block, key))
}

// Alguma `.md` do vault (escondidas e `_comments/` inclusive, que o Obsidian também vê) usa a chave? A
// que não se lê conta como uso.
async function keyUsedInVault(vaultPath: string, key: string): Promise<boolean> {
  for await (const n of vaultNotes(vaultPath)) if (n.unread !== undefined || noteUsesKey(n, key)) return true
  return false
}

type KeyContext = Pick<RunContext, 'vault' | 'config' | 'allBases'> & { base: string }

/**
 * As bases que gerem a chave, sem a `ctx.base`. Sem a configuração lida, ela se lê aqui; se não se
 * lê, lança: não dá para saber.
 */
export async function otherBasesWith(ctx: KeyContext, key: string): Promise<string[]> {
  const config = ctx.config ?? (await readPropertyConfig(ctx.vault.path))
  return ctx.allBases.filter(b => b !== ctx.base && baseView(config, b, ctx.allBases).declared(key) !== undefined)
}

// Alguma `.md` do vault usa a chave, ou outra base a gere?
const keyInUse = async (ctx: KeyContext, key: string): Promise<boolean> =>
  (await keyUsedInVault(ctx.vault.path, key)) || (await otherBasesWith(ctx, key)).length > 0

const RAW_KEY_RE = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#:'"\-?][^:]*?))[ \t]*:(?:[ \t]|$)/

function blockCites(block: string, key: string): boolean {
  const f = foldKey(key)
  return block.split('\n').some(line => {
    const k = RAW_KEY_RE.exec(line)
    if (!k) return false
    const name = k[1] ?? (k[2] !== undefined ? k[2].replace(/''/g, "'") : k[3])
    return foldKey(name.trim()) === f
  })
}

async function rewriteBaseFile(
  vault: VaultConfig, base: string, edit: (text: string) => { ok: true; text: string } | { ok: false }, onReplace: OnReplace,
): Promise<void> {
  const abs = path.join(vault.path, ...base.split('/'))
  for (let attempt = 0; attempt < MAX_EDIT_ATTEMPTS; attempt++) {
    let bytes: Buffer
    try {
      bytes = await overLocks(() => fsp.readFile(abs))
    } catch (e) {
      if (codeOf(e) === 'ENOENT') throw new PropertyError(404, BASE_MISSING)
      throw e
    }
    let text: string
    try {
      text = decodeUtf8(bytes)
    } catch {
      throw new PropertyError(422, BASE_NOT_UTF8)
    }
    const r = edit(text)
    if (!r.ok) throw new PropertyError(422, BASE_UNSAFE)
    if (r.text === text) return
    const content = Buffer.from(r.text, 'utf8')
    if (await replaceFileIfUnchanged(abs, content, bytes)) {
      onReplace(bytes, content)
      return
    }
  }
  throw new PropertyError(409, BASE_CHANGED)
}

/** A falha é de um arquivo de configuração (o `.base`, o `types.json`, o `.vaultwright`), não de uma nota? */
export const isConfigFailure = (status: Pick<OpStatus, 'base'>, failure: { path: string }): boolean =>
  failure.path === status.base || failure.path === TYPES_FILE || failure.path === CONFIG_FILE

type ConfigContext = Omit<RunContext, 'pending' | 'slot'> & { base: string; history: OperationHistory }
/** `transient`: passa sozinha, então vale tentar de novo. */
type ConfigFailure = PendingFailure & { transient: boolean }

// Falhas do sistema que passam sozinhas: disco cheio, descritores esgotados, entrada e saída, rede.
const TRANSIENT_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE', 'EIO', 'EAGAIN', 'ETIMEDOUT', 'UNKNOWN'])

// Passa sozinha: arquivo preso por outro programa, 409 de quem muda o arquivo ao mesmo tempo, ou uma das
// falhas do sistema acima. Falta de permissão (arquivo ou pasta) não passa, e dá EPERM/EACCES como
// algumas travas: arquivo preso dá EBUSY ao abrir, e só o `rename` do Windows por cima de um arquivo
// aberto dá EPERM; aí quem decide é abrir o arquivo para gravar, que a permissão (ou o somente leitura)
// também nega.
function isTransient(e: unknown, abs: string): boolean {
  if (e instanceof PropertyError && e.status === 409) return true
  if (TRANSIENT_CODES.has(codeOf(e)) || (e instanceof Error && TRANSIENT_CODES.has(codeOf(e.cause)))) return true
  const lock = isLocked(e) ? e : e instanceof Error && isLocked(e.cause) ? e.cause : undefined
  if (lock === undefined) return false
  if (codeOf(lock) === 'EBUSY') return true
  if (process.platform !== 'win32' || (lock as NodeJS.ErrnoException).syscall !== 'rename') return false
  try {
    fs.closeSync(fs.openSync(abs, 'r+'))
    return true
  } catch (denied) {
    return codeOf(denied) !== 'EPERM' && codeOf(denied) !== 'EACCES'
  }
}

async function configStep(vault: VaultConfig, file: string, fn: () => Promise<unknown>): Promise<ConfigFailure[]> {
  try {
    await fn()
    return []
  } catch (e) {
    return [{ path: file, ...failureOf(e), transient: isTransient(e, path.join(vault.path, ...file.split('/'))) }]
  }
}

const publicFailures = (failures: readonly ConfigFailure[]): PendingFailure[] => failures.map(f => ({ path: f.path, reason: f.reason, ...(f.detail !== undefined ? { detail: f.detail } : {}) }))

// A operação que tira a chave das notas (excluir, e renomear para outra chave).
const leavesKey = (plan: OpPlan): boolean =>
  plan.kind === 'delete' || (plan.kind === 'rename' && foldKey(plan.to!) !== foldKey(plan.key))

// A declaração do nome velho no `types.json` sai (renomear, excluir) quando ninguém mais usa a chave.
async function dropsOldType(ctx: ConfigContext): Promise<boolean> {
  return leavesKey(ctx.plan) && !(await keyInUse(ctx, ctx.plan.key))
}

// O passo do `types.json`: `change` (o que a operação declara) e a saída da declaração velha. A que
// ficou porque não deu para decidir é uma falha, depois de o resto do passo estar gravado.
async function typesStep(ctx: ConfigContext, change?: (t: MutableTypes) => void): Promise<void> {
  let undecided: unknown
  const unused = await dropsOldType(ctx).catch((e: unknown) => {
    undecided = e
    return false
  })
  if (!change && !unused && undecided === undefined) return
  let left = false
  await updateObsidianTypes(ctx.vault.path, t => {
    change?.(t)
    if (unused) t.remove(ctx.plan.key)
    left = t.get(ctx.plan.key) !== undefined
  }, ctx.history.replaced('types'))
  if (undecided !== undefined && left) throw undecided
}

/**
 * O que falta da configuração já gravada (Continuar e Abandonar): só a declaração velha do
 * `types.json`, que ficou enquanto uma nota que falhou ainda usava a chave.
 */
function finishConfig(vault: VaultConfig, context: () => Promise<ConfigContext>): Promise<ConfigFailure[]> {
  return configStep(vault, TYPES_FILE, async () => typesStep(await context()))
}

// Sem o `.base` no disco, a entrada que já existe se atualiza, mas nenhuma nasce: ela seria órfã e
// travaria as operações das bases sem entrada.
async function checkEntryTarget(ctx: ConfigContext): Promise<void> {
  try {
    await fsp.stat(path.join(ctx.vault.path, ...ctx.base.split('/')))
    return
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') return
  }
  const { file } = await readVaultwright(ctx.vault.path)
  const entries = Object.keys(file.bases).filter(k => {
    const v: unknown = file.bases[k]
    return typeof v === 'object' && v !== null && !Array.isArray(v)
  })
  if (matchBaseEntry(entries, ctx.base, ctx.allBases) === undefined) throw new PropertyError(404, BASE_MISSING)
}

// A semente das opções quando a configuração só se grava ao Continuar ou ao Abandonar: a do plano
// mais os valores que as notas do grupo usam agora (as que a rodada já mudou e as que mudaram fora
// dela), em NFC, sem repetir, em ordem pt-BR. O nome novo de um renomear não entra: ele vem da
// própria opção renomeada. Sem conseguir ler o grupo, fica a do plano.
async function resumedSeed(ctx: ConfigContext): Promise<string[]> {
  const { plan } = ctx
  const names = new Set(plan.seed!)
  try {
    for (const n of (await groupUsedOptions(ctx.vault, ctx.base))(plan.key)) names.add(n)
  } catch {
    // Fica a semente do plano.
  }
  if (plan.to !== undefined) names.delete(plan.to)
  return [...names].sort(compareText)
}

/**
 * A configuração da operação, idempotente. Cada passo que falha vira uma falha com o arquivo.
 * `resumed`: a configuração se grava ao Continuar ou ao Abandonar (a semente das opções muda).
 * `again`: uma rodada anterior já pode tê-la gravado (`startConfig`).
 */
async function applyConfig(ctx: ConfigContext, resumed: boolean, again: boolean): Promise<ConfigFailure[]> {
  const { vault, plan, base } = ctx
  const failures: ConfigFailure[] = []
  const step = async (file: string, fn: () => Promise<unknown>) => {
    failures.push(...(await configStep(vault, file, fn)))
  }

  if (plan.kind === 'rename' || plan.kind === 'delete') {
    await step(base, () =>
      rewriteBaseFile(
        vault,
        base,
        text => (plan.kind === 'rename' ? renameBaseKey(text, plan.key, plan.to!) : removeBaseKey(text, plan.key)),
        ctx.history.replaced('base'),
      ),
    )
  }

  // As opções não mudam o tipo de nada: o `types.json` fica.
  const option = plan.kind === 'rename-option' || plan.kind === 'delete-option'
  if (!option) await step(TYPES_FILE, () =>
    typesStep(ctx, t => {
      switch (plan.kind) {
        case 'create':
        case 'retype':
          t.set(plan.key, plan.toType!)
          break
        case 'rename':
          if (!leavesKey(plan)) break
          if (plan.fromType) t.set(plan.to!, plan.fromType)
          else if (plan.dropType) t.remove(plan.to!)
          break
        case 'duplicate':
          if (plan.fromType) t.set(plan.copy!, plan.fromType)
          else if (plan.dropType) t.remove(plan.copy!)
          break
      }
    }),
  )

  await step(CONFIG_FILE, async () => {
    await checkEntryTarget(ctx)
    const seed = option ? (resumed ? await resumedSeed(ctx) : plan.seed!) : []
    // Uma troca do arquivo que devolve erro pode ter valido: a repetição encontra o que ela mesma gravou.
    let mayBeDone = again
    await updateVaultwright(
      vault,
      base,
      b => {
        switch (plan.kind) {
          case 'create':
            b.appendToOrder(plan.key)
            if (plan.relation) b.setRelation(plan.key, plan.relation)
            else b.setFormat(plan.key, plan.format!)
            break
          case 'rename':
            b.renameKey(plan.key, plan.to!)
            break
          case 'duplicate':
            b.duplicateKey(plan.key, plan.copy!)
            break
          case 'retype':
            if (plan.relation) b.setRelation(plan.key, plan.relation)
            else b.setFormat(plan.key, plan.format!)
            if (plan.options && plan.options.length > 0) b.ensureOptions(plan.key, plan.options)
            break
          case 'delete':
            b.removeKey(plan.key)
            break
          case 'rename-option':
            b.fillOptions(plan.key, seed)
            b.renameOption(plan.key, plan.option!, plan.to!, plan.color!, mayBeDone)
            break
          case 'delete-option':
            b.fillOptions(plan.key, seed)
            b.removeOption(plan.key, plan.option!)
            break
        }
        mayBeDone = true
      },
      undefined,
      ctx.allBases,
      ctx.history.replaced('config'),
    )
  })
  return failures
}

// Marca na pendência que a configuração vai começar a ser gravada (quem chama grava a pendência em
// seguida). Devolve se uma rodada anterior já a tinha marcado.
function startConfig(pending: PendingOperation): boolean {
  const again = pending.configStarted === true
  pending.configStarted = true
  return again
}

// O `.vaultwright` recusado antes da troca (`write-error` é o erro do disco, que pode ter vindo depois
// dela) não tem nada desta operação: a marca desta rodada sai.
function settleConfig(pending: PendingOperation, again: boolean, failures: readonly ConfigFailure[]): void {
  if (!again && failures.some(f => f.path === CONFIG_FILE && f.reason !== 'write-error')) delete pending.configStarted
}

function describe(plan: OpPlan): string {
  switch (plan.kind) {
    case 'create':
    case 'retype':
      return `${plan.kind} ${yamlString(plan.key)} ${yamlString(plan.format!)}${plan.relation ? ` ${yamlString(plan.relation.target)}` : ''}`
    case 'rename':
      return `rename ${yamlString(plan.key)} ${yamlString(plan.to!)}`
    case 'duplicate':
      return `duplicate ${yamlString(plan.key)} ${yamlString(plan.copy!)}`
    case 'delete':
      return `delete ${yamlString(plan.key)}`
    case 'rename-option':
      return `rename-option ${yamlString(plan.key)} ${yamlString(plan.option!)} ${yamlString(plan.to!)}`
    case 'delete-option':
      return `delete-option ${yamlString(plan.key)} ${yamlString(plan.option!)}`
  }
}

/** Quem pediu uma rodada: o id é sempre o da conta de `username`, e falta quando não se sabe (o script). */
export type Author = Pick<PendingOperation, 'username' | 'userUid'>

/** O autor do que a rodada grava. Os dois campos saem da mesma pessoa. */
export const authorOf = (pending: PendingOperation, by: Author | undefined): Author => {
  const { username, userUid } = by ?? pending
  return { username, userUid }
}

const askedBy = ({ username, userUid }: Partial<Author>): Author | undefined =>
  username === undefined ? undefined : { username, userUid }

// Fim de uma rodada (início, Continuar, Abandonar): uma linha de log e um build só.
// `by`: quem pediu esta rodada (Continuar e Abandonar, pela tela ou pelo `--user` do script); sem ele, quem começou a operação.
export function finishRun(
  vault: VaultConfig, slot: Slot, pending: PendingOperation, plan: OpPlan | null, what: string, failures: number, by?: Author,
): void {
  console.log(
    `[properties] ${what} ${yamlString(authorOf(pending, by).username)} ${yamlString(vault.slug)} ${yamlString(pending.base)} ${plan ? describe(plan) : '(plano ilegível)'} ` +
      `${pending.written.length}/${pending.notes.length} falhas ${failures}`,
  )
  // `wait`: quem lê este build (o script) recebe o resultado do build que cobre a operação, mesmo
  // quando ele fica para o fim da folga ou para depois de um build que já rodava.
  slot.rebuild = runRebuild(vault.slug, { first: pending.written.slice(0, 20), wait: true })
  slot.rebuild.catch(() => undefined)
}

// As notas que não se leram na análise, conferidas de novo (Continuar e Abandonar): a que se lê e é do
// grupo segue como as outras; a que se lê e não é, ou sumiu, sai da operação (`out`); a que ainda não
// se lê fica com o motivo (`failed`), e assim todas quando não dá para conferir a base.
async function recheckUnread(vault: VaultConfig, pending: PendingOperation): Promise<{ failed: Map<string, Failed>; out: Set<string> }> {
  const failed = new Map<string, Failed>()
  const out = new Set<string>()
  const list = (pending.unread ?? []).filter(p => pending.remaining.includes(p))
  if (list.length === 0) return { failed, out }
  let a: Analysis
  try {
    a = await analyze(vault, pending.base)
  } catch (e) {
    const why: Failed = e instanceof PropertyError ? failureOf(e) : { reason: 'recheck-failed' satisfies FailureCode }
    return { failed: new Map(list.map(p => [p, why])), out }
  }
  const inGroup = new Set(a.notes)
  for (const p of list) {
    if (!a.group.supported) failed.set(p, { reason: 'unsupported-base' satisfies FailureCode })
    else if (a.unread.has(p)) failed.set(p, a.unread.get(p)!)
    else if (!inGroup.has(p)) out.add(p)
  }
  return { failed, out }
}

const setUnread = (pending: PendingOperation, paths: string[]): void => {
  if (paths.length > 0) pending.unread = paths
  else delete pending.unread
}

/** Confere as não lidas e põe o resultado na pendência. Devolve as que ainda não se aplicam. */
async function settleUnread(vault: VaultConfig, pending: PendingOperation): Promise<Map<string, Failed>> {
  const { failed, out } = await recheckUnread(vault, pending)
  setUnread(pending, [...failed.keys()])
  if (out.size > 0) {
    pending.notes = pending.notes.filter(p => !out.has(p))
    pending.remaining = pending.remaining.filter(p => !out.has(p))
  }
  return failed
}

async function execute(ctx: RunContext, what: string): Promise<OpStatus> {
  const { vault, pending, slot } = ctx
  const persist = persistQueue(vault.slug, pending)
  // Trocar o formato: a nota em curso fica em `writing` até ser tratada. O que veio da pendência é de
  // uma rodada interrompida; a nota que falha de novo o mantém.
  const done = doneNotes(pending)
  const setWriting = (p: string, entry: Done | undefined) => {
    const rest = (pending.writing ?? []).filter(w => w.path !== p)
    if (entry) rest.push({ path: p, value: entry.value })
    if (rest.length > 0) pending.writing = rest
    else delete pending.writing
  }
  const history = operationHistory(vault.path, pending, persist, what === 'continue')
  const noteCtx: NoteContext = {
    ...ctx,
    history,
    done,
    recordWrite(p, value) {
      setWriting(p, { value })
      return persist()
    },
  }
  const stopIfLost = () => {
    if (!persist.lost) return
    slot.status = statusOf(pending, 'incomplete')
    throw new PropertyError(409, OWNERSHIP_LOST)
  }
  try {
    await persist()
    await history.begin()
    const unread = ctx.unread ?? (await settleUnread(vault, pending))
    try {
      for (const p of [...pending.remaining]) {
        stopIfLost()
        await opHooks.beforeNote(p)
        const unreadReason = unread.get(p)
        const outcome: NoteOutcome = unreadReason !== undefined ? { kind: 'fail', ...unreadReason } : await applyToNote(noteCtx, p)
        // Só a nota gravada espera a seguinte para fechar a versão: as que não se gravam podem ser muitas.
        if (outcome.kind !== 'written') flushCaptures(vault.path)
        await opHooks.afterNote(p)
        setWriting(p, outcome.kind === 'fail' ? done.get(p) : undefined)
        if (outcome.kind === 'written') pending.written.push(p)
        if (outcome.kind === 'fail') {
          // Fica em `remaining`: se a rodada parar antes do fim, Continuar a refaz e Abandonar a lista.
          pending.failures.push({ path: p, reason: outcome.reason, ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}) })
        } else {
          const at = pending.remaining.indexOf(p)
          if (at >= 0) pending.remaining.splice(at, 1)
        }
        slot.status = statusOf(pending, 'running')
        await persist()
      }
    } finally {
      flushCaptures(vault.path)
    }
    stopIfLost()
    await history.files('before')
    const again = !pending.configDone && startConfig(pending)
    await persist()
    stopIfLost()
    const noteFailures = [...pending.failures]
    // Continuar com a configuração já gravada não a aplica de novo.
    const config = { ...ctx, base: pending.base, history }
    const applied = await (pending.configDone
      ? finishConfig(vault, async () => config)
      : applyConfig(config, what === 'continue', again))
    settleConfig(pending, again, applied)
    const configFailures = publicFailures(applied)
    await history.files('after')
    await persist()
    stopIfLost()
    await persist.close()
    const failures = [...noteFailures, ...configFailures]
    if (failures.length === 0) {
      history.finish('done')
      await removePending(vault.slug)
    } else {
      pending.remaining = noteFailures.map(f => f.path)
      pending.failures = failures
      pending.configDone ||= configFailures.length === 0
      // A rodada terminou: a pendência fica sem dono vivo, e qualquer processo a lê parada na hora.
      pending.stamp = STOPPED_STAMP
      await writePending(vault.slug, pending)
    }
    finishRun(vault, slot, pending, ctx.plan, what, failures.length, ctx.by)
    return statusOf({ ...pending, failures }, failures.length === 0 ? 'done' : 'incomplete')
  } finally {
    await persist.close()
  }
}

const doneNotes = (p: PendingOperation): Map<string, Done> => new Map((p.writing ?? []).map(w => [w.path, { value: w.value }]))

// `tolerant` (Abandonar): a configuração que não se lê não impede; os passos que a gravam falham.
async function runContext(
  vault: VaultConfig,
  base: string,
  plan: OpPlan,
  tolerant = false,
): Promise<Pick<RunContext, 'config' | 'ig' | 'allBases' | 'plan'>> {
  const config = await readPropertyConfig(vault.path).catch((e: unknown) => {
    if (tolerant && e instanceof PropertyError) return null
    throw e
  })
  const ig = loadVaultIgnore(vault.path)
  const all = readBases(vault.path, ig).all
  return { config, ig, allBases: all.includes(base) ? all : [...all, base], plan }
}

// Uma nota que mudou de lugar por fora leva o histórico junto antes de a operação gravar nela: depois, o
// caminho novo já teria um histórico seu, e o que veio antes ficaria no antigo. Só mexe no histórico, e
// a operação não depende dela. Sem banco não há o que levar. Com o banco preso, a espera daqui é a única:
// a pausa vale para o resto da operação, que fica sem registro.
async function followMoved(vault: VaultConfig): Promise<void> {
  if (!fs.existsSync(historyFile(vault.path)) || isHistoryPaused(vault.path)) return
  try {
    await sweepVault(vault)
  } catch (e) {
    if (pauseIfLocked(vault.path, e)) return
    console.warn(`[history] ${JSON.stringify(vault.slug)}: varredura antes da operação: ${reasonOf(e)}`)
  }
}

// A análise que vale, feita com a pendência já criada, e o que ela decide; recusa ou perda maior que
// a confirmada lança. A perda só se conta nas operações que podem perder valor.
async function prepareStart(vault: VaultConfig, base: string, op: PropertyOp, confirmedLost: number) {
  const a = await analyze(vault, base)
  const decision = decide(a, op)
  if (!decision.ok || op.kind === 'retype' || op.kind === 'delete' || op.kind === 'delete-option') {
    const { preview } = await buildPreview(a, op, null)
    if (preview.refusal) throw new OperationRefused(preview.refusal.code, preview.refusal.detail, preview, op)
    if (preview.lost > confirmedLost) throw new OperationLostChanged(preview)
  }
  if (!decision.ok) throw new OperationRefused(decision.code, decision.detail, undefined, op)
  const notes = [...a.notes, ...a.unread.keys()].sort(compareText)
  return { base: a.base, notes, unread: a.unread, plan: decision.plan, config: a.config, ig: a.ig, allBases: a.bases.all }
}

/** A pendência de uma rodada que começa agora: nada decidido ainda (`preparing`). */
export function newPending(
  fields: Pick<PendingOperation, 'base' | 'op' | 'plan' | 'username' | 'userUid' | 'undoOf' | 'undo'>,
): PendingOperation & { id: string } {
  const now = Date.now()
  return {
    version: 1,
    id: randomUUID(),
    ...fields,
    notes: [],
    remaining: [],
    failures: [],
    written: [],
    configDone: false,
    preparing: true,
    owner: state().id,
    stamp: now,
    startedAt: now,
  }
}

/**
 * Cria a pendência e roda `prepare` com ela já no disco: daí em diante nenhuma outra operação muda o
 * vault, e o carimbo se renova enquanto as notas são conferidas. `fill` põe na pendência o que foi
 * decidido, e ela deixa de ser `preparing`. Um erro no meio a apaga.
 */
export async function prepared<T>(
  vault: VaultConfig, slot: Slot, pending: PendingOperation & { id: string }, prepare: () => Promise<T>, fill: (ready: T) => void,
): Promise<T> {
  if (!(await createPending(vault.slug, pending))) {
    throw new OperationRefused((await busyRefusal(vault.slug, slot))?.code === 'running' ? 'running' : 'pending')
  }
  slot.target = pending.id
  const persist = persistQueue(vault.slug, pending)
  try {
    const ready = await prepare()
    await persist.close()
    if (persist.lost || !(await stillOwner(vault.slug, pending.owner))) throw new PropertyError(409, OWNERSHIP_LOST)
    fill(ready)
    delete pending.preparing
    pending.stamp = Date.now()
    await writePending(vault.slug, pending)
    return ready
  } catch (e) {
    // Nada foi gravado no vault: a própria pendência sai (a de outro dono fica). Presa além das
    // tentativas, ela fica parada, sem plano, e o motivo é o original.
    await persist.close()
    try {
      if (!persist.lost && (await stillOwner(vault.slug, pending.owner))) await removePending(vault.slug)
    } catch (left) {
      console.warn(`[properties] pendência não apagada: ${yamlString(vault.slug)} (${codeOf(left) || 'erro'})`)
    }
    throw e
  }
}

/**
 * Começa a operação. Devolve o status logo que a recusa está decidida e a pendência existe; as notas
 * seguem em segundo plano (`operationDone` espera o fim). `confirmedLost` é a perda que a pessoa
 * confirmou na prévia: reconferida maior, recusa com a prévia nova (`OperationLostChanged`).
 */
export function startOperation(
  vault: VaultConfig,
  base: string,
  op: PropertyOp,
  opts: { confirmedLost: number; username: string; userUid?: string },
): Promise<OpStatus> {
  return launch(vault, async (slot, started) => {
    const basePath = resolveBasePath(readBases(vault.path, loadVaultIgnore(vault.path)).all, base)
    const busy = await busyRefusal(vault.slug, slot)
    if (busy) throw new OperationRefused(busy.code)
    await opHooks.beforePending(basePath)
    const pending = newPending({ base: basePath, op: { ...op } as unknown as Record<string, unknown>, plan: {}, username: opts.username, userUid: opts.userUid })
    const ready = await prepared(vault, slot, pending, async () => {
      await followMoved(vault)
      return prepareStart(vault, base, op, opts.confirmedLost)
    }, r => {
      pending.base = r.base
      pending.plan = { ...r.plan } as unknown as Record<string, unknown>
      pending.notes = [...r.notes]
      pending.remaining = [...r.notes]
      setUnread(pending, [...r.unread.keys()])
      pending.history = newRecord()
    })
    const { config, ig, allBases, plan, unread } = ready
    const ctx: RunContext = { vault, config, ig, allBases, plan, pending, slot, unread }
    started(statusOf(pending, 'running'))
    return execute(ctx, 'op')
  })
}

// ─── Pendência parada ─────────────────────────────────────────────────────────

const PLAN_KINDS = new Set(['create', 'rename', 'duplicate', 'retype', 'delete', 'rename-option', 'delete-option'])
const PROPERTY_TYPE_SET = new Set<string>(['text', 'number', 'checkbox', 'date', 'datetime', 'multitext', 'tags', 'aliases'])

/** O plano guardado, conferido campo a campo; o que não se lê lança 422. */
export function parsePlan(x: Record<string, unknown>): OpPlan {
  const str = (v: unknown) => typeof v === 'string'
  const bad = () => new PropertyError(422, 'A operação pendente não pôde ser lida; abandone-a')
  if (!PLAN_KINDS.has(x.kind as string) || !str(x.key)) throw bad()
  const plan: OpPlan = { kind: x.kind as OpPlan['kind'], key: x.key as string }
  if (x.to !== undefined) {
    if (!str(x.to)) throw bad()
    plan.to = x.to as string
  }
  if (x.copy !== undefined) {
    if (!str(x.copy)) throw bad()
    plan.copy = x.copy as string
  }
  if (x.format !== undefined) {
    if (!isCreatableFormat(x.format)) throw bad()
    plan.format = x.format
  }
  for (const k of ['toType', 'fromType'] as const) {
    if (x[k] === undefined) continue
    if (!PROPERTY_TYPE_SET.has(x[k] as string)) throw bad()
    plan[k] = x[k] as PropertyType
  }
  if (x.fromFormat !== undefined) {
    if (!SINGLE_TEXT_FORMATS.has(x.fromFormat as PropertyFormat)) throw bad()
    plan.fromFormat = x.fromFormat as PropertyFormat
  }
  if (x.options !== undefined) {
    if (!Array.isArray(x.options) || !x.options.every(str)) throw bad()
    plan.options = x.options as string[]
  }
  if (x.relation !== undefined) {
    const relation = parseRelationSetting(x.relation)
    // O alvo é como o início o grava: já normalizado.
    if (!relation || relation.target !== (x.relation as Record<string, unknown>).target) throw bad()
    plan.relation = relation
  }
  if (x.links !== undefined) {
    const links = parseLinks(x.links)
    if (!links) throw bad()
    plan.links = links
  }
  if (x.whole !== undefined) {
    const whole = plan.links && parseWhole(x.whole, plan.links)
    if (!whole) throw bad()
    plan.whole = whole
  }
  if (x.dropType !== undefined) {
    if (x.dropType !== true) throw bad()
    plan.dropType = true
  }
  if (x.order !== undefined) {
    if (!Array.isArray(x.order) || !x.order.every(str)) throw bad()
    plan.order = x.order as string[]
  }
  if (x.option !== undefined) {
    if (!str(x.option)) throw bad()
    plan.option = x.option as string
  }
  if (x.color !== undefined) {
    if (!isChipColor(x.color)) throw bad()
    plan.color = x.color
  }
  if (x.seed !== undefined) {
    if (!Array.isArray(x.seed) || !x.seed.every(str)) throw bad()
    plan.seed = x.seed as string[]
  }
  // Uma opção (e o nome novo) do plano é como o início a grava: aparada, em NFC e válida como nome
  // de opção; a semente é uma lista desses nomes. Fora disso o plano está estragado e não grava nada.
  const optionName = (v: string | undefined) => v !== undefined && nfc(v.trim()) === v && isValidOptionName(v)
  const option = plan.kind === 'rename-option' || plan.kind === 'delete-option'
  // O alvo vai com o formato relação, que é lista no disco; os links, só ao trocar para ele.
  const typed = plan.kind === 'create' || plan.kind === 'retype'
  const relation = typed && plan.format === 'relation'
  const needs =
    relation !== (plan.relation !== undefined) ||
    (relation && plan.kind === 'retype') !== (plan.links !== undefined) ||
    (relation && plan.toType !== FORMAT_DISK_TYPE.relation) ||
    (option && (!optionName(plan.option) || plan.seed === undefined || !plan.seed.every(optionName))) ||
    (plan.kind === 'rename-option' && (!optionName(plan.to) || plan.color === undefined)) ||
    (plan.kind === 'rename' && plan.to === undefined) ||
    (plan.kind === 'duplicate' && plan.copy === undefined) ||
    (typed && (plan.format === undefined || plan.toType === undefined))
  if (needs) throw bad()
  return plan
}

// O código separa este 404 do vault que não existe: a faixa avisa que a operação sumiu.
export const NO_PENDING = (): PropertyError => new PropertyError(404, 'Não há operação pendente neste vault', { code: 'no-pending' })

// Assume a pendência parada: reivindica, lê, confere que ninguém vivo a segura e passa a ser o
// dono. Devolve a pendência (já gravada com o dono novo) ou `null` quando ela não se lê. `check`
// roda com a reivindicação, antes de mudar o dono: o que ele lança deixa a pendência como estava.
// `expected` é a identidade que a pessoa viu: `undefined` não confere (o script), `null` é a
// pendência sem identidade (antiga ou ilegível), texto é a pendência com esse `id`; diferente, recusa
// com `other-operation` logo depois da leitura, antes de tudo, sem mudar nada.
async function takeOver(
  slug: string,
  onMalformed: 'throw' | 'null',
  check?: (p: PendingOperation) => Promise<void>,
  expected?: string | null,
): Promise<PendingOperation | null> {
  const release = await claimPending(slug, state().id)
  if (!release) throw new OperationRefused('running')
  try {
    const read = await readPending(slug)
    if (read.kind === 'none') throw NO_PENDING()
    if (read.kind === 'malformed') {
      if (typeof expected === 'string') throw new OperationRefused('other-operation')
      if (onMalformed === 'null') return null
      throw new PropertyError(422, 'A operação pendente não pôde ser lida; abandone-a')
    }
    const p = read.pending
    if (expected !== undefined && (p.id ?? null) !== expected) throw new OperationRefused('other-operation')
    if (p.owner !== state().id && !isStale(p)) throw new OperationRefused('running')
    await check?.(p)
    p.owner = state().id
    p.stamp = Date.now()
    await writePending(slug, p)
    return p
  } finally {
    await release()
  }
}

/** A prévia das notas que faltam na pendência parada, ou `null` sem pendência legível. */
export async function previewContinue(vault: VaultConfig): Promise<OpPreview | null> {
  const read = await readPending(vault.slug)
  if (read.kind !== 'ok') return null
  const undo = read.pending.undoOf !== undefined && !read.pending.preparing
  const preview = undo ? await previewContinueUndo(vault, read.pending) : await remainingPreview(vault, read.pending)
  const busy = await busyRefusal(vault.slug)
  if (busy?.code === 'running') return { ...preview, refusal: { code: 'running' } }
  return !undo && (await renameTargetTaken(vault, read.pending)) ? { ...preview, refusal: { code: 'exists' } } : preview
}

// Renomear uma opção com a configuração ainda por gravar, quando o nome novo virou opção da base
// enquanto a operação estava parada: Continuar gravaria as notas e o passo do `.vaultwright`
// falharia sempre (duas opções nunca se fundem). Confere na lista que esse passo veria (as opções
// declaradas, ou a semente que `fillOptions` gravaria, sem os valores usados: o nome novo nunca
// entra por eles). Só com a marca `configStarted` o nome novo pode ser da própria operação, que caiu
// antes de anotar a configuração como feita: com ela, e sem o nome velho nas opções declaradas, não
// recusa, e aquele passo não muda nada. A falta do nome velho sozinha não prova nada: uma opção que só
// as notas usam nunca esteve na lista. Quem declara o nome novo entre a marca e a gravação fica igual a
// isso, e a operação segue com a opção como a pessoa a deixou. Sem plano legível ou sem a configuração lida, não recusa: o passo falha sozinho.
async function renameTargetTaken(vault: VaultConfig, p: PendingOperation): Promise<boolean> {
  if (p.preparing || p.configDone) return false
  try {
    const plan = parsePlan(p.plan)
    if (plan.kind !== 'rename-option') return false
    const config = await readPropertyConfig(vault.path)
    const ig = loadVaultIgnore(vault.path)
    const all = readBases(vault.path, ig).all
    const view = baseView(config, p.base, all.includes(p.base) ? all : [...all, p.base])
    const names = new Set(optionList(config, view, plan.key, []).map(o => nfc(o.name.trim())))
    if (!names.has(nfc(plan.to!.trim()))) return false
    if (!p.configStarted) return true
    // A semente não tem as opções que só as notas usam: a falta do nome velho nela não diz nada.
    return view.declared(plan.key)?.options === undefined || names.has(nfc(plan.option!.trim()))
  } catch {
    return false
  }
}

// A conta das notas que faltam: as que mudariam, as que perderiam valor, as que falhariam e as que
// ficariam sem a operação ao Abandonar (`left`, com a regra do Abandonar: toda nota que falta, menos
// a que já está no estado final). Sem refusal.
async function remainingPreview(vault: VaultConfig, p: PendingOperation): Promise<OpPreview> {
  // Interrompida ainda no início: nenhuma nota foi decidida (`remaining` está vazia).
  const plan = p.preparing ? null : parsePlan(p.plan)
  const done = doneNotes(p)
  const ig = loadVaultIgnore(vault.path)
  const { failed, out } = await recheckUnread(vault, p)
  let changed = 0
  let lost = 0
  let failing = 0
  let left = 0
  for (const n of plan ? p.remaining : []) {
    if (out.has(n)) continue
    if (failed.has(n)) {
      left++
      continue
    }
    try {
      const note = await readNote(vault.path, n, ig)
      if ('failed' in note) {
        failing++
        left++
        continue
      }
      const r = planNote(note.text, plan!, done.get(n))
      if (r.kind !== 'same') left++
      if (r.kind === 'write') {
        changed++
        if (r.lost) lost++
      } else if (r.kind === 'fail') failing++
    } catch {
      failing++
      left++
    }
  }
  return {
    total: p.remaining.length - out.size,
    changed,
    lost,
    failing,
    left,
    outside: 0,
    skipped: failed.size > 0 ? [{ reason: 'unreadable', count: failed.size }] : [],
    warnings: [],
  }
}

/**
 * Retoma a pendência parada: refaz só as notas que faltam e grava a configuração, se ainda não
 * estava gravada. `confirmedLost` é a perda que a pessoa confirmou na prévia do Continuar:
 * reconferida maior, recusa com a prévia nova (`OperationLostChanged`) e a pendência fica como estava
 * (um desfazer não perde valor, e não a confere). `confirmedDrops` é o que a prévia do que falta de um
 * desfazer avisou, como em `startUndo`.
 * `id` é a identidade da operação que a pessoa viu: `undefined` não confere (o script), `null` é a
 * pendência sem identidade, texto é a pendência com esse `id`; diferente, `other-operation`, sem
 * mudar nada.
 */
export function continueOperation(vault: VaultConfig, opts: { username?: string; userUid?: string; confirmedLost: number; confirmedDrops?: boolean; id?: string | null }): Promise<OpStatus> {
  return launch(vault, async (slot, started) => {
    let context: Awaited<ReturnType<typeof runContext>> | undefined
    let undoing: Undoing | undefined
    const pending = (await takeOver(vault.slug, 'throw', async p => {
      if (p.preparing) return
      if (p.undoOf !== undefined) {
        undoing = loadUndo(vault, p.undoOf)
        if (opts.confirmedDrops === true) return
        const preview = await previewContinueUndo(vault, p)
        if (preview.dropsSettings) throw new UndoSettingsChanged(preview)
        return
      }
      // A pendência fica como estava, para o Abandonar.
      if (await renameTargetTaken(vault, p)) throw new OperationRefused('exists', undefined, undefined, { kind: 'rename-option' })
      const preview = await remainingPreview(vault, p)
      if (preview.lost > opts.confirmedLost) throw new OperationLostChanged(preview)
      // Antes de assumir também: um plano que não se lê ou a configuração ilegível (503) deixam a
      // pendência parada, sem dono novo.
      context = await runContext(vault, p.base, parsePlan(p.plan))
    }, opts.id))!
    slot.target = pending.id ?? null
    if (undoing) {
      pending.failures = []
      started(statusOf(pending, 'running'))
      return runUndo({ vault, slot, pending, undoing, by: askedBy(opts), resumed: true })
    }
    if (pending.preparing || !context) {
      // Interrompida ainda no início: não há plano para retomar nem nada gravado no vault.
      await removePending(vault.slug)
      const what = pending.undoOf === undefined ? 'A operação' : 'O desfazer'
      throw new PropertyError(409, `${what} parou antes de começar e nada foi gravado; comece de novo`, {
        code: 'not-started', ...(pending.undoOf !== undefined && { undoOf: pending.undoOf }),
      })
    }
    pending.failures = []
    const ctx: RunContext = { vault, ...context, pending, slot, by: askedBy(opts) }
    started(statusOf(pending, 'running'))
    return execute(ctx, 'continue')
  }, opts.id)
}

/**
 * Desiste das notas que faltam: grava a configuração (se já estava gravada, só a declaração velha do
 * `types.json` que agora possa sair, como Continuar), apaga a pendência e lista em `failures` as notas
 * que ficaram sem a operação e a configuração que não deu para gravar. Só uma falha passageira da
 * configuração (`isTransient`) mantém a pendência, para tentar de novo: Abandonar não pode prender o
 * vault. `id` confere a identidade como em `continueOperation`. Um desfazer só solta a pendência
 * (`abandonUndo`).
 */
export function abandonOperation(vault: VaultConfig, opts: { username?: string; userUid?: string; id?: string | null } = {}): Promise<OpStatus> {
  return launch(vault, async slot => {
    const pending = await takeOver(vault.slug, 'null', undefined, opts.id)
    slot.target = pending?.id ?? null
    if (pending === null) {
      await removePending(vault.slug)
      return { state: 'done', done: 0, written: 0, total: 0, failures: [] }
    }
    if (pending.preparing) {
      // Interrompida ainda no início: nada foi gravado no vault.
      await removePending(vault.slug)
      return { ...statusOf(pending, 'done'), ...(pending.undoOf !== undefined && { abandoned: true as const }) }
    }
    if (pending.undoOf !== undefined) return abandonUndo(vault, slot, pending, askedBy(opts))
    let plan: OpPlan
    try {
      plan = parsePlan(pending.plan)
    } catch {
      // Plano que este código não lê (de outra versão, ou estragado): nada é convertido nem
      // gravado na configuração; a pendência sai e o status diz isso.
      const history = operationHistory(vault.path, pending, async () => {}, true)
      await history.lose()
      history.finish('abandoned')
      await removePending(vault.slug)
      const failures = [
        { path: pending.base, reason: 'plan-unreadable' satisfies FailureCode },
        ...pending.remaining.map(p => ({ path: p, reason: 'unchecked' satisfies FailureCode })),
      ]
      finishRun(vault, slot, pending, null, 'abandon', failures.length, askedBy(opts))
      return { ...statusOf(pending, 'done'), failures }
    }
    const ig = loadVaultIgnore(vault.path)
    const done = doneNotes(pending)
    const left: PendingFailure[] = []
    // Como a rodada, o Abandonar renova o carimbo enquanto trabalha: demorado e sem carimbo novo, ele
    // pareceria parado, e outro processo assumiria a pendência e rodaria a mesma operação junto. E
    // confere o dono antes de gravar a configuração e antes de mexer na pendência: perdida, responde
    // 409 sem gravar mais nada.
    const persist = persistQueue(vault.slug, pending)
    const history = operationHistory(vault.path, pending, persist, true)
    const stillMine = async () => {
      if (persist.lost || !(await stillOwner(vault.slug, pending.owner))) throw new PropertyError(409, OWNERSHIP_LOST)
    }
    try {
      await history.begin()
      await settleUnread(vault, pending)
      for (const p of pending.remaining) {
        if (persist.lost) throw new PropertyError(409, OWNERSHIP_LOST)
        // A nota gravada logo antes de uma queda ainda está em `remaining`, mas já tem a operação.
        const note = await readNote(vault.path, p, ig).catch(() => null)
        if (note !== null && !('failed' in note) && planNote(note.text, plan, done.get(p)).kind === 'same') {
          await history.seen(note.path, note.bytes)
          continue
        }
        const before = pending.failures.find(f => f.path === p)
        left.push(
          before === undefined
            ? { path: p, reason: 'untreated' satisfies FailureCode }
            : { path: p, reason: before.reason, ...(before.detail !== undefined ? { detail: before.detail } : {}) },
        )
      }
      await stillMine()
      // Ler a configuração é o último passo antes de gravá-la: o dono se confere de novo depois da leitura,
      // ou um Abandonar congelado ali gravaria a configuração com outro processo já dono da pendência.
      const context = async () => {
        const read = await runContext(vault, pending.base, plan, true)
        await stillMine()
        return { vault, ...read, base: pending.base, history }
      }
      // Com a configuração gravada, nem o que se lê para decidir a declaração velha segura a pendência.
      const configRuns = !pending.configDone || leavesKey(plan)
      if (configRuns) await history.files('before')
      const again = !pending.configDone && startConfig(pending)
      if (!pending.configDone) await persist()
      const configFailures = !pending.configDone
        ? await applyConfig(await context(), true, again)
        : configRuns
          ? await finishConfig(vault, context)
          : []
      settleConfig(pending, again, configFailures)
      if (configRuns) await history.files('after')
      const failures = [...left, ...publicFailures(configFailures)]
      // O carimbo para antes da gravação final da pendência, que não volta a ganhar um novo.
      await persist.close()
      await stillMine()
      if (configFailures.some(f => f.transient)) {
        // A pendência fica, parada, com o motivo; Abandonar (ou Continuar) de novo tenta outra vez.
        const leftPaths = new Set(left.map(l => l.path))
        pending.remaining = [...leftPaths]
        if (pending.writing) pending.writing = pending.writing.filter(w => leftPaths.has(w.path))
        pending.failures = failures
        pending.stamp = STOPPED_STAMP
        await writePending(vault.slug, pending)
        finishRun(vault, slot, pending, plan, 'abandon', pending.failures.length, askedBy(opts))
        return statusOf(pending, 'incomplete')
      }
      history.finish('abandoned')
      await removePending(vault.slug)
      finishRun(vault, slot, pending, plan, 'abandon', failures.length, askedBy(opts))
      return { ...statusOf(pending, 'done'), failures }
    } finally {
      await persist.close()
    }
  }, opts.id)
}

// ─── Bases (para o script) ────────────────────────────────────────────────────

export interface BaseListing {
  path: string
  supported: boolean
  reason?: string
  notes: number
  conflicts: number
  /** A entrada do `.vaultwright` que vale para a base, se houver. */
  entry?: string
}

/** As bases do vault, com os grupos lidos do disco, e as entradas órfãs do `.vaultwright`. */
export async function describeBases(vault: VaultConfig): Promise<{ bases: BaseListing[]; orphans: string[] }> {
  const config = await readPropertyConfig(vault.path)
  const ig = loadVaultIgnore(vault.path)
  const bases = readBases(vault.path, ig)
  const shown: VaultNote[] = []
  for await (const n of vaultNotes(vault.path, ig)) shown.push(n)
  const set = resolveBases(
    bases.all.map(p => ({ path: p, text: bases.texts.get(p) ?? null })),
    listedNotes(shown).listed,
  )
  const entries = config.bases ? [...config.bases.keys()] : []
  return {
    bases: set.groups.map(g => {
      const entry = matchBaseEntry(entries, g.path, bases.all)
      const conflicts = g.notes.filter(n => set.conflicts.has(n)).length
      return {
        path: g.path,
        supported: g.supported,
        ...(g.reason ? { reason: g.reason } : {}),
        notes: g.notes.length - conflicts,
        conflicts,
        ...(entry !== undefined ? { entry } : {}),
      }
    }),
    orphans: orphanEntries(entries, bases.all),
  }
}

/**
 * Leva uma entrada do `.vaultwright` para o caminho atual do `.base` (`MutableBase.relink`). Sem
 * `entry`, a que já casa por caixa ou por nome de arquivo. Recusa com pendência no vault.
 */
export async function relinkBase(vault: VaultConfig, base: string, entry?: string): Promise<boolean> {
  if (!vault.manageProperties) throw new OperationRefused('disabled')
  const busy = await busyRefusal(vault.slug)
  if (busy) throw new OperationRefused(busy.code)
  return withVaultLock(vault.slug, async () => {
    // Uma operação pode ter entrado na fila antes: a pendência que ela deixou se confere aqui. A que
    // só está reservada, atrás desta gravação, não conta.
    const left = await busyRefusal(vault.slug, state().slots.get(vault.slug))
    if (left) throw new OperationRefused(left.code)
    const ig = loadVaultIgnore(vault.path)
    const all = readBases(vault.path, ig).all
    const basePath = resolveBasePath(all, base)
    const before = (await readVaultwright(vault.path)).version
    const after = (await updateVaultwright(vault, basePath, b => b.relink(entry), undefined, all)).version
    return before !== after
  })
}
