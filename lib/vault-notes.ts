// As notas do vault lidas do disco, e quais o build lista: a leitura das operações de estrutura
// (`lib/property-ops.ts`) e da criação de notas (`lib/note-create.ts`).
import fsp from 'fs/promises'
import type { BaseNote } from '@/builder/base-filter'
import { extractFrontmatter, frontmatterTooHeavy, withinLimits } from '@/builder/frontmatter'
import { isInCommentsFolder, resolveFamilies } from '@/builder/note-family'
import { scanVault } from '@/builder/scanner'
import type { VaultIgnore } from '@/builder/vault-ignore'
import { codeOf, overLocks } from '@/lib/vault-write'

/** O código de erro do sistema (`EIO`, `EBUSY`…), só quando é texto não vazio: um `code` numérico não vira `detail`. */
export function systemCode(e: unknown): string | undefined {
  const code: unknown = codeOf(e)
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** O motivo de uma nota que não se leu: `note-unreadable`, com o código do sistema quando há, ou `too-heavy`. */
export interface Unread {
  reason: 'note-unreadable' | 'too-heavy'
  detail?: string
}

// Uma `.md` lida do disco. `frontmatter` é `{}` sem bloco ou com um que não se lê; aí `block` é o
// texto bruto do bloco, quando há um (`blockCites`).
export interface VaultNote {
  path: string
  title: string
  bytes: Buffer
  frontmatter: Record<string, unknown>
  block?: string
  /** A nota não pôde ser lida: o motivo (`note-unreadable`, com o código do sistema). `bytes` e `frontmatter` vêm vazios. */
  unread?: Unread
  /** Frontmatter pesado demais (`frontmatterTooHeavy`, `withinLimits`): `frontmatter` vem vazio, e as propriedades não se sabem. */
  heavy?: true
}

const READ_BATCH = 32
const SLICE_MS = 15

// Devolve o controle ao event loop quando o trecho síncrono passa de `SLICE_MS`.
export function slicer(): () => Promise<void> {
  let start = performance.now()
  return async () => {
    if (performance.now() - start < SLICE_MS) return
    await new Promise<void>(resolve => setImmediate(resolve))
    start = performance.now()
  }
}

const BLOCK_RE = /^\uFEFF?---[^\n]*\n([\s\S]*?)(?:\n---|$)/

/** O frontmatter de uma nota como `vaultNotes` o dá. */
export function noteFields(bytes: Buffer, title: string): Pick<VaultNote, 'frontmatter' | 'block' | 'heavy'> {
  const raw = bytes.toString('utf8').replace(/\r\n/g, '\n')
  const frontmatter = frontmatterTooHeavy(raw) ? null : extractFrontmatter(raw, title).frontmatter
  if (!frontmatter || !withinLimits(frontmatter)) return { frontmatter: {}, block: BLOCK_RE.exec(raw)?.[1] ?? '', heavy: true }
  const block = Object.keys(frontmatter).length === 0 ? BLOCK_RE.exec(raw)?.[1] : undefined
  return { frontmatter, ...(block !== undefined ? { block } : {}) }
}

// Toda `.md` do vault (escondidas e `_comments/` inclusive; com `ig`, menos as escondidas), na ordem
// da varredura, cada uma lida uma vez, em lotes assíncronos. Só a que sumiu (`ENOENT`) fica de fora; a
// que não se lê por outro erro vem com `unread`.
export async function* vaultNotes(vaultPath: string, ig?: VaultIgnore): AsyncGenerator<VaultNote> {
  const files = scanVault(vaultPath, ig)
  const pause = slicer()
  for (let i = 0; i < files.length; i += READ_BATCH) {
    const batch = files.slice(i, i + READ_BATCH)
    const read = await Promise.all(
      batch.map(f => overLocks(() => fsp.readFile(f.absolutePath)).catch((e: unknown) => ({ code: systemCode(e) }))),
    )
    for (const [j, bytes] of read.entries()) {
      if ('code' in bytes && !Buffer.isBuffer(bytes)) {
        if (bytes.code === 'ENOENT') continue
        const f = batch[j]
        const unread: Unread = bytes.code ? { reason: 'note-unreadable', detail: bytes.code } : { reason: 'note-unreadable' }
        yield { path: f.relativePath, title: f.title, bytes: Buffer.alloc(0), frontmatter: {}, unread }
        continue
      }
      const f = batch[j]
      yield { path: f.relativePath, title: f.title, bytes, ...noteFields(bytes, f.title) }
      await pause()
    }
  }
}

export function toBaseNote(n: { path: string; title: string; frontmatter: Record<string, unknown> }): BaseNote {
  const slash = n.path.lastIndexOf('/')
  return { path: n.path, name: n.title, folder: slash === -1 ? '/' : n.path.slice(0, slash), ext: 'md', frontmatter: n.frontmatter }
}

// As notas que viram página e são listadas, como o pipeline do build: sem filhas e sem
// `_comments/`. A não lida (e a pesada demais) fica de fora, mas entra na conta das famílias: a aba dela continua aba.
//
// `unknown`: as que seriam listadas e cujas propriedades não se sabem (as de fora e as de frontmatter
// que não se lê, que também estão em `listed`).
export function listedNotes(shown: readonly VaultNote[]): { listed: BaseNote[]; unknown: BaseNote[] } {
  const families = resolveFamilies(shown.map(n => ({ path: n.path, title: n.title, frontmatter: n.frontmatter })))
  const pages = shown.filter(n => !families.hidden.has(n.path) && !isInCommentsFolder(n.path))
  const unread = (n: VaultNote) => n.unread !== undefined || n.heavy === true
  return {
    listed: pages.filter(n => !unread(n)).map(toBaseNote),
    unknown: pages.filter(n => unread(n) || brokenBlock(n)).map(n => ({ ...toBaseNote(n), unread: true })),
  }
}

// A nota tem um frontmatter que não se lê.
export const brokenBlock = (n: VaultNote): boolean => (n.block ?? '').trim() !== ''
