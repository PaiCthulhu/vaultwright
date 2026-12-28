// Comentários cuja nota não está mais no caminho do `parent`: contar, levar para outra nota e seguir
// sozinhos a que o histórico viu mudar de caminho.
//   - Só os arquivos de `_comments/`, onde o app escreve. Os de outra pasta são de quem os escreveu.
//   - Só o `parent` do comentário principal muda: o arquivo fica onde está, porque a pasta não diz de
//     quem ele é, e as respostas apontam para o principal.
//   - Nada é apagado: para o app, uma nota "apagada" pode ser uma renomeação que ele não reconheceu.
import fs from 'fs'
import path from 'path'
import { setImmediate as yieldLoop } from 'timers/promises'
import type { VaultConfig } from '@/types'
import { isInCommentsFolder, parentRef } from '@/builder/note-family'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { readComments, rewriteComment } from '@/lib/comment-scan'
import {
  CommentError, isComment, isCommentableInBuild, locateNote, parentValue, readNote, type Note,
} from '@/lib/comment-store'
import { editFrontmatterValue } from '@/lib/frontmatter-edit'
import { normalizeForSearch } from '@/lib/gallery-search'
import { isShownPath } from '@/lib/history-note'
import { readHistory } from '@/lib/history-store'
import { safePagePath } from '@/lib/pending-page'
import { getPagesIndex } from '@/lib/vault'
import { codeOf, withVaultLock } from '@/lib/vault-write'

export interface LostComments {
  /** O caminho em que a nota estava, como o comentário o escreve. */
  path: string
  /** Principais e respostas. */
  count: number
  principals: Note[]
}

const keyOf = (notePath: string): string => notePath.toLowerCase()

// Não há mesmo nada neste caminho? Um erro que não seja o de ausência não prova que não.
function isAbsent(vaultPath: string, note: string): boolean {
  try {
    fs.lstatSync(path.join(vaultPath, ...`${note}.md`.split('/')))
    return false
  } catch (e) {
    return codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR'
  }
}

/**
 * Os comentários sem nota, pelo caminho em que ela estava (em minúsculas). Uma nota escondida pelo
 * `.viewerignore` não entra, nem a resposta cujo principal sumiu: esta não diz de que nota era.
 */
export async function lostComments(vault: VaultConfig): Promise<Map<string, LostComments>> {
  const ig = loadVaultIgnore(vault.path)
  const comments = new Map((await readComments(vault, ig)).map(n => [keyOf(n.path), n]))
  const lost = new Map<string, LostComments>()
  const present = new Set<string>()
  for (const start of comments.values()) {
    let top = start
    const seen = new Set([start])
    for (;;) {
      const next = comments.get(keyOf(parentRef(top.frontmatter.parent)!))
      if (!next || seen.has(next)) break
      seen.add(next)
      top = next
    }
    const ref = parentRef(top.frontmatter.parent)!
    const key = keyOf(ref)
    if (present.has(key)) continue
    let group = lost.get(key)
    if (!group) {
      // Um ciclo também para aqui: o alvo dele está em `_comments/`.
      if (isInCommentsFolder(ref) || !isShownPath(ref, ig) || !isAbsent(vault.path, ref)) {
        present.add(key)
        continue
      }
      group = { path: ref, count: 0, principals: [] }
      lost.set(key, group)
    }
    group.count++
    if (top === start) group.principals.push(start)
  }
  return lost
}

// Troca só o `parent`, e só se o arquivo ainda diz `from`. `false` = ficou como estava.
const reparent = (comment: Note, from: string, parent: string): Promise<boolean> =>
  rewriteComment(comment, (now, text) =>
    keyOf(parentRef(now.frontmatter.parent)!) === keyOf(from)
      ? editFrontmatterValue(text, 'parent', { type: 'text', value: parent })
      : null)

// `moved` e `left` contam conversas: a resposta vai com o principal.
async function reparentAll(group: LostComments, to: string): Promise<{ moved: number; left: number }> {
  const parent = parentValue(to)
  if (parent === null) return { moved: 0, left: group.principals.length }
  let moved = 0
  for (const principal of group.principals) if (await reparent(principal, group.path, parent)) moved++
  return { moved, left: group.principals.length - moved }
}

// A nota no disco, se um comentário pode apontar para ela.
function ownerNote(vault: VaultConfig, ig: VaultIgnore, ref: string): string | null {
  const file = locateNote(vault, ig, ref)
  const note = file && readNote(file.abs, file.rel.slice(0, -3))
  return note && !isComment(note) && !isInCommentsFolder(note.path) ? note.path : null
}

/**
 * Leva os comentários de cada nota que mudou de caminho para o caminho novo, pelo que o histórico
 * sabe. Não depende da varredura que viu a mudança: o que uma deixou por fazer, a seguinte faz.
 * Devolve as notas que receberam comentários. Com os comentários desligados no vault, não toca neles.
 */
export async function followMovedNotes(vault: VaultConfig): Promise<string[]> {
  if (vault.comments !== true) return []
  const lost = await lostComments(vault)
  if (lost.size === 0) return []
  const moves = readHistory(vault.path, h => h.movedTo([...lost.values()].map(g => g.path)))
  if (!moves || moves.size === 0) return []
  return withVaultLock(vault.slug, async () => {
    const ig = loadVaultIgnore(vault.path)
    const targets: string[] = []
    for (const group of lost.values()) {
      const moved = moves.get(group.path)
      const to = moved === undefined ? null : ownerNote(vault, ig, moved)
      if (to === null || !isAbsent(vault.path, group.path)) continue
      if ((await reparentAll(group, to)).moved > 0) targets.push(to)
    }
    return targets
  })
}

/** Leva os comentários da nota que estava em `from` para `to`, uma nota que aceita comentários. */
export function moveComments(
  vault: VaultConfig, input: { from: string; to: string },
): Promise<{ to: string; moved: number; left: number }> {
  return withVaultLock(vault.slug, async () => {
    if (!safePagePath(input.from) || !safePagePath(input.to)) throw new CommentError(400, 'Caminho inválido')
    const group = (await lostComments(vault)).get(keyOf(input.from))
    if (!group) throw new CommentError(404, 'Não há comentários sem nota neste caminho')
    const to = ownerNote(vault, loadVaultIgnore(vault.path), input.to)
    if (to === null || isCommentableInBuild(vault, to) === 'not-built') throw new CommentError(404, 'Nota não encontrada')
    if (isCommentableInBuild(vault, to) !== 'ok' || parentValue(to) === null) {
      throw new CommentError(400, 'A nota não aceita comentários')
    }
    return { to, ...(await reparentAll(group, to)) }
  })
}

export const TARGETS_MAX = 20
// Saber se uma nota aceita comentários é ler a página dela.
const TARGETS_READ_MAX = 300

/** As notas que aceitam comentários e têm `query` no título ou no caminho, as do título primeiro. */
export async function commentTargets(vault: VaultConfig, query: string): Promise<{ path: string; title: string }[]> {
  const q = normalizeForSearch(query.trim())
  const pages = getPagesIndex(vault.slug)
  const inTitle = pages.filter(p => normalizeForSearch(p.title).includes(q))
  const inPath = pages.filter(p => !normalizeForSearch(p.title).includes(q) && normalizeForSearch(p.path).includes(q))
  const found: { path: string; title: string }[] = []
  for (const [i, { path: note, title }] of [...inTitle, ...inPath].slice(0, TARGETS_READ_MAX).entries()) {
    if (i > 0 && i % 20 === 0) await yieldLoop()
    if (isCommentableInBuild(vault, note) === 'ok') found.push({ path: note, title })
    if (found.length === TARGETS_MAX) break
  }
  return found
}
