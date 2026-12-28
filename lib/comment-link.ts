// Liga a uma conta os comentários escritos com um nome e sem o id dela: os de antes do `author_id` e
// os escritos à mão. Quem diz que o nome é daquela conta é quem roda `scripts/link-comments.ts`.
import type { VaultConfig } from '@/types'
import { loadVaultIgnore } from '@/builder/vault-ignore'
import { isAccountId } from '@/lib/account-id'
import { readComments, rewriteComment } from '@/lib/comment-scan'
import type { Note } from '@/lib/comment-store'
import { editFrontmatterValue } from '@/lib/frontmatter-edit'
import { insertFrontmatterKey } from '@/lib/frontmatter-structure'
import { withVaultLock } from '@/lib/vault-write'

export interface LinkResult {
  found: number
  linked: number
  /** Os que não puderam ser regravados, e ficaram como estavam. */
  failed: string[]
}

/** Sem `write`, só conta. Só a linha `author_id` muda; o comentário de outra conta que existe não entra. */
export function linkComments(
  vault: VaultConfig,
  input: { author: string; user: { uid: string }; accountExists: (uid: string) => boolean; write: boolean },
): Promise<LinkResult> {
  const { author, user, accountExists, write } = input
  // O nome exato, sem trim: `" ana"` é outro.
  const isLoose = ({ frontmatter: { author: a, author_id: id } }: Note): boolean =>
    (typeof a === 'string' || typeof a === 'number') && String(a) === author && !(isAccountId(id) && accountExists(id))

  return withVaultLock(vault.slug, async () => {
    const loose = (await readComments(vault, loadVaultIgnore(vault.path))).filter(isLoose)
    const result: LinkResult = { found: loose.length, linked: 0, failed: [] }
    if (!write) return result
    const next = { type: 'text', value: user.uid } as const
    for (const comment of loose) {
      const done = await rewriteComment(comment, (now, text) => {
        if (!isLoose(now)) return null
        return Object.hasOwn(now.frontmatter, 'author_id')
          ? editFrontmatterValue(text, 'author_id', next)
          : insertFrontmatterKey(text, 'author_id', next, 'author')
      })
      if (done) result.linked++
      else result.failed.push(comment.path)
    }
    return result
  })
}
