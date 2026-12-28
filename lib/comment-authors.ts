import type { PageMeta } from '@/builder/types'
import type { People } from '@/lib/comment-threads'
import { dbGetPeople } from '@/lib/db'

// As contas dos autores dos comentários da página e a de quem lê (`viewerUid`, '' se ela não existe
// mais). Os nomes vão ao viewer à parte do PageMeta: pageVersion(page) tem de continuar sendo o
// hash do JSON do disco, senão a aba aberta veria versão diferente e daria refresh em laço.
// {} quando a página não é comentável.
export function pagePeople(page: PageMeta, viewerUid: string): People {
  if (page.commentable !== true) return {}
  const comments = (page.comments ?? []).flatMap(t => [t.comment, ...t.replies])
  const uids = new Set([viewerUid, ...comments.map(c => c.authorId ?? '')])
  uids.delete('')
  return Object.fromEntries(dbGetPeople([...uids]))
}
