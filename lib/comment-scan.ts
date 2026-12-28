// Os comentários de `_comments/`, onde o app escreve, para quem age em muitos de uma vez: levar para
// outra nota (`comment-move.ts`) e ligar a uma conta (`comment-link.ts`).
import fs from 'fs'
import path from 'path'
import { setImmediate as yieldLoop } from 'timers/promises'
import type { VaultConfig } from '@/types'
import { isScannedPath } from '@/builder/scanner'
import type { VaultIgnore } from '@/builder/vault-ignore'
import { isComment, listMarkdown, parseNote, readNote, type Note } from '@/lib/comment-store'
import { reasonOf } from '@/lib/error-reason'
import type { EditResult } from '@/lib/frontmatter-edit'
import { readBytes, replaceFileIfUnchanged } from '@/lib/vault-write'

/** Os comentários de `_comments/`. O arquivo que não se lê fica de fora, com um aviso. */
export async function readComments(vault: VaultConfig, ig: VaultIgnore): Promise<Note[]> {
  const files: { abs: string; path: string }[] = []
  for (const entry of fs.readdirSync(vault.path, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.toLowerCase() !== '_comments') continue
    listMarkdown(path.join(vault.path, entry.name), entry.name, files)
  }
  const comments: Note[] = []
  for (const [i, file] of files.entries()) {
    if (i > 0 && i % 20 === 0) await yieldLoop()
    if (!isScannedPath(`${file.path}.md`, ig)) continue
    try {
      const note = readNote(file.abs, file.path)
      if (note && isComment(note)) comments.push(note)
    } catch (e) {
      console.warn(`[comments] ${JSON.stringify(file.path)} não foi lido: ${reasonOf(e)}`)
    }
  }
  return comments
}

/**
 * Regrava o frontmatter de um comentário com o que `edit` devolve para o texto de agora (`null` =
 * ele não é mais o que se queria mudar). Roda dentro da trava do vault. `false` = ficou como estava.
 */
export async function rewriteComment(
  comment: Note, edit: (now: Note, text: string) => EditResult | null,
): Promise<boolean> {
  try {
    const bytes = await readBytes(comment.abs)
    if (!bytes) return false
    const text = bytes.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(bytes)) return false
    // Dos mesmos bytes que a gravação confere: o que se reconfere é o que se troca.
    const now = parseNote(text, comment.abs, comment.path)
    if (!isComment(now)) return false
    const edited = edit(now, text)
    return edited !== null && edited.ok && (await replaceFileIfUnchanged(comment.abs, Buffer.from(edited.text, 'utf8'), bytes))
  } catch (e) {
    console.warn(`[comments] ${JSON.stringify(comment.path)} não foi regravado: ${reasonOf(e)}`)
    return false
  }
}
