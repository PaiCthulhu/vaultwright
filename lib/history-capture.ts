// O que entra no histórico de versões.
import { extractFrontmatter } from '@/builder/frontmatter'
import { isCommentNote, isInCommentsFolder } from '@/builder/note-family'

/**
 * A nota (`path` sem `.md`) entra no histórico? Fica fora tudo o que está em `_comments/` e o
 * que o build classifica como comentário pelo próprio frontmatter. Frontmatter ilegível é nota
 * comum, como no build.
 */
export function isHistoryNote(path: string, bytes: Buffer): boolean {
  if (isInCommentsFolder(path)) return false
  // Lê como o build lê: CRLF → LF, só YAML.
  const { frontmatter } = extractFrontmatter(bytes.toString('utf8').replace(/\r\n/g, '\n'), '')
  return !isCommentNote(frontmatter)
}
