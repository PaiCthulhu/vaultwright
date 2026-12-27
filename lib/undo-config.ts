// Desfazer uma operação em massa nos arquivos de configuração: dos bytes de antes da operação, de
// depois dela e de agora, o que o arquivo passa a ser. Puro: sem disco e sem banco.
//
// O arquivo que ninguém mudou desde a operação volta inteiro. No que mudou, volta campo a campo o
// que a operação mudou nas chaves dela (de antes para depois) e que ainda está como ela deixou.
// A diferença entre antes e depois tem de ser só da operação: uma com configuração editada entre
// duas rodadas não chega aqui (não é desfazível). O que alguém mudou depois fica, e o resto do arquivo sai como estava (a árvore com ordem
// e texto cru do `lib/vaultwright-store.ts`). O que cada operação muda em cada arquivo está em
// `applyConfig` (`lib/property-ops.ts`) e no `MutableBase`.
//
// A exceção é a chave que a operação criou (criar, a cópia do duplicar): desfeita, a propriedade
// deixa de existir, então sai tudo dela na entrada da base e a declaração que a operação fez no
// `types.json`, com o que alguém configurou depois; uma configuração que sobrasse a mostraria como
// linha vazia. O que já havia com esse nome antes volta como era.
//
// Renomear: o nome volta e o valor atual vai com ele, como nas notas. Onde o nome antigo ainda tem
// valor próprio (o `types.json` de outra base, a configuração geral), um valor mudado no nome novo
// não o cobre: ficam os dois.
//
// `sharedKey`: o nome que deixa de existir na base (o novo de um renomear, a chave criada, a cópia)
// está em uso por outra base ou por uma nota de fora da operação. A declaração de tipo e a
// configuração geral dele, que valem para o vault inteiro, ficam como estão, e num renomear o nome
// antigo ganha cópia dos valores atuais que não tem. A entrada da base se desfaz igual.
//
// O resultado é `write` quando algum campo voltou (com `partial` se outro ficou); `kept: edited`
// quando nada voltou porque o que havia para voltar foi editado; `same` quando não há o que voltar
// (repetir o desfazer dá `same`).
import { matchBaseEntry } from '@/builder/vaultwright'
import { baseKeyUses, renameBaseKey } from '@/lib/base-edit'
import { findKey, foldKey, nfc } from '@/lib/nfc'
import { parseSnapshot as parseTypes } from '@/lib/obsidian-types'
import type { UndoPlan } from '@/lib/undo-note'
import {
  decodeUtf8,
  dropField,
  getField,
  isObject,
  jObject,
  jString,
  optionJ,
  optionName,
  optionSeed,
  parseSnapshot as parseVaultwright,
  serializeLike,
  setField,
  type JEntry,
  type JObject,
  type JValue,
} from '@/lib/vaultwright-store'

/** Um arquivo antes da operação, depois dela e agora (`null` = não existe). */
export interface FileSides {
  before: Buffer | null
  after: Buffer | null
  current: Buffer | null
}

export type FileUndo =
  /**
   * `partial`: algo que a operação mudou ficou como está, porque alguém o editou depois.
   * `dropsSettings`: sai algo que alguém configurou depois na chave criada, ou o alvo e o limite de uma
   * relação trocados depois que o formato dela volta.
   */
  | { kind: 'write'; bytes: Buffer; partial?: true; dropsSettings?: true }
  | { kind: 'remove' }
  | { kind: 'same' }
  | { kind: 'kept'; reason: 'edited' | 'unreadable' | 'unsafe' }

const SAME: FileUndo = { kind: 'same' }
const kept = (reason: 'edited' | 'unreadable' | 'unsafe'): FileUndo => ({ kind: 'kept', reason })

const sameBytes = (a: Buffer | null, b: Buffer | null): boolean => (a === null || b === null ? a === b : a.equals(b))

// O que se resolve só pelos bytes; undefined quando é preciso olhar os campos (e aí os lados `after`
// e `current` existem). `whole` false: o arquivo não volta inteiro nem quando ninguém o mudou.
function wholeFile(s: FileSides, whole = true): FileUndo | undefined {
  if (sameBytes(s.current, s.before) || sameBytes(s.before, s.after)) return SAME
  if (whole && sameBytes(s.current, s.after)) return s.before === null ? { kind: 'remove' } : { kind: 'write', bytes: s.before }
  // Apagado depois: não é recriado.
  if (s.current === null || s.after === null) return kept('edited')
  return undefined
}

// ─── Árvore ───────────────────────────────────────────────────────────────────

/** O que o desfazer fez até aqui: algum campo voltou, algum ficou porque foi editado depois. */
interface Outcome {
  changed: boolean
  edited: boolean
  /** Saiu algo que alguém configurou depois, com a chave criada ou com o formato que voltou. */
  settings?: boolean
}

// O mesmo valor, sem olhar a ordem dos campos nem o texto cru dos textos: outra ferramenta pode
// regravar o arquivo sem mudar nada. Ausente só é igual a ausente.
function sameValue(a: JValue | undefined, b: JValue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  if (a.kind === 'raw') return b.kind === 'raw' && a.text === b.text
  if (a.kind === 'string') return b.kind === 'string' && a.value === b.value
  if (a.kind === 'array') return b.kind === 'array' && a.items.length === b.items.length && a.items.every((x, i) => sameValue(x, b.items[i]))
  if (b.kind !== 'object' || a.entries.length !== b.entries.length) return false
  const other = new Map(b.entries.map(([k, v]) => [k, v]))
  return a.entries.every(([k, v]) => sameValue(v, other.get(k)))
}

// O par de uma chave do vault: a grafia exata, depois `findKey`.
function entryOf(o: JObject | undefined, key: string): JEntry | undefined {
  if (!o) return undefined
  const name = findKey(o.entries.map(([k]) => k), key)
  return name === undefined ? undefined : o.entries.find(([k]) => k === name)
}

const objectField = (o: JObject | undefined, key: string): JObject | undefined => {
  const v = o && getField(o, key)
  return isObject(v) ? v : undefined
}

// Põe `item` de volta em `list` na posição que tinha em `source`: depois da vizinha anterior que
// ainda existe, ou no começo.
function putBack<T>(list: T[], source: readonly T[], item: T, same: (a: T, b: T) => boolean): void {
  for (let i = source.indexOf(item) - 1; i >= 0; i--) {
    const at = list.findIndex(x => same(x, source[i]))
    if (at >= 0) return void list.splice(at + 1, 0, item)
  }
  list.unshift(item)
}

const sameName = (a: JEntry, b: JEntry): boolean => a[0] === b[0]

// Volta um campo de `current` ao que era em `before`, se ainda está como em `after`.
function undoField(name: string, before: JObject | undefined, after: JObject | undefined, current: JObject, out: Outcome): void {
  const was = before && getField(before, name)
  const now = getField(current, name)
  const left = after && getField(after, name)
  if (sameValue(was, left) || sameValue(now, was)) return
  if (!sameValue(now, left)) {
    out.edited = true
    return
  }
  if (was === undefined) dropField(current, name)
  else if (now === undefined) putBack(current.entries, before!.entries, before!.entries.find(([k]) => k === name)!, sameName)
  else current.entries.find(([k]) => k === name)![1] = was // o texto cru da chave fica
  out.changed = true
}

// Os bytes do arquivo desfeito, ou por que ele fica. A árvore já está mudada.
function finish<S extends { bytes: Buffer | null; text: string; bom: boolean }>(
  snap: S, root: JObject, out: Outcome, readable: (bytes: Buffer) => boolean,
): FileUndo {
  if (!out.changed) return out.edited ? kept('edited') : SAME
  const bytes = Buffer.from(serializeLike(snap, root), 'utf8')
  return readable(bytes) ? { kind: 'write', bytes, ...(out.edited && { partial: true }), ...(out.settings && { dropsSettings: true }) } : kept('unsafe')
}

const RELATION_FIELDS = ['relation', 'limit']

/** A chave que a operação criou, se criou alguma. */
const createdKey = (plan: UndoPlan): string | undefined =>
  plan.kind === 'create' ? plan.key : plan.kind === 'duplicate' ? plan.copy! : undefined

const entriesOf = (o: JObject | undefined, key: string): JEntry[] => (o?.entries ?? []).filter(([k]) => foldKey(k) === foldKey(key))

const sameEntries = (a: JEntry[], b: JEntry[]): boolean =>
  a.length === b.length && a.every(([k, v], i) => k === b[i][0] && sameValue(v, b[i][1]))

// Deixa a chave, em qualquer grafia, como estava em `before`: fora, quando não estava.
function resetKey(key: string, before: JObject | undefined, current: JObject, out: Outcome): void {
  const was = entriesOf(before, key)
  const now = entriesOf(current, key)
  if (sameEntries(was, now)) return
  const at = current.entries.indexOf(now[0])
  current.entries = current.entries.filter(e => !now.includes(e))
  if (at >= 0) current.entries.splice(at, 0, ...was)
  else for (const e of was) putBack(current.entries, before!.entries, e, sameName)
  out.changed = true
}

// Tira a chave que a operação criou, com o que houver nela.
function removeCreated(key: string, before: JObject | undefined, after: JObject | undefined, current: JObject, out: Outcome): void {
  const now = entriesOf(current, key)
  const changed = now.length > 0 && !sameEntries(now, entriesOf(after, key)) && !sameEntries(now, entriesOf(before, key))
  resetKey(key, before, current, out)
  if (changed) out.settings = true
}

// Põe de volta em `current` a chave `key`, que não está lá, com o valor dado: na grafia e no lugar que
// tinha em `before`, ou logo antes de `near`.
function returnKeyAs(key: string, value: JValue, before: JObject | undefined, current: JObject, near: JEntry): void {
  const source = entryOf(before, key)
  const entry: JEntry = [source?.[0] ?? key, value, source?.[2]]
  if (source) putBack(current.entries, before!.entries.map(e => (e === source ? entry : e)), entry, sameName)
  else current.entries.splice(current.entries.indexOf(near), 0, entry)
}

const isOptionOp = (plan: UndoPlan): boolean => plan.kind === 'rename-option' || plan.kind === 'delete-option'

// ─── types.json ───────────────────────────────────────────────────────────────

/** O `.obsidian/types.json` com as declarações que a operação mudou de volta. */
export function undoTypes(s: FileSides, plan: UndoPlan, sharedKey = false): FileUndo {
  if (isOptionOp(plan)) return SAME // as opções não mexem no arquivo
  const created = createdKey(plan)
  if (created !== undefined && sharedKey) return SAME // só mexeu na declaração desse nome, que fica
  // Um renomear que não mexeu no arquivo ainda leva para o nome antigo o tipo declarado depois.
  const declaredLater = plan.kind === 'rename' && s.current !== null && sameBytes(s.before, s.after) && !sameBytes(s.current, s.before)
  const whole = declaredLater ? undefined : wholeFile(s, !sharedKey || plan.kind !== 'rename')
  if (whole) return whole
  const read = (b: Buffer | null) => {
    const snap = b && parseTypes(b)
    return snap === null || typeof snap === 'string' ? undefined : snap
  }
  const before = read(s.before)
  const after = read(s.after)
  const current = read(s.current)
  if ((s.before !== null && !before) || (s.after !== null && !after) || !current?.tree) return kept('unreadable')

  const b = objectField(before?.tree ?? undefined, 'types')
  const a = objectField(after?.tree ?? undefined, 'types')
  let c = objectField(current.tree, 'types')
  if (!c) setField(current.tree, 'types', (c = jObject()))
  const types = c
  const out: Outcome = { changed: false, edited: false }
  const done = () => finish(current, current.tree!, out, bytes => typeof parseTypes(bytes) !== 'string')
  if (created !== undefined) {
    // Só a declaração que a operação mudou: a que já servia não é dela.
    if (!sameEntries(entriesOf(b, created), entriesOf(a, created))) removeCreated(created, b, a, types, out)
    return done()
  }
  if (plan.kind === 'rename' && moveType(plan, b, a, types, out, sharedKey)) return done()
  const names = [...new Set([...(b?.entries ?? []), ...(a?.entries ?? [])].map(([k]) => k))]
  const keys = plan.kind === 'rename' && !sharedKey ? [plan.key, plan.to!] : [plan.key]
  const folds = new Set(keys.map(foldKey))
  for (const name of names) {
    if (!folds.has(foldKey(name))) continue
    // A declaração que sairia de volta já foi feita de novo, noutra grafia.
    const returns = (b && getField(b, name)) !== undefined && (a && getField(a, name)) === undefined && getField(types, name) === undefined
    if (returns && types.entries.some(([k]) => foldKey(k) === foldKey(name) && (a && getField(a, k)) === undefined)) {
      out.edited = true
      continue
    }
    undoField(name, b, a, types, out)
  }
  return done()
}

// Renomear, com o tipo do nome novo trocado, tirado ou declarado depois da operação: o atual vai para
// o nome antigo. Devolve false quando ele está como a operação o deixou (vale a regra campo a campo).
function moveType(
  plan: UndoPlan, before: JObject | undefined, after: JObject | undefined, types: JObject, out: Outcome, shared: boolean,
): boolean {
  if (foldKey(plan.key) === foldKey(plan.to!)) return true // só a caixa: a declaração serve aos dois nomes
  const was = entryOf(before, plan.to!)
  const left = entryOf(after, plan.to!)
  const now = entryOf(types, plan.to!)
  if (sameValue(now?.[1], left?.[1])) return false
  const old = entryOf(types, plan.key)
  if (old && sameValue(now?.[1], was?.[1])) return true // já voltou
  if (!now || (old && !sameValue(old[1], now[1]))) {
    out.edited = true
    return true
  }
  if (!old) {
    returnKeyAs(plan.key, now[1], before, types, now)
    out.changed = true
  }
  // A declaração do nome novo que já existia e a operação não mudou não é dela.
  if (!shared && (!was || !sameValue(was[1], left?.[1]))) resetKey(plan.to!, before, types, out)
  return true
}

// ─── .vaultwright/properties.json ─────────────────────────────────────────────

// O que se sabe da chave numa base: `properties` e `order` da entrada.
interface BaseSide {
  props: JObject | undefined
  order: JValue[] | undefined
}

const sideOf = (entry: JObject | undefined): BaseSide => {
  const order = entry && getField(entry, 'order')
  return { props: objectField(entry, 'properties'), order: order?.kind === 'array' ? order.items : undefined }
}

const isEmpty = (v: JValue | undefined): boolean => isObject(v) && v.entries.length === 0

const objectEntries = (bases: JObject | undefined): string[] => (bases?.entries ?? []).filter(([, v]) => isObject(v)).map(([k]) => k)

/**
 * O `.vaultwright/properties.json` com a configuração que a operação mudou, na entrada da base e na
 * geral, de volta. Num arquivo mudado, a versão 2, `properties`, `bases` e o caminho de hoje da
 * entrada ficam: não são campos da chave.
 */
export function undoVaultwright(s: FileSides, plan: UndoPlan, base: string, allBases: string[], sharedKey = false): FileUndo {
  // O nome em uso por outros fica com a geral que a operação copiou para ele: o arquivo não volta inteiro.
  const whole = wholeFile(s, !sharedKey || !copiedGeneral(s, plan))
  if (whole) return whole
  const before = s.before && parseVaultwright(s.before)
  const after = parseVaultwright(s.after!)
  const current = parseVaultwright(s.current!)
  if ((s.before && !before?.tree) || !after?.tree || !current?.tree) return kept('unreadable')
  const root = current.tree
  const out: Outcome = { changed: false, edited: false }

  const basesOf = (tree: JObject | null | undefined) => objectField(tree ?? undefined, 'bases')
  // A operação deixa a entrada no caminho da base. Antes, ela podia estar noutro (casada por caixa
  // ou pelo nome do arquivo), e esse saiu do arquivo.
  const left = objectField(basesOf(after.tree), base)
  const moved = new Set(objectEntries(basesOf(after.tree)))
  const candidates = objectEntries(basesOf(before?.tree)).filter(k => k === base || !moved.has(k))
  const oldName = matchBaseEntry(candidates, base, [base])
  const was = oldName === undefined ? undefined : objectField(basesOf(before?.tree), oldName)
  const known = allBases.includes(base) ? allBases : [...allBases, base]
  const nowName = matchBaseEntry(objectEntries(basesOf(root)), base, known)
  const now = nowName === undefined ? undefined : objectField(basesOf(root), nowName)

  if (left && now) {
    const undo = new BaseUndo(plan, sideOf(was), sideOf(left), sideOf(now), out,
      (key, option) => {
        const config = before?.config ?? null
        return { list: optionSeed(config, key, [option]).map(optionJ), ordered: findKey(config?.select.keys() ?? [], key) !== undefined }
      })
    undo.run()
    // A entrada que a operação criou sai quando nada mais ficou nela.
    const bare = now.entries.every(([k, v]) => (k === 'properties' && isEmpty(v)) || (k === 'order' && v.kind === 'array' && v.items.length === 0))
    if (!was && bare) {
      dropField(basesOf(root)!, nowName!)
      out.changed = true
    }
  } else if (left && was && !sameValue(was, left)) {
    out.edited = true // a entrada da base saiu depois: não é recriada
  }
  const generals = [before?.tree, after.tree, root].map(tree => objectField(tree ?? undefined, 'properties'))
  if (generals[2]) undoGeneral(plan, generals[0], generals[1], generals[2], out, sharedKey)
  return finish(current, root, out, bytes => parseVaultwright(bytes) !== null)
}

// O nome novo de um renomear ou duplicar, quando não é o mesmo nome noutra caixa: a configuração geral
// é por nome, e nele a operação copia a `relation` e as `colors` da origem (`copyGeneral` do store). A
// geral da origem nunca muda.
function newName(plan: UndoPlan): string | undefined {
  const name = plan.kind === 'rename' ? plan.to! : plan.kind === 'duplicate' ? plan.copy! : undefined
  return name === undefined || foldKey(name) === foldKey(plan.key) ? undefined : name
}

// A operação copiou configuração geral para o nome novo?
function copiedGeneral(s: FileSides, plan: UndoPlan): boolean {
  const name = newName(plan)
  if (name === undefined) return false
  const [before, after] = [s.before, s.after].map(b => entryOf(objectField((b && parseVaultwright(b)?.tree) ?? undefined, 'properties'), name))
  return !sameValue(before?.[1], after?.[1])
}

function undoGeneral(
  plan: UndoPlan, before: JObject | undefined, after: JObject | undefined, current: JObject, out: Outcome, shared: boolean,
): void {
  const name = newName(plan)
  const now = name === undefined ? undefined : entryOf(current, name)
  if (name === undefined || !now || !isObject(now[1])) return
  const old = entryOf(before, name)
  const left = entryOf(after, name)?.[1]
  if (old && !isObject(old[1])) return
  const was = old?.[1] as JObject | undefined
  const count = now[1].entries.length
  if (plan.kind === 'rename') moveGeneral(plan.key, before, was, isObject(left) ? left : undefined, now, current, out, shared)
  else if (!shared && isObject(left)) for (const field of ['relation', 'colors']) undoField(field, was, left, now[1], out)
  if (!old && count > 0 && isEmpty(now[1])) dropField(current, now[0])
}

// Renomear: cada campo que o nome novo ganhou ou que mudou nele (o que a operação copiou também) vai
// para o nome antigo, quando este não o tem; no nome novo fica o que já havia antes. O nome antigo com
// outro valor não é coberto: se o do nome novo é de depois da operação, ficam os dois.
function moveGeneral(
  key: string, before: JObject | undefined, was: JObject | undefined, left: JObject | undefined,
  now: JEntry, general: JObject, out: Outcome, shared: boolean,
): void {
  const fields = now[1] as JObject
  for (const field of [...fields.entries]) {
    const [name, value, raw] = field
    const first = was && getField(was, name)
    if (sameValue(value, first)) continue
    let target = entryOf(general, key)
    const own = isObject(target?.[1]) ? getField(target[1], name) : target?.[1]
    if (own === undefined) {
      if (!target) {
        returnKeyAs(key, jObject(), before, general, now)
        target = entryOf(general, key)!
      }
      ;(target[1] as JObject).entries.push([name, value, raw])
      out.changed = true
    } else if (!sameValue(own, value) && !sameValue(value, left && getField(left, name))) {
      out.edited = true
      continue
    }
    if (shared) continue
    if (first === undefined) dropField(fields, name)
    else field[1] = first
    out.changed = true
  }
}

type Seed = { list: JValue[]; ordered: boolean }

const isText = (v: JValue, fold: string): boolean => v.kind === 'string' && foldKey(v.value) === fold

// A entrada de uma base. Cada tipo de operação desfaz o que o método dela no `MutableBase` faz.
class BaseUndo {
  constructor(
    private readonly plan: UndoPlan,
    private readonly before: BaseSide,
    private readonly after: BaseSide,
    private readonly current: BaseSide,
    private readonly out: Outcome,
    /**
     * As `options` que a semente gravou numa base que não as declarava. `ordered`: vieram do
     * `select` geral, inteiras; senão são só a opção pedida e as coloridas, sem a posição delas.
     */
    private readonly seed: (key: string, option: string) => Seed,
  ) {}

  run(): void {
    const { plan } = this
    switch (plan.kind) {
      case 'create':
        this.leaveKey(plan.key)
        this.leaveOrder(plan.key)
        break
      case 'duplicate':
        this.leaveKey(plan.copy!)
        this.leaveOrder(plan.copy!)
        this.undoSettings() // a origem pode ter ganhado entrada e opções
        break
      case 'rename':
        this.renameKey()
        this.renameOrder()
        break
      case 'delete':
        this.returnKey()
        this.returnOrder(plan.key)
        break
      case 'retype':
      case 'rename-option':
      case 'delete-option':
        this.undoSettings()
        break
    }
  }

  private edited(): void {
    this.out.edited = true
  }

  private drop(name: string): void {
    dropField(this.current.props!, name)
    this.out.changed = true
  }

  // ─── A entrada da chave ─────────────────────────────────────────────────────

  // A chave que a operação criou: sai a entrada inteira, ou volta a que já havia com esse nome.
  private leaveKey(key: string): void {
    if (this.current.props) removeCreated(key, this.before.props, this.after.props, this.current.props, this.out)
  }

  private returnKey(): void {
    const was = entryOf(this.before.props, this.plan.key)
    if (!was || entryOf(this.after.props, this.plan.key)) return
    const now = entryOf(this.current.props, this.plan.key)
    if (now) {
      if (!sameValue(now[1], was[1])) this.edited()
    } else if (!this.current.props) {
      this.edited()
    } else {
      putBack(this.current.props.entries, this.before.props!.entries, was, sameName)
      this.out.changed = true
    }
  }

  // A entrada volta ao nome antigo no lugar em que está, com o que ganhou depois.
  private renameKey(): void {
    const { key, to } = this.plan
    const was = entryOf(this.before.props, key)
    const left = entryOf(this.after.props, to!)
    if (!left) return
    const now = entryOf(this.current.props, to!)
    const old = entryOf(this.current.props, key)
    if (!now) {
      if (was && !old) this.edited()
      return
    }
    if (old && old !== now) return this.edited() // o nome antigo já tem outra configuração
    this.undoOptions(was?.[1], left[1], now[1])
    if (!was && isEmpty(now[1])) return this.drop(now[0])
    const name = was?.[0] ?? key
    if (now[0] === name) return
    const { entries } = this.current.props!
    entries[entries.indexOf(now)] = [name, now[1], was?.[2]]
    this.out.changed = true
  }

  // O `format`, a `relation` e o `limit` (trocar o tipo) e as `options` da chave do plano; a entrada
  // que a operação criou sai quando fica vazia.
  private undoSettings(): void {
    const { key, kind } = this.plan
    const was = entryOf(this.before.props, key)
    const left = entryOf(this.after.props, key)
    if (!left) return
    const now = entryOf(this.current.props, key)
    if (!now) {
      if (was && !sameValue(was[1], left[1])) this.edited()
      return
    }
    if (kind === 'retype' && isObject(left[1]) && isObject(now[1])) {
      this.undoFormat(isObject(was?.[1]) ? was[1] : undefined, left[1], now[1])
    }
    this.undoOptions(was?.[1], left[1], now[1])
    if (!was && isEmpty(now[1])) this.drop(now[0])
  }

  // `relation` e `limit` seguem o `format`: voltam com ele, mesmo trocados depois (o alvo sozinho ainda
  // se leria como relação, e nada estaria desfeito), e ficam quando ele foi trocado depois.
  private undoFormat(before: JObject | undefined, left: JObject, now: JObject): void {
    const field = (o: JObject | undefined, name: string) => o && getField(o, name)
    const moved = (a: JObject | undefined, b: JObject) => RELATION_FIELDS.filter(f => !sameValue(field(a, f), field(b, f)))
    const was = field(before, 'format')
    const current = field(now, 'format')
    if (sameValue(was, field(left, 'format')) && sameValue(current, was)) {
      // A operação só trocou o alvo: cada campo por si.
      for (const f of RELATION_FIELDS) undoField(f, before, left, now, this.out)
      return
    }
    if (!sameValue(current, field(left, 'format')) && !sameValue(current, was)) {
      if (!sameValue(was, field(left, 'format')) || moved(before, left).length > 0) this.edited()
      return
    }
    undoField('format', before, left, now, this.out)
    for (const f of moved(before, now)) {
      // Com `now` dos dois lados, o campo volta seja qual for o valor dele.
      if (!sameValue(field(now, f), field(left, f))) this.out.settings = true
      undoField(f, before, now, now, this.out)
    }
  }

  // ─── As opções ──────────────────────────────────────────────────────────────

  // A lista que ninguém mudou volta inteira. Na editada, volta só a opção da operação. Uma lista que
  // a operação criou e alguém editou fica inteira: `options` presente é a lista toda (contrato do
  // arquivo), e tirar parte dela esconderia opções.
  private undoOptions(was: JValue | undefined, left: JValue, now: JValue): void {
    if (!isObject(left) || !isObject(now)) return
    const before = isObject(was) ? was : undefined
    const b = before && getField(before, 'options')
    const a = getField(left, 'options')
    const c = getField(now, 'options')
    if (sameValue(b, a) || sameValue(c, b)) return
    if (sameValue(c, a)) return undoField('options', before, left, now, this.out)
    if (c?.kind !== 'array' || a?.kind !== 'array') return this.edited()
    if (b === undefined) this.edited() // a opção volta, mas a lista que a operação criou fica
    if (this.plan.kind === 'rename-option') return this.renameOption(b, a.items, c.items)
    if (this.plan.kind === 'delete-option') return this.returnOption(b, c.items)
    if (b?.kind !== 'array') return this.edited()
    // Trocar o tipo acrescenta opções no fim: saem as que ainda estão como ela as pôs.
    for (const added of a.items) {
      const name = optionName(added)
      if (name === undefined || findOption(b.items, name)) continue
      const item = findOption(c.items, name)
      if (!item) continue
      if (sameValue(item, added)) this.removeItem(c.items, item)
      else this.edited()
    }
  }

  private removeItem(items: JValue[], item: JValue): void {
    items.splice(items.indexOf(item), 1)
    this.out.changed = true
  }

  // A opção (e a lista em que ela estava) de antes: a que a base declarava ou, sem `options`, a que a
  // semente gravou antes da mudança.
  private oldOption(b: JValue | undefined): Seed & { item: JObject | undefined } {
    const old = b?.kind === 'array' ? { list: b.items, ordered: true } : this.seed(this.plan.key, this.plan.option!)
    return { ...old, item: findOption(old.list, this.plan.option!) }
  }

  private renameOption(b: JValue | undefined, a: JValue[], c: JValue[]): void {
    const { option, to } = this.plan
    const now = findOption(c, to!)
    const old = findOption(c, option!)
    if (!now) {
      if (!old) this.edited()
      return
    }
    if (old) return this.edited() // duas opções nunca se fundem
    const left = findOption(a, to!)
    const was = this.oldOption(b).item
    // Não estava na lista: a operação a pôs no fim, e ela sai se ninguém a mudou.
    if (!was && sameValue(now, left)) return this.removeItem(c, now)
    setField(now, 'name', (was && getField(was, 'name')) ?? jString(nfc(option!.trim())))
    this.out.changed = true
    // A operação dá uma cor à opção que não tinha uma válida e tira o `custom` sem cor. Os dois
    // voltam juntos: o `custom` antigo ao lado de uma cor nova passaria a valer.
    if (!was || !left) return
    const fields = ['color', 'custom']
    if (fields.every(f => sameValue(getField(now, f), getField(left, f)))) {
      for (const f of fields) undoField(f, was, left, now, this.out)
    }
  }

  private returnOption(b: JValue | undefined, c: JValue[]): void {
    const { list, ordered, item } = this.oldOption(b)
    if (!item) return
    const now = findOption(c, this.plan.option!)
    if (now) {
      if (!sameValue(now, item)) this.edited()
      return
    }
    const near = (x: JValue, y: JValue) => optionName(x) !== undefined && optionName(x) === optionName(y)
    if (ordered) putBack(c, list, item, near)
    else c.push(item)
    this.out.changed = true
  }

  // ─── A `order` ──────────────────────────────────────────────────────────────

  private has(items: JValue[] | undefined, key: string): boolean {
    return items?.some(v => isText(v, foldKey(key))) ?? false
  }

  private leaveOrder(key: string): void {
    const items = this.current.order
    if (!items || this.has(this.before.order, key)) return
    for (const v of items.filter(x => isText(x, foldKey(key)))) this.removeItem(items, v)
  }

  // Os itens da chave que a operação tirou da `order`.
  private returnOrder(key: string): void {
    const source = this.before.order
    if (!source || !this.has(source, key) || this.has(this.current.order, key)) return
    if (!this.current.order) return this.edited()
    const near = (x: JValue, y: JValue) => y.kind === 'string' && isText(x, foldKey(y.value))
    for (const v of source.filter(x => isText(x, foldKey(key)))) putBack(this.current.order, source, v, near)
    this.out.changed = true
  }

  private renameOrder(): void {
    const { key, to } = this.plan
    // O item que a operação renomeou: o exato, depois sem caixa.
    const pick = (items: JValue[] | undefined, name: string) =>
      items?.find(v => v.kind === 'string' && v.value === name) ?? items?.find(v => isText(v, foldKey(name)))
    const was = pick(this.before.order, key)
    if (!was || !this.has(this.after.order, to!)) return
    const now = pick(this.current.order, to!)
    const sameKey = foldKey(key) === foldKey(to!)
    if (!now) {
      if (!this.has(this.current.order, key)) this.edited()
      return
    }
    if (sameValue(now, was)) return
    if (!sameKey && this.has(this.current.order, key)) {
      // O nome antigo já está lá. Com o novo também na `order` de antes, é o desfazer repetido.
      if (!this.has(this.before.order, to!)) this.edited()
      return
    }
    const items = this.current.order!
    items[items.indexOf(now)] = was
    this.out.changed = true
    // Um item solto que já fosse o nome novo saiu na ida.
    if (!sameKey) this.returnOrder(to!)
  }
}

function findOption(items: readonly JValue[], name: string): JObject | undefined {
  const n = nfc(name.trim())
  return items.find((o): o is JObject => optionName(o) === n)
}

// ─── .base ────────────────────────────────────────────────────────────────────

// As visões do `.base` citam a chave? O que não se lê conta como sim.
function cites(bytes: Buffer, key: string): boolean {
  try {
    const text = decodeUtf8(bytes)
    return !renameBaseKey(text, key, key).ok || baseKeyUses(text, key).view
  } catch {
    return true
  }
}

/**
 * O `.base`. Num arquivo mudado depois, só o renomear se desfaz (`renameBaseKey` ao contrário); as
 * citações que excluir tirou não têm como voltar para visões que mudaram.
 */
export function undoBaseFile(s: FileSides, plan: UndoPlan): FileUndo {
  if (plan.kind !== 'rename' && plan.kind !== 'delete') return SAME // só estas duas mexem no arquivo
  // Excluir não tirou nada de um arquivo que não citava a chave.
  if (plan.kind === 'delete' && s.before !== null && !cites(s.before, plan.key)) return SAME
  const whole = wholeFile(s)
  if (whole) return whole
  let text: string
  try {
    text = decodeUtf8(s.current!)
  } catch {
    return kept('unreadable')
  }
  // Renomear para o mesmo nome só confere se o arquivo se lê.
  if (!renameBaseKey(text, plan.key, plan.key).ok) return kept('unreadable')
  if (plan.kind === 'delete') return kept('edited')
  const r = renameBaseKey(text, plan.to!, plan.key)
  if (!r.ok) return kept('unsafe')
  if (r.text !== text) return { kind: 'write', bytes: Buffer.from(r.text, 'utf8') }
  // Nada cita o nome novo: ou já voltou, ou as colunas saíram depois.
  return baseKeyUses(text, plan.key).view ? SAME : kept('edited')
}
