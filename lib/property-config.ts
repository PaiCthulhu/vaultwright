// A configuração de uma base (a entrada dela no `.vaultwright/properties.json`), lida e mudada pela
// tela do menu de propriedades. A mudança é síncrona e leva a versão que o cliente viu: outra
// versão é 409 com o estado atual. A gravação é a do store (`updateVaultwright`), dentro da fila
// do vault; a rota cuida da sessão, do log e do build.
import type { VaultConfig } from '@/types'
import { EMPTY_PROPERTY_CONFIG, type PropertyConfig } from '@/builder/property-types'
import { isHiddenProperty } from '@/builder/plugins/properties'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import {
  baseView, matchBaseEntry, orphanEntries, type BasePropertyConfig, type Visibility,
} from '@/builder/vaultwright'
import { baseKeyUses, type BaseKeyUses } from '@/lib/base-edit'
import { findKey, foldKey } from '@/lib/nfc'
import {
  REFUSAL_MESSAGES, keyLock, operationBlocksConfig, operationToken, readBases, resolveBasePath,
  type RefusalCode, type VaultBases,
} from '@/lib/property-ops'
import { PropertyError } from '@/lib/property-messages'
import { getBases } from '@/lib/vault'
import { readVaultwright, updateVaultwright } from '@/lib/vaultwright-store'
import { withVaultLock } from '@/lib/vault-write'

/**
 * Mudança só de configuração: a visibilidade de uma chave ou a `order` da base (as chaves na ordem
 * nova). As de opções chegam com a Task delas.
 */
export type ConfigChange =
  | { kind: 'visibility'; key: string; visibility: Visibility }
  | { kind: 'order'; order: string[] }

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
  /** Chave protegida em outra base: o formato não se troca (o valor é essa base). */
  otherBase: Record<string, string>
  /**
   * A base não tem entrada e o arquivo tem entrada órfã: mudar a configuração criaria uma entrada
   * nova e a órfã não se religaria mais a ela, então a mudança é recusada (`orphan`).
   */
  orphan: boolean
}

export const CONFIG_BUSY = 'A base tem uma operação em andamento ou parada; conclua-a antes de mudar a configuração'

const refused = (code: RefusalCode, detail?: string): PropertyError =>
  new PropertyError(422, detail ? `${REFUSAL_MESSAGES[code]}: ${detail}` : REFUSAL_MESSAGES[code], {
    code, ...(detail ? { detail } : {}),
  })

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

function toJson(c: BasePropertyConfig): BasePropertyConfig {
  return {
    ...(c.format !== undefined ? { format: c.format } : {}),
    ...(c.options !== undefined
      ? { options: c.options.map(o => ({ name: o.name, ...(o.color ? { color: o.color } : {}), ...(o.custom ? { custom: { ...o.custom } } : {}) })) }
      : {}),
    ...(c.visibility !== undefined ? { visibility: c.visibility } : {}),
    ...(c.protected === true ? { protected: true as const } : {}),
  }
}

async function stateOf(vault: VaultConfig, at: Located): Promise<BaseConfigState> {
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
    otherBase: Object.fromEntries(keys.flatMap(k => {
      const other = others.find(b => baseView(config, b, bases.all).isProtected(k))
      return other === undefined ? [] : [[k, other]]
    })),
    orphan: entryName === undefined && orphanEntries(entries, bases.all).length > 0,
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
    if (change.kind === 'visibility') {
      applied = { ...change, key: resolve(change.key) }
    } else {
      const order = change.order.map(resolve)
      if (new Set(order.map(foldKey)).size !== order.length) {
        throw new PropertyError(400, 'A ordem repete uma propriedade')
      }
      applied = { kind: 'order', order }
    }
    try {
      const after = await updateVaultwright(
        vault, at.basePath,
        b => applied.kind === 'visibility' ? b.setVisibility(applied.key, applied.visibility) : b.setOrder(applied.order),
        version, at.bases.all,
      )
      return { wrote: after.version !== before.version, basePath: at.basePath, applied, state: await stateOf(vault, at) }
    } catch (e) {
      if (e instanceof PropertyError && e.status === 409) {
        const now = await stateOf(vault, at)
        throw new PropertyError(409, e.message, { version: now.version, base: now.base })
      }
      throw e
    }
  })
}
