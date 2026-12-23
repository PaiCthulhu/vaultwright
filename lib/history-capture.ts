// O que entra no histórico de versões, e a captura das escritas do app: a nota de antes e a de
// depois, em dois tempos. A intenção é gravada antes da escrita: se o processo cair no meio, ou
// se a varredura de outro processo vir a nota primeiro, a versão sai com a origem certa.
import { extractFrontmatter } from '@/builder/frontmatter'
import { isCommentNote, isInCommentsFolder } from '@/builder/note-family'
import { HistoryUnavailable, withHistory, type VersionMeta } from '@/lib/history-store'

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

// Só a mensagem: a causa de um `HistoryUnavailable` pode trazer caminho da máquina.
const warn = (e: unknown): void => console.warn(`[history] ${e instanceof Error ? e.message : String(e)}`)

// O número da intenção, ou null se a nota não entra no histórico. Uma troca que faz da nota um
// comentário, ou o contrário, fica toda fora: metade do par não diria o que foi trocado.
function open(vaultPath: string, path: string, before: Buffer, after: Buffer, meta: VersionMeta): number | null {
  if (!isHistoryNote(path, before) || !isHistoryNote(path, after)) return null
  return withHistory(vaultPath, h => h.openIntent(path, before, after, meta))
}

// Escreve e fecha a intenção. Se fechar falhar, a escrita vale como foi, e a intenção aberta
// fica para a próxima varredura.
async function writeAndClose(vaultPath: string, intent: number, write: () => Promise<boolean>): Promise<boolean> {
  let wrote = false
  try {
    wrote = await write()
    return wrote
  } finally {
    try {
      withHistory(vaultPath, h => (wrote ? h.confirmIntent(intent) : h.cancelIntent(intent)))
    } catch (e) {
      warn(e)
    }
  }
}

/**
 * Envolve a troca de uma nota: guarda `before` e `after` como versões. `path` é o caminho
 * canônico no disco, sem `.md`; `write` só faz a troca e devolve se trocou (`false`, ou um erro,
 * cancela a versão). O histórico nunca impede a escrita nem muda o resultado: a falha dele é um
 * aviso no log.
 */
export async function captured(
  vaultPath: string,
  path: string,
  before: Buffer,
  after: Buffer,
  meta: VersionMeta,
  write: () => Promise<boolean>,
): Promise<boolean> {
  let intent: number | null = null
  try {
    intent = open(vaultPath, path, before, after, meta)
  } catch (e) {
    warn(e)
  }
  return intent === null ? write() : writeAndClose(vaultPath, intent, write)
}

/**
 * Como `captured`, mas lança `HistoryUnavailable` antes de escrever se não puder guardar o estado
 * atual (o de um comentário nunca é guardado). Depois da escrita, uma falha é só aviso: o disco
 * já mudou, e a intenção aberta fica para a varredura.
 */
export async function capturedStrict(
  vaultPath: string,
  path: string,
  before: Buffer,
  after: Buffer,
  meta: VersionMeta,
  write: () => Promise<boolean>,
): Promise<boolean> {
  const intent = open(vaultPath, path, before, after, meta)
  // O `code` da causa é o que aparece na mensagem.
  if (intent === null) throw new HistoryUnavailable({ code: 'comentário não entra no histórico' })
  return writeAndClose(vaultPath, intent, write)
}
