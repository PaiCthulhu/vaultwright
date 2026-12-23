// Desfazer uma operação de propriedades numa nota: dos bytes de antes da operação, dos que ela
// deixou e dos de agora sai o que a nota passa a ser. Nota que ninguém tocou depois volta inteira;
// na editada depois, só as chaves que a operação mudou voltam, com o texto YAML de antes, e o resto
// sai byte a byte igual. Nada do que foi editado depois se perde: na dúvida, a nota fica como está.
// Puro: não toca em disco nem em banco.
import { frontmatterTooHeavy } from '@/builder/frontmatter'
import { valueCitesImage } from '@/builder/plugins/properties'
import { listItem } from '@/builder/property-types'
import {
  editFrontmatterValue,
  isPlainMap,
  readFrontmatterData,
  readFrontmatterModel,
  sameYamlValue,
  yamlString,
  type EditResult,
  type FrontmatterModel,
} from '@/lib/frontmatter-edit'
import {
  editListItems,
  putKeyBlock,
  readItemText,
  readKeyBlock,
  readKeyLead,
  readKeyMarks,
  removeFrontmatterKey,
  renameFrontmatterKey,
  splitScalar,
} from '@/lib/frontmatter-structure'
import { withinLimits } from '@/lib/history-view'
import { findKey, nfc, sameKey } from '@/lib/nfc'
import type { OpPlan } from '@/lib/property-ops'
import { decodeUtf8 } from '@/lib/vaultwright-store'

/** O que o desfazer precisa saber da operação. */
export type UndoPlan = Pick<OpPlan, 'kind' | 'key' | 'to' | 'copy' | 'option'>

export type NoteUndo =
  /** Igual a como a operação deixou: voltam os bytes de antes. */
  | { kind: 'whole'; bytes: Buffer }
  /** Editada depois: só as chaves da operação voltam. */
  | { kind: 'keys'; bytes: Buffer }
  /** Já está como antes. */
  | { kind: 'same' }
  /**
   * Fica como está: a chave da operação foi editada depois (`key-edited`), a nota não se lê
   * (`unreadable`) ou o editor não garante a mudança (`unsafe`).
   */
  | { kind: 'kept'; reason: 'key-edited' | 'unreadable' | 'unsafe' }

const SAME: NoteUndo = { kind: 'same' }
const EDITED: NoteUndo = { kind: 'kept', reason: 'key-edited' }
const UNSAFE: NoteUndo = { kind: 'kept', reason: 'unsafe' }
const UNREADABLE: NoteUndo = { kind: 'kept', reason: 'unreadable' }

// ─── Leitura ──────────────────────────────────────────────────────────────────

interface Note {
  text: string
  /** Vazio sem frontmatter. */
  data: Record<string, unknown>
  /** null sem frontmatter, ou quando o modelo de linhas não garante a edição. */
  model: FrontmatterModel | null
  hasFrontmatter: boolean
}

// null = ilegível: fora de UTF-8, YAML quebrado ou que não é mapa, ou pesado demais, no parser ou
// depois dele (aliases aninhados fariam a comparação dos valores não terminar).
function readNote(bytes: Buffer): Note | null {
  let text: string
  try {
    text = decodeUtf8(bytes)
  } catch {
    return null
  }
  if (frontmatterTooHeavy(text)) return null
  const read = readFrontmatterData(text)
  if (!read.ok) return read.reason === 'no-frontmatter' ? { text, data: {}, model: null, hasFrontmatter: false } : null
  if (!withinLimits(read.data)) return null
  const model = readFrontmatterModel(text)
  return { text, data: read.data, model: model.ok ? model.model : null, hasFrontmatter: true }
}

const variants = (note: Note, key: string): string[] => Object.keys(note.data).filter((k) => sameKey(k, key))

const lf = (s: string): string => s.replace(/\r\n/g, '\n')
// Mesmo texto, sem contar a quebra de linha: um editor pode ter trocado a do arquivo todo.
const sameText = (a: string, b: string): boolean => lf(a) === lf(b)

// A quebra da primeira linha, a mesma regra do modelo de linhas; null num texto de uma linha só.
function eolOf(text: string): string | null {
  const end = text.indexOf('\n')
  return end < 0 ? null : text[end - 1] === '\r' ? '\r\n' : '\n'
}

// O texto de antes com a quebra de agora, quando o arquivo trocou de quebra.
function withCurrentEol(block: string, before: Note, current: Note): string {
  const eol = eolOf(current.text)
  return eol === null || eol === eolOf(before.text) ? block : lf(block).replace(/\n/g, eol)
}

function finish(current: Note, r: EditResult): NoteUndo {
  if (!r.ok) return UNSAFE
  return r.text === current.text ? SAME : { kind: 'keys', bytes: Buffer.from(r.text, 'utf8') }
}

// ─── Voltar o texto da entrada ────────────────────────────────────────────────

// Depois de qual chave de agora a que saiu volta: a vizinha anterior mais próxima que ainda existe;
// sem nenhuma, antes da seguinte mais próxima; sem nenhuma também, no começo.
function placeOf(before: FrontmatterModel, key: string, current: FrontmatterModel | null): string | null {
  const now = current?.keyLines.map((k) => k.key) ?? []
  const then = before.keyLines.map((k) => k.key)
  const at = then.indexOf(key)
  for (let i = at - 1; i >= 0; i--) {
    const near = findKey(now, then[i])
    if (near !== undefined) return near
  }
  for (let i = at + 1; i < then.length; i++) {
    const near = findKey(now, then[i])
    if (near !== undefined) return now[now.indexOf(near) - 1] ?? null
  }
  return null
}

const commentsOf = (lead: string): string => (lf(lead).match(/^#.*$/gm) ?? []).join('\n')

// O frontmatter vazio que sobrou de um bloco que a própria operação criou sai também, a não ser que
// o corpo passe a ser lido como frontmatter.
function dropEmptyFrontmatter(text: string): string {
  const read = readFrontmatterModel(text)
  if (!read.ok) return text
  const { bom, lines, close } = read.model
  if (close !== 1 || lines[0].trim() !== '---' || lines[1].trim() !== '---') return text
  const bare = bom + lines.slice(2).join('')
  const reread = readFrontmatterData(bare)
  return !reread.ok && reread.reason === 'no-frontmatter' ? bare : text
}

// Tira a entrada que a operação criou. Um comentário de coluna 0 posto depois em cima dela é uma
// edição que ficaria solta, em cima de outra chave.
function removeEntry(before: Note, after: Note, current: Note, key: string): NoteUndo {
  const was = readKeyLead(after.text, key)
  const is = readKeyLead(current.text, key)
  if (was === null || is === null) return UNSAFE
  const added = commentsOf(is)
  if (added !== '' && added !== commentsOf(was)) return EDITED
  const r = removeFrontmatterKey(current.text, key)
  return finish(current, r.ok && !before.hasFrontmatter ? { ok: true, text: dropEmptyFrontmatter(r.text) } : r)
}

const DATE_TEXT = /\d{4}-\d{1,2}-\d{1,2}(?:[Tt \t]+\d[^\s,\]}"']*)?/g

// O valor da entrada para comparar: os textos em NFC, como a operação compara. As datas entram como
// estão escritas, porque o valor lido não diz se havia hora; um inteiro grande demais, que o número
// arredonda, não é igual a nada.
function comparable(value: unknown, block: string): unknown {
  const dates: string[] = []
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return nfc(v)
    if (typeof v === 'number') return Number.isInteger(v) && !Number.isSafeInteger(v) ? Symbol() : v
    if (v instanceof Date) dates.push(...(dates.length === 0 ? (block.match(DATE_TEXT) ?? ['']) : []))
    if (Array.isArray(v)) return v.map(walk)
    if (isPlainMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
    return v
  }
  return [walk(value), dates]
}

// A entrada de agora é a de `other` escrita de outro jeito? O painel de propriedades do Obsidian
// regrava o frontmatter inteiro quando uma propriedade muda, e isso não é edição das outras. Só com o
// mesmo valor do mesmo tipo, e sem nada que o valor não mostre: comentário, âncora, alias, etiqueta.
function rewritten(current: Note, key: string, now: string, other: Note, otherKey: string, block: string): boolean {
  if (nfc(key) !== nfc(otherKey)) return false
  if (!sameYamlValue(comparable(current.data[key], now), comparable(other.data[otherKey], block))) return false
  return [readKeyMarks(current.text, key), readKeyMarks(other.text, otherKey)].every((m) => m !== null && !m.comment && !m.tag)
}

// Criar, duplicar, trocar o formato, excluir e as opções: a entrada de `key` volta ao texto de
// antes se ainda é a que a operação deixou. null = foi editada depois.
function restoreEntry(before: Note, after: Note, current: Note, key: string): NoteUndo | null {
  const [was, left, is] = [before, after, current].map((note) => variants(note, key))
  // A operação não grava nota com duas grafias da chave: aqui não se sabe qual delas é.
  if (was.length > 1 || left.length > 1) return UNSAFE
  if (is.length > 1) return null
  if (was.length === 0 && is.length === 0) return SAME
  if (is.length === 1 && current.model === null) return UNSAFE

  const old = was.length === 1 ? readKeyBlock(before.text, was[0]) : null
  const done = left.length === 1 ? readKeyBlock(after.text, left[0]) : null
  if ((was.length === 1 && old === null) || (left.length === 1 && done === null)) return UNSAFE

  if (is.length === 0) {
    if (done !== null) return null
    // Excluída pela operação e ainda fora.
    const lead = readKeyLead(before.text, was[0])
    if (before.model === null || lead === null) return UNSAFE
    const place = placeOf(before.model, was[0], current.model)
    return finish(current, putKeyBlock(current.text, was[0], withCurrentEol(old!, before, current), place, lead))
  }
  // null aqui é âncora, alias ou aspas abertas, que a entrada da operação não tem.
  const now = readKeyBlock(current.text, is[0])
  if (now === null) return null
  if (old !== null && sameText(now, old)) return SAME
  if (done === null || !sameText(now, done)) {
    if (old !== null && rewritten(current, is[0], now, before, was[0], old)) return SAME
    if (done === null || !rewritten(current, is[0], now, after, left[0], done)) return null
  }
  if (old === null) return removeEntry(before, after, current, is[0])
  return finish(current, putKeyBlock(current.text, was[0], withCurrentEol(old, before, current), null))
}

// ─── Renomear a chave ─────────────────────────────────────────────────────────

// O nome volta, escrito como antes, e o valor de agora fica.
function restoreName(before: Note, current: Note, plan: UndoPlan): NoteUndo {
  const was = variants(before, plan.key)
  if (was.length !== 1 || before.model === null) return UNSAFE
  const [old] = was
  const renamed = variants(current, plan.to!)
  if (renamed.length === 1 && renamed[0] === old) return SAME
  if (!sameKey(plan.key, plan.to!)) {
    const back = variants(current, old)
    // Com as duas, alguém criou a antiga de novo; com nenhuma, alguém apagou a renomeada.
    if (back.length > 0) return back.length === 1 && renamed.length === 0 ? SAME : EDITED
  }
  if (renamed.length !== 1) return EDITED
  const { prefix } = before.model.keyLines.find((k) => k.key === old)!
  return finish(current, renameFrontmatterKey(current.text, renamed[0], old, prefix))
}

// ─── Renomear a opção ─────────────────────────────────────────────────────────

// O texto de um item ou valor solto como a operação o compara: aparado, em NFC.
function optionText(raw: unknown): string | null {
  const t = listItem(raw)
  return typeof t === 'string' ? nfc(t) : null
}

const itemsOf = (raw: unknown): unknown[] => (Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw])

// A chave foi editada depois: o nome antigo volta onde o valor de agora tem o novo, e o resto do
// valor fica. O que perderia um comentário ou não se reescreve é recusado.
function restoreOption(before: Note, current: Note, plan: UndoPlan): NoteUndo {
  const [was] = variants(before, plan.key)
  const is = variants(current, plan.key)
  if (is.length !== 1) return EDITED
  const [key] = is
  const old = itemsOf(before.data[was])
  const to = plan.to!
  // A nota já tinha os dois nomes: o novo que ela tem agora pode ser o dela, e trocá-lo o perderia.
  if (old.some((item) => optionText(item) === to)) return EDITED

  const raw = current.data[key]
  const texts = itemsOf(raw).map(optionText)
  if (!texts.includes(to)) return texts.includes(plan.option!) ? SAME : EDITED
  // O item que a nota tinha: um texto na mesma grafia (forma Unicode, espaços); um número, booleano ou
  // data com o texto YAML de antes, para não virar texto.
  const at = old.findIndex((item) => optionText(item) === plan.option)
  if (at < 0) return UNSAFE
  const name = old[at]
  const written = typeof name === 'string' ? yamlString(name) : readItemText(before.text, was, at)
  if (written === null) return UNSAFE

  let placed = texts.includes(plan.option!)
  const edits = new Map<number, string | null>()
  texts.forEach((t, i) => {
    if (t !== to) return
    edits.set(i, placed ? null : written)
    placed = true
  })
  const next = itemsOf(raw).flatMap((item, i) => {
    const edit = edits.get(i)
    return edit === undefined ? [item] : edit === null ? [] : [name]
  })
  const value = Array.isArray(raw) ? next : name
  // Como na operação: o valor que ela grava não passa a citar imagem do vault.
  if (valueCitesImage(value) && !valueCitesImage(raw)) return UNSAFE

  const block = readKeyBlock(current.text, key)
  if (block === null) return UNSAFE
  if (!Array.isArray(raw)) return finish(current, restoreScalar(current, key, block, name, written))
  const r = editListItems(current.text, key, edits, { text: written, value: name })
  if (r.ok || r.reason !== 'unsupported') return finish(current, r)
  // Lista em flow ou item em várias linhas: regravada em bloco, como a operação faz.
  if (readKeyMarks(current.text, key)?.comment !== false || !next.every((item) => typeof item === 'string')) return UNSAFE
  return finish(current, editFrontmatterValue(current.text, key, { type: 'multitext', value: next as string[] }))
}

// Troca um valor solto deixando os comentários da entrada.
function restoreScalar(current: Note, key: string, block: string, name: unknown, written: string): EditResult {
  const { prefix } = current.model!.keyLines.find((k) => k.key === key)!
  const end = block.indexOf('\n') + 1
  const eol = block[end - 2] === '\r' ? '\r\n' : '\n'
  const split = splitScalar(block.slice(prefix.length, end - eol.length))
  if (split !== null) {
    const r = putKeyBlock(current.text, key, `${prefix} ${written}${split.tail}${eol}${block.slice(end)}`, null)
    if (r.ok) {
      const reread = readFrontmatterData(r.text)
      if (reread.ok && sameYamlValue(reread.data[key], name)) return r
    }
  }
  if (typeof name !== 'string' || readKeyMarks(current.text, key)?.comment !== false) return { ok: false, reason: 'unsupported' }
  return editFrontmatterValue(current.text, key, { type: 'text', value: name })
}

// ─── De qual nota é o valor ───────────────────────────────────────────────────

/**
 * O que se vai gravar só tem o que a nota já mostra? É a prova para quando não se sabe de qual nota da
 * operação ela é: sem um valor que venha só do histórico, não há como gravar nela o de outra. Tirar a
 * propriedade criada e trocar o nome de volta não trazem valor; trocar o formato, só com os mesmos
 * itens e sem comentário; excluir e as opções sempre trazem.
 */
export function addsNothing(current: Buffer, written: Buffer, plan: UndoPlan): boolean {
  if (plan.kind === 'create' || plan.kind === 'duplicate' || plan.kind === 'rename') return true
  if (plan.kind !== 'retype') return false
  const [is, next] = [current, written].map(readNote)
  if (is === null || next === null) return false
  const [from, to] = [variants(is, plan.key), variants(next, plan.key)]
  if (from.length !== 1 || to.length !== 1) return false
  const marks = readKeyMarks(next.text, to[0])
  if (marks === null || marks.comment || marks.tag) return false
  const [now, then] = [itemKeys(is, from[0]), itemKeys(next, to[0])]
  return now.length === then.length && now.every((t, i) => t !== null && t === then[i])
}

// O texto de cada item, para comparar. null = não se compara: o arquivo diz de uma data ou de um número
// mais do que a tela mostra (segundos, fuso, casas que se arredondam), ou não se sabe como está escrito
// (lista em flow).
function itemKeys(note: Note, key: string): (string | null)[] {
  return itemsOf(note.data[key]).map((item, i) => {
    const shown = optionText(item)
    if (typeof item !== 'number' && !(item instanceof Date)) return shown
    const written = readItemText(note.text, key, i)
    // `7.50` é 7.5.
    const plain = typeof item === 'number' && written?.includes('.') ? written.replace(/\.?0+$/, '') : written
    return plain === shown ? shown : null
  })
}

// ─── A nota ───────────────────────────────────────────────────────────────────

/**
 * O que a nota passa a ser ao desfazer a operação: `before` e `after` são os bytes de antes e de
 * depois dela, `current` os de agora. A ordem das chaves, que a operação também pode ter mudado, só
 * volta na nota que volta inteira. `mixed`: a operação gravou a nota duas vezes com a edição de
 * outra pessoa no meio, que `before` não tem; aí a nota nunca volta inteira, e o texto de
 * antes só volta onde não trocaria calado essa edição.
 */
export function undoNote(before: Buffer, after: Buffer, current: Buffer, plan: UndoPlan, mixed = false): NoteUndo {
  if (current.equals(before)) return SAME
  if (!mixed && current.equals(after)) return { kind: 'whole', bytes: before }

  const [was, left, is] = [before, after, current].map(readNote)
  if (was === null || left === null || is === null) return UNREADABLE

  switch (plan.kind) {
    case 'rename':
      return restoreName(was, is, plan)
    case 'duplicate':
      // Depois de um `|+`, a cópia leva junto o comentário de coluna 0 que vinha em seguida: tirar só
      // a entrada o deixaria repetido.
      if (commentsOf(readKeyLead(left.text, plan.copy!) ?? '') !== '' && variants(is, plan.copy!).length > 0) return UNSAFE
      return restoreEntry(was, left, is, plan.copy!) ?? EDITED
    case 'create':
      return restoreEntry(was, left, is, plan.key) ?? EDITED
    case 'retype':
    case 'delete':
    case 'rename-option':
    case 'delete-option': {
      // Nestas, a operação só grava a nota de novo quando a própria chave mudou no meio (voltou, ganhou
      // outro valor ou a opção de novo): o texto de antes trocaria calado o que foi digitado ali.
      const r = restoreEntry(was, left, is, plan.key)
      if (r !== null && !(mixed && r.kind === 'keys')) return r
      return plan.kind === 'rename-option' ? restoreOption(was, is, plan) : EDITED
    }
  }
}
