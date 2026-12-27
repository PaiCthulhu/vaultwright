// A configuração de uma base (a entrada dela no `.vaultwright/properties.json`), lida e mudada pela
// tela do menu de propriedades. A mudança é síncrona e leva a versão que o cliente viu: outra
// versão é 409 com o estado atual. A gravação é a do store (`updateVaultwright`), dentro da fila
// do vault; a rota cuida da sessão, do log e do build.
import fs from 'fs'
import path from 'path'
import type { VaultConfig } from '@/types'
import { EMPTY_PROPERTY_CONFIG, inferPropertyType, isReadonlyProperty, lookupPropertyType, type PropertyConfig } from '@/builder/property-types'
import { compareText, isHiddenProperty } from '@/builder/plugins/properties'
import { scanCanvases, scanVault } from '@/builder/scanner'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import {
  baseView, isBaseTarget, isValidOptionName, matchBaseEntry, matchBasePath, orphanEntries, type BasePropertyConfig, type BaseView, type Visibility,
} from '@/builder/vaultwright'
import { baseKeyUses, type BaseKeyUses } from '@/lib/base-edit'
import type { ChipColor } from '@/lib/property-color'
import type { CustomColor } from '@/lib/custom-color'
import { findKey, foldKey, nfc } from '@/lib/nfc'
import {
  OPTION_REFUSAL_MESSAGES, REFUSAL_MESSAGES, groupUsedOptions, keyLock, operationBlocksConfig, opNotesWrittenAt, optionKeyLock,
  operationToken, readBases,
  resolveBasePath, type RefusalCode, type VaultBases,
} from '@/lib/property-ops'
import { PropertyError } from '@/lib/property-messages'
import { readPropertyConfig } from '@/lib/property-store'
import { noteFolders, resolveTarget, type RelationSetting } from '@/lib/relation-target'
import { getBaseValues, getBases, getPagesIndex, getVaultIndex } from '@/lib/vault'
import { optionList, ownWriteAt, readVaultwright, updateVaultwright, type OptionItem } from '@/lib/vaultwright-store'
import { withVaultLock } from '@/lib/vault-write'

/**
 * Mudança só de configuração: a visibilidade de uma chave, a `order` da base (as chaves na ordem
 * nova), o alvo e o limite de uma relação, e as opções de uma chave de seleção: criar uma, pôr a
 * lista numa ordem nova (os mesmos nomes da lista que o cliente viu, senão 409) e trocar a cor de
 * uma. Renomear e excluir opção mexem nas notas: são operações de estrutura (`lib/property-ops.ts`).
 */
export type ConfigChange =
  | { kind: 'visibility'; key: string; visibility: Visibility }
  | { kind: 'order'; order: string[] }
  // Sem `limit`, a relação fica sem limite.
  | ({ kind: 'relation'; key: string } & RelationSetting)
  | { kind: 'create-option'; key: string; name: string }
  | { kind: 'order-options'; key: string; names: string[] }
  // Cor de uma opção: `color`, uma das 10 com nome, ou `custom`, a personalizada (`{ hex, opacity }`
  // já validado), gravada com a cor com nome mais próxima em `color`. Uma das duas, nunca as duas.
  | ({ kind: 'color-option'; key: string; name: string } & ({ color: ChipColor; custom?: undefined } | { custom: CustomColor; color?: undefined }))

export type { OptionItem }

/** A entrada da base como o build a lê (`BaseConfig`), em JSON. */
export interface BaseConfigJson {
  order: string[]
  properties: Record<string, BasePropertyConfig>
}

export interface BaseConfigState {
  /** A versão do `.vaultwright/properties.json` (sha1 dos bytes; `''` sem arquivo). */
  version: string
  base: BaseConfigJson
  /** Onde o `.base` cita cada chave do grupo. */
  uses: Record<string, BaseKeyUses>
  /** O que impede renomear, trocar o formato ou excluir a chave (só as chaves com bloqueio). */
  locks: Record<string, RefusalCode>
  /**
   * O que impede renomear ou excluir uma opção da chave (só as chaves com bloqueio): `reserved`,
   * `filter`, `protected` e `readonly`, mas não `tags`, `aliases` nem as propriedades de título e de
   * capa, que aceitam (`optionKeyLock`).
   */
  optionLocks: Record<string, RefusalCode>
  /** Chave protegida em outra base: o formato não se troca (o valor é essa base). */
  otherBase: Record<string, string>
  /**
   * A base não tem entrada e o arquivo tem entrada órfã: mudar a configuração criaria uma entrada
   * nova e a órfã não se religaria mais a ela, então a mudança é recusada (`orphan`).
   */
  orphan: boolean
  /**
   * A lista de opções de cada chave de lista ou seleção única da base (as chaves do índice de
   * valores da base no último build, `base-values.json`, e as que a base declara com formato de
   * seleção), na grafia do índice.
   */
  options: Record<string, OptionItem[]>
  /** O que uma relação pode ter de alvo, em ordem pt-BR: as bases suportadas e as pastas com nota listada. */
  relationTargets: { bases: string[]; folders: string[] }
  /** O alvo que vale (o da entrada da base, senão o geral) e o limite de cada chave de relação da base. */
  relations: Record<string, RelationSetting>
}

export const CONFIG_BUSY = 'A base tem uma operação em andamento ou parada; conclua-a antes de mudar a configuração'

// `option`: a recusa é de uma mudança de opção, e `exists` e `name` falam da opção.
const refused = (code: RefusalCode, detail?: string, option = false): PropertyError => {
  const message = (option ? OPTION_REFUSAL_MESSAGES[code] : undefined) ?? REFUSAL_MESSAGES[code]
  return new PropertyError(422, detail ? `${message}: ${detail}` : message, { code, ...(detail ? { detail } : {}) })
}

/** 409 da reordenação de opções com nomes que não são os da lista atual. */
export const OPTIONS_CHANGED = 'A lista de opções mudou; confira a ordem de novo'

// `'base'`: operação desta base, em andamento ou parada; `'running'`: uma rodando noutra base.
const busy = (why: 'base' | 'running'): PropertyError => why === 'base'
  ? new PropertyError(409, CONFIG_BUSY, { code: 'operation' })
  : new PropertyError(409, REFUSAL_MESSAGES.running, { code: 'running' })

interface Located {
  basePath: string
  bases: VaultBases
  filterKeys: string[]
  /** As chaves das notas do grupo, no último build. */
  keys: string[]
}

// A base tem de estar no disco (a varredura do motor, com o `.viewerignore` e sem `_comments/`) e
// ter sido suportada no último build, que é de onde vêm as chaves do grupo e as do filtro.
function locate(vault: VaultConfig, base: string): Located {
  const bases = readBases(vault.path, loadVaultIgnore(vault.path))
  const basePath = resolveBasePath(bases.all, base)
  const summary = getBases(vault.slug).find(b => b.path === basePath)
  if (!summary) throw refused('unsupported-base', 'a base ainda não passou por um build')
  if (!summary.supported) throw refused('unsupported-base', summary.reason)
  return { basePath, bases, filterKeys: summary.filterKeys, keys: summary.keys }
}

// Chave de seleção (única ou múltipla) da base: a que a base declara com esses formatos, ou, sem
// formato declarado, uma que está no índice de valores da base (lista ou seleção única) e não é
// relação (`relation` na entrada da base ou geral).
function isOptionKey(view: BaseView, key: string, values: Record<string, string[]> | null): boolean {
  const format = view.declared(key)?.format
  if (format !== undefined) return format === 'select' || format === 'multi-select'
  if (!values || findKey(Object.keys(values), key) === undefined) return false
  return view.relationTarget(key) === undefined
}

// Chave de relação da base: tem alvo (na entrada ou geral), a base não declara outro formato e o tipo
// dela no disco é lista. Sem tipo declarado, vale o que o build dá a uma lista com esse nome.
function isRelationKey(view: BaseView, key: string, types: PropertyConfig): boolean {
  const type = lookupPropertyType(types, key) ?? inferPropertyType(key, [])
  return view.format(key, type) === 'relation'
}

// Os alvos que uma relação pode ter: as bases do disco que o último build suportou e as pastas das
// notas que ele listou, a mesma fonte das chaves do grupo (`locate`). O índice de páginas também traz
// os canvases, sem dizer quais são: sai uma linha por canvas do disco (`X.md` e `X.canvas` são duas) e
// fica o que ainda é nota nele.
function relationTargets(vault: VaultConfig, bases: VaultBases): BaseConfigState['relationTargets'] {
  const supported = new Set(getBases(vault.slug).filter(b => b.supported).map(b => b.path))
  const ig = loadVaultIgnore(vault.path)
  const canvases = new Set(scanCanvases(vault.path, ig).map(c => c.relativePath))
  const files = new Set(scanVault(vault.path, ig).map(f => f.relativePath))
  const notes = getPagesIndex(vault.slug).map(p => p.path).filter(p => files.has(p) && !canvases.delete(p))
  return {
    bases: bases.all.filter(b => supported.has(b)).sort(compareText),
    folders: noteFolders(notes),
  }
}

// O alvo e o limite de cada chave de relação, para mostrar: a base movida sai com o caminho atual, e o
// alvo que não existe mais, como está gravado. Sem os tipos (o arquivo não se lê), não se sabe quais são.
async function relationSettings(
  vault: VaultConfig, view: BaseView, keys: readonly string[], allBases: readonly string[],
): Promise<Record<string, RelationSetting>> {
  let types: PropertyConfig
  try {
    types = await readPropertyConfig(vault.path)
  } catch (e) {
    if (e instanceof PropertyError) return {}
    throw e
  }
  return Object.fromEntries(keys.flatMap((k): [string, RelationSetting][] => {
    const target = view.relationTarget(k)
    if (target === undefined || !isRelationKey(view, k, types)) return []
    const current = isBaseTarget(target) ? matchBasePath(target, allBases) ?? target : target
    return [[k, { target: current, ...(view.relationLimit(k) === 1 ? { limit: 1 as const } : {}) }]]
  }))
}

// Os valores do índice da base para a chave (aparados, em NFC, válidos como nome de opção), na
// ordem do índice: as opções da base (ou o select geral) primeiro, depois os usados em pt-BR.
function indexValues(values: Record<string, string[]> | null, key: string): string[] {
  const k = values ? findKey(Object.keys(values), key) : undefined
  if (k === undefined) return []
  const out: string[] = []
  for (const raw of values![k]) {
    const n = nfc(raw.trim())
    if (isValidOptionName(n) && !out.includes(n)) out.push(n)
  }
  return out
}

// Folga entre a última mudança do `.vaultwright` e o começo do build: o mtime tem resolução de 2 s
// em alguns discos.
const INDEX_MARGIN_MS = 2000

// O índice de valores do último build põe primeiro as opções que a base declarava quando o build
// começou: depois de uma mudança no `.vaultwright` (uma opção excluída ou renomeada, sem build
// ainda) ele traria de volta o que já saiu. Quando a última gravação do arquivo foi deste processo
// e ele ainda é o que ela gravou (`ownWriteAt`), vale o build que começou depois dela: é o caso do
// build que a própria mudança pede, que começa cerca de 1 s depois. Senão, vale só quando o build
// começou depois da última mudança do arquivo (ou da pasta, que muda quando ele é criado ou
// apagado), com folga. Sem `index.json` legível, não vale. E nunca vale antes de um build que
// começou depois da última nota que uma operação deste processo gravou (`opNotesWrittenAt`):
// excluir ou renomear um valor usado e não declarado muda só as notas, e o índice traria o valor
// de volta.
function indexIsCurrent(vault: VaultConfig): boolean {
  const index = getVaultIndex(vault.slug)
  const started = index ? Date.parse(index.startedAt ?? index.builtAt) : Number.NaN
  if (!Number.isFinite(started)) return false
  const notes = opNotesWrittenAt(vault.path)
  if (notes !== null && started <= notes) return false
  const own = ownWriteAt(vault.path)
  if (own !== null) return started > own
  let changed = -Infinity
  for (const p of [path.join(vault.path, '.vaultwright'), path.join(vault.path, '.vaultwright', 'properties.json')]) {
    try {
      // O comentário vale só para o rastreio de arquivos do build: sem ele o projeto inteiro
      // entra na lista da rota de configuração (docs/auth-and-hosting.md).
      changed = Math.max(changed, fs.statSync(/* turbopackIgnore: true */ p).mtimeMs)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
  }
  return changed <= started - INDEX_MARGIN_MS
}

/** Os valores usados de uma chave na base (aparados, em NFC, válidos como nome de opção). */
type UsedOf = (key: string) => string[]

// Para mostrar a lista: os valores do índice quando ele vale, senão os das notas do grupo, lidos do
// disco agora (`groupUsedOptions`). Uma mudança decide sempre pelo disco (`changeBaseConfig`).
async function usedForDisplay(vault: VaultConfig, basePath: string, values: Record<string, string[]> | null): Promise<UsedOf> {
  if (indexIsCurrent(vault)) return k => indexValues(values, k)
  return groupUsedOptions(vault, basePath)
}

function toJson(c: BasePropertyConfig): BasePropertyConfig {
  return {
    ...(c.format !== undefined ? { format: c.format } : {}),
    ...(c.options !== undefined
      ? { options: c.options.map(o => ({ name: o.name, ...(o.color ? { color: o.color } : {}), ...(o.custom ? { custom: { ...o.custom } } : {}) })) }
      : {}),
    ...(c.visibility !== undefined ? { visibility: c.visibility } : {}),
    ...(c.protected === true ? { protected: true as const } : {}),
    ...(c.relation !== undefined ? { relation: c.relation } : {}),
    ...(c.limit !== undefined ? { limit: c.limit } : {}),
  }
}

// `usedOf`, quando vem, são os valores usados que a mudança acabou de ler do disco.
async function stateOf(vault: VaultConfig, at: Located, usedOf?: UsedOf): Promise<BaseConfigState> {
  const read = await readVaultwright(vault.path)
  const config: PropertyConfig = { ...EMPTY_PROPERTY_CONFIG, ...(read.config ?? {}) }
  const { basePath, bases } = at
  const view = baseView(config, basePath, bases.all)
  const entries = config.bases ? [...config.bases.keys()] : []
  const entryName = matchBaseEntry(entries, basePath, bases.all)
  const entry = entryName === undefined ? undefined : config.bases!.get(entryName)

  // As chaves da base: as que ela gere (na grafia dela) e as das notas do grupo.
  const keys: string[] = []
  for (const k of [...view.managedKeys(), ...at.keys]) {
    if (!keys.some(x => foldKey(x) === foldKey(k))) keys.push(k)
  }
  const text = bases.texts.get(basePath) ?? null
  const none: BaseKeyUses = { filter: false, viewFilter: false, formula: false, view: false }
  const others = bases.all.filter(b => b !== basePath)
  const values = getBaseValues(vault.slug, basePath)
  // As chaves de seleção: as do índice da base e as que a base declara com formato de seleção.
  const optionKeys: string[] = []
  for (const k of [...Object.keys(values ?? {}), ...view.managedKeys()]) {
    if (!optionKeys.some(x => foldKey(x) === foldKey(k)) && isOptionKey(view, k, values)) optionKeys.push(k)
  }
  const used = usedOf ?? (optionKeys.length > 0 ? await usedForDisplay(vault, basePath, values) : () => [])
  return {
    version: read.version,
    base: {
      order: [...(entry?.order ?? [])],
      properties: Object.fromEntries([...(entry?.properties ?? new Map<string, BasePropertyConfig>())].map(([k, c]) => [k, toJson(c)])),
    },
    uses: Object.fromEntries(keys.map(k => [k, text === null ? none : baseKeyUses(text, k)])),
    locks: Object.fromEntries(keys.flatMap(k => {
      const lock = keyLock(k, { vault, config, view, filterKeys: at.filterKeys })
      return lock ? [[k, lock]] : []
    })),
    optionLocks: Object.fromEntries(keys.flatMap(k => {
      const lock = optionKeyLock(k, { config, view, filterKeys: at.filterKeys })
      return lock ? [[k, lock]] : []
    })),
    otherBase: Object.fromEntries(keys.flatMap(k => {
      const other = others.find(b => baseView(config, b, bases.all).isProtected(k))
      return other === undefined ? [] : [[k, other]]
    })),
    orphan: entryName === undefined && orphanEntries(entries, bases.all).length > 0,
    options: Object.fromEntries(optionKeys.map(k => [k, optionList(config, view, k, used(k))])),
    relationTargets: relationTargets(vault, bases),
    relations: await relationSettings(vault, view, keys, bases.all),
  }
}

/** O estado da configuração da base, para o menu. Base fora do disco é 404; não suportada, 422. */
export async function readBaseConfig(vault: VaultConfig, base: string): Promise<BaseConfigState> {
  return stateOf(vault, locate(vault, base))
}

/**
 * Aplica a mudança na entrada da base, se a versão do arquivo ainda for `version`. Recusa com 409
 * (`code: 'operation'`) quando há operação em andamento ou parada nesta base, com 409
 * (`code: 'running'`) quando uma roda noutra base deste vault, e com 409 e o estado atual
 * (`version`, `base`) quando o arquivo mudou. `wrote` diz se algo foi gravado; `applied` é a
 * mudança com as chaves na grafia da base (ou das notas), como foi gravada.
 */
export async function changeBaseConfig(
  vault: VaultConfig, base: string, version: string, change: ConfigChange,
): Promise<{ wrote: boolean; basePath: string; applied: ConfigChange; state: BaseConfigState }> {
  // Antes da fila: uma operação em andamento a segura, e a mudança esperaria por ela inteira.
  const token = operationToken(vault.slug)
  const outside = await operationBlocksConfig(vault.slug, base)
  if (outside) throw busy(outside)
  return withVaultLock(vault.slug, async () => {
    const at = locate(vault, base)
    // Uma operação que começou depois da checagem de fora passou na frente na fila: o cliente pode
    // ter desistido de esperar e dado a mudança como falha, então ela não é gravada depois.
    if (operationToken(vault.slug) !== token) throw busy('running')
    const inside = await operationBlocksConfig(vault.slug, at.basePath, true)
    if (inside) throw busy(inside)
    const before = await readVaultwright(vault.path)
    const config: PropertyConfig = { ...EMPTY_PROPERTY_CONFIG, ...(before.config ?? {}) }
    const entries = config.bases ? [...config.bases.keys()] : []
    if (matchBaseEntry(entries, at.basePath, at.bases.all) === undefined) {
      // A entrada nova nasceria no caminho da base e a órfã não se religaria mais a ela. Sem o nome
      // da entrada: ela pode ser de uma base que o `.viewerignore` esconde.
      if (orphanEntries(entries, at.bases.all).length > 0) throw refused('orphan')
    }
    const view = baseView(config, at.basePath, at.bases.all)
    // A grafia pedida, quando a base ou as notas a têm exatamente; senão, a da base e depois a das
    // notas (primeiro em NFC, depois sem caixa: `findKey` sobre as duas listas, a da base antes).
    // Uma chave visível que só casa sem caixa com uma escondida (`Parent` com `parent` nas chaves do
    // grupo) fica como foi pedida.
    const resolve = (asked: string): string => {
      if (isHiddenProperty(asked, true)) throw refused('reserved')
      const key = findKey([...view.managedKeys(), ...at.keys], asked)
      if (key === undefined) throw refused('name', 'A propriedade não existe nesta base')
      return isHiddenProperty(key, true) ? asked : key
    }
    let applied: ConfigChange
    // Opções: os valores usados na base, a semente da lista quando a base ainda não a declara. Lidos
    // do disco, nunca do índice do último build: as notas podem ter mudado depois dele (uma opção
    // excluída), e a ordem ou a cor declarariam de volta um valor que já saiu delas.
    let used: string[] = []
    let usedOf: UsedOf | undefined
    if (change.kind === 'visibility') {
      applied = { ...change, key: resolve(change.key) }
    } else if (change.kind === 'order') {
      const order = change.order.map(resolve)
      if (new Set(order.map(foldKey)).size !== order.length) {
        throw new PropertyError(400, 'A ordem repete uma propriedade')
      }
      applied = { kind: 'order', order }
    } else if (change.kind === 'relation') {
      const key = resolve(change.key)
      if (!isRelationKey(view, key, await readPropertyConfig(vault.path))) throw refused('target', 'A propriedade não é de relação')
      // Nenhuma nota muda, então a chave do filtro aceita; as duas travas são de quem escreveu a configuração.
      if (view.isProtected(key)) throw refused('protected')
      if (isReadonlyProperty(config, key)) throw refused('readonly')
      const targets = relationTargets(vault, at.bases)
      const found = resolveTarget(change.target, { bases: at.bases.all, supported: new Set(targets.bases), folders: targets.folders })
      if (found.target === undefined) throw refused('target', found.detail)
      applied = { kind: 'relation', key, target: found.target, ...(change.limit === 1 ? { limit: 1 as const } : {}) }
    } else {
      const key = resolve(change.key)
      const values = getBaseValues(vault.slug, at.basePath)
      if (!isOptionKey(view, key, values)) throw refused('option', 'A propriedade não é de seleção')
      usedOf = await groupUsedOptions(vault, at.basePath)
      used = usedOf(key)
      const list = optionList(config, view, key, used).map(o => nfc(o.name))
      if (change.kind === 'create-option') {
        const name = nfc(change.name.trim())
        if (list.includes(name)) throw refused('exists', undefined, true)
        applied = { kind: 'create-option', key, name }
      } else if (change.kind === 'color-option') {
        const name = nfc(change.name.trim())
        if (!list.includes(name)) throw refused('option')
        applied = change.custom
          ? { kind: 'color-option', key, name, custom: change.custom }
          : { kind: 'color-option', key, name, color: change.color }
      } else {
        // A lista inteira, sem repetir, com os mesmos nomes da que o cliente viu: senão ele
        // reordenou outra lista, e a resposta leva a atual.
        const names = change.names.map(n => nfc(n.trim()))
        if (new Set(names).size !== names.length || names.length !== list.length || !names.every(n => list.includes(n))) {
          const now = await stateOf(vault, at, usedOf)
          throw new PropertyError(409, OPTIONS_CHANGED, { code: 'options', version: now.version, base: now.base, options: now.options })
        }
        applied = { kind: 'order-options', key, names }
      }
    }
    try {
      const after = await updateVaultwright(
        vault, at.basePath,
        b => {
          switch (applied.kind) {
            case 'visibility':
              return b.setVisibility(applied.key, applied.visibility)
            case 'order':
              return b.setOrder(applied.order)
            case 'relation':
              return b.setRelation(applied.key, applied)
            case 'create-option':
              b.fillOptions(applied.key, used)
              b.appendOption(applied.key, applied.name)
              return
            case 'order-options':
              b.fillOptions(applied.key, used)
              return b.orderOptions(applied.key, applied.names)
            case 'color-option':
              b.fillOptions(applied.key, used)
              if (applied.custom) return b.customColorOption(applied.key, applied.name, applied.custom)
              return b.colorOption(applied.key, applied.name, applied.color)
          }
        },
        version, at.bases.all,
      )
      return { wrote: after.version !== before.version, basePath: at.basePath, applied, state: await stateOf(vault, at, usedOf) }
    } catch (e) {
      if (e instanceof PropertyError && e.status === 409) {
        const now = await stateOf(vault, at, usedOf)
        throw new PropertyError(409, e.message, { version: now.version, base: now.base, options: now.options })
      }
      throw e
    }
  })
}
