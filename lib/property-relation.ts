// Regras puras do editor de relação (lista cujas opções são as notas de uma pasta): quais
// itens já resolvem para qual nota, quando o texto digitado pode virar uma nota nova e quais
// dicas distinguem dois chips de mesmo nome. Sem React nem Node (roda no navegador).
import type { OutsideNote, RelationEntry } from '@/builder/types'
import { enterPick, sameValue, type MenuEntry } from '@/lib/property-edit'
import { itemLabel, wikilinkTarget } from '@/lib/wikilink-label'
import { foldKey, nfc } from '@/lib/nfc'
import { IMAGE_EXT, isValidNoteName } from '@/lib/note-name'

/** O caminho da nota que o item cita, ou null quando o índice não a conhece. */
export function candidateOf(item: string, rel: RelationEntry): string | null {
  const key = item.trim()
  if (Object.hasOwn(rel.resolved, key)) return rel.resolved[key]
  return rel.candidates.find(c => c.link === key)?.path ?? null
}

export { IMAGE_EXT, isValidNoteName }

// O alvo do link do item em NFC sem caixa, ou null quando o item não é um link.
function targetFold(item: string): string | null {
  const target = wikilinkTarget(item)
  return target === null ? null : foldKey(target)
}

const fileOf = (path: string) => path.slice(path.lastIndexOf('/') + 1)

// As notas fora da base cujo arquivo tem o nome digitado.
function outsideNamed(text: string, rel: RelationEntry | null): OutsideNote[] {
  const low = foldKey(text.trim())
  return low === '' ? [] : (rel?.outside ?? []).filter(o => foldKey(fileOf(o.path)) === low)
}

// Algum item já cita a nota, pelo link que o editor grava ou pelo caminho.
function citesOutside(items: readonly string[], note: OutsideNote): boolean {
  const names = [targetFold(note.link), foldKey(note.path)]
  return items.some(i => {
    const target = targetFold(i)
    return target !== null && names.includes(target)
  })
}

/** A nota de nome igual ao digitado que espera uma chave para entrar na base: fica no lugar do Criar. */
export function relationOutside(
  text: string, rel: RelationEntry | null, items: readonly string[],
): OutsideNote | null {
  return outsideNamed(text, rel).find(o => !citesOutside(items, o)) ?? null
}

/** O item `[[texto]]` do "Criar nota", ou null quando o nome é inválido ou já existe (nota ou item). */
export function relationCreate(
  text: string, rel: RelationEntry | null, items: readonly string[],
): string | null {
  // Texto novo sai em NFC, e as comparações são em NFC sem caixa.
  const name = nfc(text.trim())
  if (!isValidNoteName(name)) return null
  const low = foldKey(name)
  // O nome não tem `/` e todo candidato está numa pasta: só o nome do arquivo pode coincidir, sem caixa.
  for (const c of rel?.candidates ?? []) {
    if (foldKey(fileOf(c.path)) === low) return null
  }
  if (outsideNamed(name, rel).length > 0) return null
  if (items.some(i => targetFold(i) === low)) return null
  return `[[${name}]]`
}

/** Quantas notas um salvamento pode criar: o `MAX_CREATE` do servidor (lib/note-create.ts). */
export const MAX_NEW_NOTES = 20

/** Uma nota nova num dos lugares do alvo. `folderLabel` é null com um lugar só; `/` é a raiz do vault. */
export interface CreateChoice {
  item: string
  name: string
  folder: string
  folderLabel: string | null
  ask: string[]
}

/** Uma escolha por lugar onde a nota do nome digitado pode nascer; nenhuma quando não dá para criar. */
export function relationCreates(
  text: string, rel: RelationEntry | null, items: readonly string[],
): CreateChoice[] {
  const item = relationCreate(text, rel, items)
  if (item === null || !rel?.places || rel.problem) return []
  const last = (folder: string) => (folder === '/' ? '/' : fileOf(folder))
  const count = new Map<string, number>()
  for (const p of rel.places) count.set(foldKey(last(p.folder)), (count.get(foldKey(last(p.folder))) ?? 0) + 1)
  const many = rel.places.length > 1
  return rel.places.map(({ folder, ask }) => ({
    item,
    name: item.slice(2, -2),
    folder,
    folderLabel: !many ? null : count.get(foldKey(last(folder)))! > 1 ? folder : last(folder),
    ask,
  }))
}

/** A identidade da escolha no menu: o item é o mesmo em todos os lugares. NUL não cabe num item. */
export const choiceKey = (c: CreateChoice): string => c.item + '\u0000' + c.folder

/** O que a pessoa tinha escolhido quando a gravação falhou. `from` são os itens de que ela partiu. */
export interface RelationDraft {
  from: string[]
  items: string[]
  creates: CreateChoice[]
  text: string
}

/**
 * O rascunho sobre os itens que o disco tem agora. Se eles mudaram, entra o que a pessoa pôs e sai o
 * que ela tirou; a nota que o disco já cita (a gravação deu certo e a resposta se perdeu) não nasce
 * outra vez. Com limite de uma página não há o que juntar: fica o do disco, e a escolha sai.
 */
export function resumeDraft(
  draft: RelationDraft, disk: readonly string[], limited: boolean,
): { items: string[]; creates: CreateChoice[] } {
  if (sameValue(draft.from, [...disk])) return { items: draft.items, creates: draft.creates }
  if (limited) return { items: [...disk], creates: [] }
  const cited = new Set(disk.map(targetFold))
  const made = new Set(draft.creates
    .filter(c => !draft.from.includes(c.item) &&
      (cited.has(foldKey(c.name)) || cited.has(foldKey(c.folder + '/' + c.name))))
    .map(c => c.item))
  const added = draft.items.filter(i => !draft.from.includes(i) && !disk.includes(i) && !made.has(i))
  const kept = disk.filter(i => !draft.from.includes(i) || draft.items.includes(i))
  const items = [...kept, ...added]
  return { items, creates: draft.creates.filter(c => !made.has(c.item) && items.includes(c.item)) }
}

/** Os `link` dos candidatos que algum item já cita (saem do menu). */
export function relationExclude(rel: RelationEntry | null, items: readonly string[]): string[] {
  if (!rel) return []
  const used = new Set<string>()
  for (const item of items) {
    const p = candidateOf(item, rel)
    if (p !== null) used.add(p)
  }
  return rel.candidates.filter(c => used.has(c.path)).map(c => c.link)
}

/**
 * O que o Enter sem opção ativa faz na relação: `{ value }` adiciona o item; `{ chosen: true }`
 * é uma nota que já está entre os itens (nada entra e o campo limpa, como na lista comum);
 * null é um texto que não serve, ou que só difere no acento de uma nota escolhida e ainda se pode criar
 * (nada entra e o texto fica). `create` é o que o texto novo vira:
 * null quando não se cria ou há mais de um lugar para escolher.
 */
export function relationEnterPick(
  entries: readonly MenuEntry[], text: string, items: readonly string[], rel: RelationEntry | null,
  create: string | null = relationCreate(text, rel, items),
): { value: string } | { chosen: true } | null {
  const p = enterPick(entries, text, items)
  const name = foldKey(text.trim())
  if (p.chosen) {
    const same = foldKey(p.value) === name || foldKey(itemLabel(p.value)) === name
    const offered = relationCreate(text, rel, items) !== null || relationOutside(text, rel, items) !== null
    return offered && !same ? null : { chosen: true }
  }
  if (entries.some(e => e.value === p.value)) {
    const path = rel ? candidateOf(p.value, rel) : null
    if (rel && path !== null && items.some(i => candidateOf(i, rel) === path)) return { chosen: true }
    return { value: p.value }
  }
  if (items.some(i => targetFold(i) === name)) return { chosen: true }
  const outside = relationOutside(text, rel, items)
  if (outside) return { value: outside.link }
  if (outsideNamed(text, rel).length > 0) return { chosen: true }
  return create === null ? null : { value: create }
}

/**
 * Dica para o `aria-label` do ×: null para o item de nome único; para os de nome repetido,
 * `hintOf(item)`; se dois do mesmo grupo dão a mesma dica, eles usam o item cru.
 */
export function removeHints(
  items: readonly string[], hintOf: (item: string) => string,
): (string | null)[] {
  const groups = new Map<string, number[]>()
  items.forEach((item, i) => {
    const label = itemLabel(item)
    const g = groups.get(label)
    if (g) g.push(i)
    else groups.set(label, [i])
  })
  const out: (string | null)[] = items.map(() => null)
  for (const idx of groups.values()) {
    if (idx.length < 2) continue
    const hints = idx.map(i => hintOf(items[i]))
    idx.forEach((i, n) => {
      out[i] = hints.filter(h => h === hints[n]).length > 1 ? items[i] : hints[n]
    })
  }
  return out
}
