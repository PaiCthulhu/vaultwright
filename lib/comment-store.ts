// Escrita de comentários no vault: criar, editar e apagar arquivos dentro de
// `<vault>/_comments/`, e só ali. A outra parte do viewer que escreve no vault é a edição de
// propriedades (`lib/property-store.ts`), no arquivo da própria nota.
//
// O que este módulo garante:
//   - o frontmatter é sempre gerado aqui, com os textos entre aspas JSON (que é YAML
//     válido): nada do que o usuário manda vira YAML;
//   - o arquivo novo só aparece no nome final já inteiro e nunca sobrescreve outro;
//   - a edição troca o arquivo de uma vez (temporário + `rename`);
//   - todo caminho que vem de fora passa pelo `safePagePath` e pela checagem canônica
//     (`scannedVaultFile`), e a pasta de destino não pode passar por link;
//   - as escritas de um vault rodam uma de cada vez (`withVaultLock`), para o "conferir a
//     versão e gravar" do editar e a cascata do apagar não se cruzarem.
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import { createHash, randomInt } from 'crypto'
import matter from 'gray-matter'
import type { VaultConfig } from '@/types'
import type { PageComment, PageMeta } from '@/builder/types'
import { isInCommentsFolder, noteFamilyFields, parentRef } from '@/builder/note-family'
import { commentTime, toPageComment } from '@/builder/comments'
import { frontmatterTooHeavy, parseYamlFrontmatter, withinLimits } from '@/builder/frontmatter'
import { renderComment, type CommentRenderOptions } from '@/builder/comment-render'
import { isScannedPath } from '@/builder/scanner'
import { loadVaultIgnore, type VaultIgnore } from '@/builder/vault-ignore'
import { isAccountId } from '@/lib/account-id'
import { commentVersion } from '@/lib/comment-version'
import { yamlString } from '@/lib/frontmatter-edit'
import { safePagePath, scannedVaultFile, type VaultFile } from '@/lib/pending-page'
import { pageFilePath } from '@/lib/vault'
import {
  NotPlainDir, codeOf, ensureVaultDir, markWrote, overLocks, replaceFile, vaultLinkResolver, withVaultLock,
  writeNewFile, wroteFirst,
} from '@/lib/vault-write'

export const MAX_COMMENT_CHARS = 10_000
const COMMENTS_DIR = '_comments'
const NOT_REWRITTEN = 'O frontmatter do comentário não pôde ser regravado'
const NAME_ATTEMPTS = 10
// Uma cadeia de `parent` escrita à mão pode ser longa ou circular; a subida para aqui.
const MAX_CHAIN = 50

// Erro com o status HTTP que a rota devolve. `extra` vai junto no corpo da resposta.
export class CommentError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

const SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

// Relógio e sorteio trocáveis nos testes (colisão de nome, datas fixas).
export const commentHooks = {
  now: (): Date => new Date(),
  suffix: (): string => Array.from({ length: 4 }, () => SUFFIX_CHARS[randomInt(SUFFIX_CHARS.length)]).join(''),
}

// O sufixo que uma chave de criação dá na tentativa `attempt`: a mesma chave dá sempre os mesmos,
// e é por eles que o reenvio acha o arquivo que o primeiro pedido gravou.
function keySuffix(key: string, attempt: number): string {
  const hash = createHash('sha256').update(`${key}\0${attempt}`).digest()
  return Array.from({ length: 4 }, (_, i) => SUFFIX_CHARS[hash[i] % SUFFIX_CHARS.length]).join('')
}

// ─── Texto do arquivo ─────────────────────────────────────────────────────────

const pad = (n: number, len = 2): string => String(n).padStart(len, '0')

// ISO 8601 com o offset do servidor, sem milissegundos: `2026-11-16T15:30:12-03:00`.
export function isoWithOffset(d: Date): string {
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return (
    `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  )
}

// `parent` como o builder vai ler (`parentRef`): com colchetes quando o caminho sobrevive a
// eles; sem colchetes quando tem `#` ou `]`; `null` quando nenhum dos dois devolve o caminho
// (por exemplo um arquivo `Nota.md.md`).
export function parentValue(ref: string): string | null {
  for (const v of [`[[${ref}]]`, ref]) if (parentRef(v) === ref) return v
  return null
}

export interface CommentFields {
  parent: string // caminho no vault, sem `.md`
  author: string // o username da conta quando gravou, para quem lê o arquivo
  authorId: string // o `uid` da conta: é ele que diz de quem é o comentário
  createdAt: Date | null
  updatedAt: Date | null
  // Só na edição: o `parent` como está escrito no arquivo, mantido tal qual.
  rawParent?: string
  // Só na edição: as chaves que não são do servidor, escritas à mão, que a edição mantém.
  extra?: Record<string, unknown>
}

// As chaves que o servidor escreve. Qualquer outra é "extra".
const SERVER_KEYS = new Set(['note_type', 'parent', 'author', 'author_id', 'created_at', 'updated_at'])

// As chaves extras em YAML, pelo serializador do gray-matter (o `safeDump` do js-yaml, que
// põe aspas no que precisa). `''` sem extras.
function extraYaml(extra: Record<string, unknown> | undefined): string {
  if (!extra || Object.keys(extra).length === 0) return ''
  const dumped = matter.stringify('', extra).split('\n')
  const end = dumped.lastIndexOf('---')
  if (dumped[0] !== '---' || end <= 1) throw new Error('frontmatter extra não serializável')
  return dumped.slice(1, end).join('\n')
}

export function serializeComment(f: CommentFields, body: string): string {
  const parent = f.rawParent ?? parentValue(f.parent)
  if (parent === null) throw new CommentError(400, 'Caminho de nota não suportado')
  const lines = [
    '---', 'note_type: comment', `parent: ${yamlString(parent)}`,
    `author: ${yamlString(f.author)}`, `author_id: ${yamlString(f.authorId)}`,
  ]
  if (f.createdAt) lines.push(`created_at: ${isoWithOffset(f.createdAt)}`)
  if (f.updatedAt) lines.push(`updated_at: ${isoWithOffset(f.updatedAt)}`)
  const extra = extraYaml(f.extra)
  if (extra) lines.push(extra)
  lines.push('---')
  return `${lines.join('\n')}\n${body}\n`
}

// Corpo como vai para o disco: quebras de linha em `\n` e sem espaço nas pontas (o builder
// lê com trim). `null` se não for texto; quem chama confere vazio e tamanho.
export function normalizeBody(v: unknown): string | null {
  return typeof v === 'string' ? v.replace(/\r\n?/g, '\n').trim() : null
}

// Nome do arquivo: `<AAAA-MM-DD HHmmss> <username>-<4 caracteres>`, na hora do servidor. O
// username entra sem os caracteres que não cabem num nome de arquivo; o `author` do
// frontmatter guarda o original.
export function commentFileName(now: Date, username: string, suffix: string): string {
  const stamp =
    `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const clean = username.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '_').trim()
  // Corte por caractere, não por unidade UTF-16: metade de um emoji não é nome de arquivo.
  const user = Array.from(clean).slice(0, 40).join('').trim() || 'user'
  return `${stamp} ${user}-${suffix}`
}

// ─── Escrita de arquivo novo ──────────────────────────────────────────────────

// A pasta do comentário (`ensureVaultDir`), com a recusa que a rota devolve.
function ensureCommentDir(vaultPath: string, relDir: string): string {
  try {
    return ensureVaultDir(vaultPath, relDir)
  } catch (e) {
    if (e instanceof NotPlainDir) throw new CommentError(409, 'A pasta de comentários do vault não é uma pasta comum')
    throw e
  }
}

// ─── Leitura e resolução ──────────────────────────────────────────────────────

export interface Note {
  path: string // canônico, sem `.md`
  abs: string
  frontmatter: Record<string, unknown>
  body: string
  heavy?: true // frontmatter pesado demais: lido como ilegível
}

// Arquivo `.md` de uma nota do vault pelo caminho sem extensão, sem ler o conteúdo; `null`
// se o caminho é inseguro, não existe, o scanner não a visitaria ou não é o caminho canônico
// do arquivo.
export function locateNote(vault: VaultConfig, ig: VaultIgnore, ref: string): VaultFile | null {
  if (!safePagePath(ref)) return null
  const file = scannedVaultFile(vault.path, `${ref}.md`, ig)
  // Extensão em minúsculas, como o scanner exige: um `x.MD` o build não vê.
  if (!file || !file.rel.endsWith('.md')) return null
  return file
}

// Nota `.md` do vault pelo caminho sem extensão, lida do disco (`locateNote` + `readNote`).
function findNote(vault: VaultConfig, ig: VaultIgnore, ref: string): Note | null {
  const file = locateNote(vault, ig, ref)
  return file && readNote(file.abs, file.rel.slice(0, -3))
}

// `parseNote` do arquivo; `null` se ele sumiu.
export function readNote(abs: string, notePath: string): Note | null {
  let text: string
  try {
    text = fs.readFileSync(abs, 'utf-8')
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return null
    throw e
  }
  return parseNote(text, abs, notePath)
}

// Lê como o builder lê (CRLF → LF, frontmatter só em YAML pelo `parseYamlFrontmatter`,
// corpo com trim). Frontmatter ilegível (YAML quebrado, outro motor) ou que não é um mapa
// vira `{}` com o arquivo inteiro como corpo, como no `extractFrontmatter`. O pesado demais também
// (sem chegar ao parser, ou sem que o que ele leu siga adiante). O build ainda o lê, então quem diz se a nota aceita comentário é a página
// dela no build: um comentário pesado não tem página, e não vira mãe de ninguém.
export function parseNote(text: string, abs: string, notePath: string): Note {
  const raw = text.replace(/\r\n/g, '\n')
  const heavy: Note = { path: notePath, abs, frontmatter: {}, body: raw.trim(), heavy: true }
  if (frontmatterTooHeavy(raw)) return heavy
  try {
    const parsed = parseYamlFrontmatter(raw)
    const data: unknown = parsed.data
    if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new Error('frontmatter não é um mapa')
    if (!withinLimits(data)) return heavy
    return { path: notePath, abs, frontmatter: data as Record<string, unknown>, body: parsed.content.trim() }
  } catch {
    return { path: notePath, abs, frontmatter: {}, body: raw.trim() }
  }
}

// Comentário para a API: `note_type: comment` com um `parent` em texto.
export function isComment(n: Note): boolean {
  return noteFamilyFields(n.frontmatter).noteType === 'comment' && parentRef(n.frontmatter.parent) !== null
}

const sameNote = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

// Sobe por `parent` como o `groupComments` do builder: enquanto o alvo é comentário, sobe;
// o último comentário da cadeia é o principal e o alvo dele é a mãe. `mother` é `null`
// para um órfão: `parent` que não resolve, ciclo, ou alvo dentro de `_comments/` que não é
// comentário.
function climb(vault: VaultConfig, ig: VaultIgnore, start: Note): { principal: Note; mother: string | null } {
  const seen = [start.path]
  let cur = start
  for (let i = 0; i < MAX_CHAIN; i++) {
    const ref = parentRef(cur.frontmatter.parent)
    const next = ref ? findNote(vault, ig, ref) : null
    if (!next || seen.some(p => sameNote(p, next.path))) break
    if (!isComment(next)) return { principal: cur, mother: isInCommentsFolder(next.path) ? null : next.path }
    seen.push(next.path)
    cur = next
  }
  return { principal: cur, mother: null }
}

// A nota existe no build e é comentável (tem Propriedades e não é aba de uma barra).
export function isCommentableInBuild(vault: VaultConfig, notePath: string): 'ok' | 'not-built' | 'not-commentable' {
  const file = pageFilePath(vault.slug, notePath)
  if (!file) return 'not-built'
  try {
    const page = JSON.parse(fs.readFileSync(file, 'utf-8')) as PageMeta
    return page.commentable === true ? 'ok' : 'not-commentable'
  } catch {
    return 'not-built'
  }
}

// Opções do render restrito, com o `LinkResolver` do build.
function renderOptions(vault: VaultConfig, ig: VaultIgnore): CommentRenderOptions {
  const resolver = vaultLinkResolver(vault.path, ig)
  return { vaultSlug: vault.slug, resolveLink: t => resolver.resolve(t) }
}

const toComment = (n: Note, opts: CommentRenderOptions): PageComment =>
  toPageComment({ path: n.path, frontmatter: n.frontmatter, body: n.body }, opts)

// Alvo do editar e do apagar: um comentário existente dentro de `_comments/`.
function commentTarget(vault: VaultConfig, ig: VaultIgnore, p: string, invalidStatus = 404): Note {
  if (!safePagePath(p) || !isInCommentsFolder(p)) throw new CommentError(400, 'Caminho de comentário inválido')
  const note = findNote(vault, ig, p)
  if (!note || !isInCommentsFolder(note.path)) throw new CommentError(404, 'Comentário não encontrado')
  // O build o mostra: um 404 no apagar faria a tela tomá-lo por apagado.
  if (note.heavy) throw new CommentError(422, 'O frontmatter do comentário é pesado demais para o app ler')
  if (!isComment(note)) {
    throw new CommentError(
      invalidStatus,
      invalidStatus === 404 ? 'Comentário não encontrado' : 'O arquivo não é um comentário válido',
    )
  }
  return note
}

// Autoria para editar e apagar: só pelo id. O nome muda, e uma conta nova pode ter o de uma apagada.
function isAuthor(n: Note, uid: string): boolean {
  const id = n.frontmatter.author_id
  return isAccountId(id) && id === uid
}

export const wroteMother = wroteFirst

function parseTime(v: unknown): Date | null {
  const iso = commentTime(v)
  return iso === null ? null : new Date(iso)
}

// ─── Operações ────────────────────────────────────────────────────────────────

export interface CreatedComment {
  comment: PageComment
  // Caminho do comentário principal quando é resposta; `null` quando é principal.
  replyTo: string | null
  mother: string
  // Relógio do servidor logo depois da gravação: um build que começou depois disto viu o arquivo.
  writtenAt: number
}

// O comentário que um pedido anterior com os mesmos sufixos já gravou em `relDir`: da mesma conta,
// no mesmo alvo e com o mesmo corpo. O sufixo é curto, então sozinho não basta para dizer que é ele.
function findRepeat(
  vault: VaultConfig, ig: VaultIgnore, dir: string, relDir: string, suffixes: string[],
  wanted: { parent: string; body: string; authorId: string },
): Note | null {
  for (const file of fs.readdirSync(dir)) {
    if (!suffixes.some(s => file.endsWith(`-${s}.md`))) continue
    const note = findNote(vault, ig, `${relDir}/${file.slice(0, -3)}`)
    if (!note || !isComment(note) || !isAuthor(note, wanted.authorId) || note.body !== wanted.body) continue
    if (sameNote(parentRef(note.frontmatter.parent)!, wanted.parent)) return note
  }
  return null
}

// Cria um comentário em `parent` (uma nota comentável) ou uma resposta a `parent` (um
// comentário). Responder uma resposta grava o `parent` do principal da conversa.
// `body` já vem normalizado e conferido. `key` identifica o envio: repetido com a mesma chave e o
// mesmo conteúdo (o cliente desistiu de esperar, mas o arquivo foi gravado), devolve o comentário que
// já existe em vez de criar outro.
export function createComment(
  vault: VaultConfig,
  input: { parent: string; body: string; author: string; authorId: string; key?: string },
): Promise<CreatedComment> {
  return withVaultLock(vault.slug, async () => {
    // Sem um id válido o comentário nasceria sem dono.
    if (!isAccountId(input.authorId)) throw new Error('conta sem uid válido')
    if (!safePagePath(input.parent)) throw new CommentError(400, 'Caminho inválido')
    const ig = loadVaultIgnore(vault.path)
    const target = findNote(vault, ig, input.parent)
    if (!target) throw new CommentError(404, 'Nota ou comentário não encontrado')

    let mother: string
    let replyTo: string | null = null
    if (isComment(target)) {
      const chain = climb(vault, ig, target)
      if (chain.mother === null) throw new CommentError(400, 'O comentário não está ligado a uma nota')
      mother = chain.mother
      replyTo = chain.principal.path
    } else {
      if (isInCommentsFolder(target.path)) throw new CommentError(404, 'Nota ou comentário não encontrado')
      mother = target.path
    }

    const built = isCommentableInBuild(vault, mother)
    if (built === 'not-built') throw new CommentError(404, 'Nota não encontrada')
    if (built === 'not-commentable') throw new CommentError(400, 'A nota não aceita comentários')

    const relDir = `${COMMENTS_DIR}/${mother}`
    const now = commentHooks.now()
    const parent = replyTo ?? mother
    const content = serializeComment(
      { parent, author: input.author, authorId: input.authorId, createdAt: now, updatedAt: null },
      input.body,
    )

    // Conferido antes de criar qualquer pasta: nome seguro e visível para o build.
    const { key } = input
    const suffixes = Array.from({ length: NAME_ATTEMPTS }, (_, i) =>
      key === undefined ? commentHooks.suffix() : keySuffix(key, i),
    )
    const names = suffixes.map(s => commentFileName(now, input.author, s))
    for (const name of names) {
      const rel = `${relDir}/${name}`
      if (!safePagePath(rel)) throw new CommentError(400, 'Caminho de nota não suportado')
      if (!isScannedPath(`${rel}.md`, ig)) {
        throw new CommentError(409, 'A pasta de comentários está escondida pelo .viewerignore')
      }
    }

    // Renderizado antes de criar pasta ou gravar: um render que lança sai daqui com o disco
    // intacto (500 sem build). As mesmas opções servem para o comentário devolvido depois de
    // gravar: o arquivo novo entra no conjunto do build, mas o nome dele (com sufixo sorteado)
    // não é alvo de link nenhum do corpo.
    const opts = renderOptions(vault, ig)
    renderComment(input.body, opts)

    const dir = ensureCommentDir(vault.path, relDir)
    const repeat = key === undefined
      ? null
      : findRepeat(vault, ig, dir, relDir, suffixes, { parent, body: input.body, authorId: input.authorId })
    if (repeat) return { comment: toComment(repeat, opts), replyTo, mother, writtenAt: Date.now() }
    for (const name of names) {
      // O comentário vale só para o rastreio de arquivos do build: sem ele todo `.md` do projeto
      // entra na lista das rotas de comentários e de propriedades (docs/auth-and-hosting.md).
      const abs = path.join(/* turbopackIgnore: true */ dir, `${name}.md`)
      if (!(await writeNewFile(abs, content))) continue
      const writtenAt = Date.now()
      // Confere onde o arquivo ficou (sem ler o conteúdo) e monta o comentário com os bytes que
      // acabaram de ser gravados. Reler o arquivo recém-criado esperaria o antivírus: no
      // Windows, a primeira leitura de um arquivo novo aguarda a varredura dele, e com a máquina
      // carregada isso passa de segundos.
      const file = locateNote(vault, ig, `${relDir}/${name}`)
      if (!file || !isInCommentsFolder(file.rel)) {
        // O arquivo não ficou onde devia (apelido de caminho do Windows): desfaz.
        await fsp.unlink(abs).catch(() => undefined)
        throw new CommentError(400, 'Caminho de nota não suportado')
      }
      const note = parseNote(content, file.abs, file.rel.slice(0, -3))
      try {
        return { comment: toComment(note, opts), replyTo, mother, writtenAt }
      } catch (e) {
        throw markWrote(e, mother)
      }
    }
    throw new CommentError(500, 'Não foi possível criar o arquivo do comentário')
  })
}

export interface EditedComment {
  comment: PageComment
  mother: string | null
}

// Edita o corpo de um comentário. Só o autor; `version` é a `commentVersion` do comentário
// que o cliente leu, e a edição é recusada (409, com o comentário atual) se o arquivo mudou
// desde então. O frontmatter é regravado pelo serializador, mantendo `parent` e as chaves extras
// escritas à mão; o `author` passa a ser o username atual da conta. Um arquivo que não é um
// comentário válido (frontmatter ilegível, `note_type` ou `parent` trocados) é recusado com 422,
// sem regravar.
export function editComment(
  vault: VaultConfig,
  input: { path: string; body: string; version: string; username: string; uid: string },
): Promise<EditedComment> {
  return withVaultLock(vault.slug, async () => {
    const ig = loadVaultIgnore(vault.path)
    const note = commentTarget(vault, ig, input.path, 422)
    if (!isAuthor(note, input.uid)) throw new CommentError(403, 'Só o autor edita o comentário')
    const mother = climb(vault, ig, note).mother

    const opts = renderOptions(vault, ig)
    const createdAt = parseTime(note.frontmatter.created_at)
    const current = {
      body: note.body,
      createdAt: commentTime(note.frontmatter.created_at),
      updatedAt: commentTime(note.frontmatter.updated_at),
    }
    if (commentVersion(current) !== input.version) {
      throw new CommentError(409, 'O comentário mudou desde que foi aberto', {
        comment: toComment(note, opts),
      })
    }

    const extra: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(note.frontmatter)) if (!SERVER_KEYS.has(k)) extra[k] = v
    const rawParent = note.frontmatter.parent
    let content: string
    try {
      content = serializeComment(
        {
          parent: parentRef(rawParent)!,
          author: input.username,
          authorId: input.uid,
          createdAt,
          updatedAt: commentHooks.now(),
          rawParent: typeof rawParent === 'string' ? rawParent : undefined,
          extra,
        },
        input.body,
      )
    } catch (e) {
      if (e instanceof CommentError) throw e
      throw new CommentError(422, NOT_REWRITTEN)
    }
    // As chaves extras, regravadas em bloco, podem crescer: o app não leria o que gravou.
    if (frontmatterTooHeavy(content)) throw new CommentError(422, NOT_REWRITTEN)
    // Renderizado antes de gravar, como no criar: um render que lança deixa o arquivo como
    // estava (500 sem build).
    renderComment(input.body, opts)
    await replaceFile(note.abs, content)

    try {
      const after = readNote(note.abs, note.path)
      if (!after) throw new CommentError(404, 'Comentário não encontrado')
      return { comment: toComment(after, opts), mother }
    } catch (e) {
      throw markWrote(e, mother)
    }
  })
}

// Todos os `.md` dentro de `dir`, sem entrar em entrada com ponto nem em link.
export function listMarkdown(dir: string, rel: string, out: { abs: string; path: string }[]): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return
    throw e
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) listMarkdown(abs, `${rel}/${entry.name}`, out)
    else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push({ abs, path: `${rel}/${entry.name.slice(0, -3)}` })
    }
  }
}

async function removeFile(abs: string): Promise<boolean> {
  try {
    await overLocks(() => fsp.unlink(abs))
    return true
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return false
    throw e
  }
}

// Remove as pastas que ficaram vazias, de `dir` para cima, sem chegar a `stop`.
function pruneEmptyDirs(dir: string, stop: string): void {
  let cur = dir
  while (cur.length > stop.length && cur.toLowerCase().startsWith(stop.toLowerCase() + path.sep)) {
    try {
      fs.rmdirSync(cur)
    } catch {
      return
    }
    cur = path.dirname(cur)
  }
}

export interface DeletedComment {
  // Arquivos removidos, contando o próprio comentário.
  deleted: number
  mother: string | null
}

// Apaga um comentário: o autor, ou um admin. Apagar um principal apaga junto as respostas
// dele que estão em `_comments/` (todo comentário cuja cadeia de `parent` sobe até ele);
// apagar uma resposta apaga só o arquivo dela. As respostas saem antes do principal: se
// algo falhar no meio, o que sobrou continua numa conversa visível.
export function deleteComment(
  vault: VaultConfig,
  input: { path: string; uid: string; isAdmin: boolean },
): Promise<DeletedComment> {
  return withVaultLock(vault.slug, async () => {
    const ig = loadVaultIgnore(vault.path)
    const note = commentTarget(vault, ig, input.path)
    if (!input.isAdmin && !isAuthor(note, input.uid)) {
      throw new CommentError(403, 'Só o autor ou um admin apaga o comentário')
    }

    const chain = climb(vault, ig, note)
    const commentsRoot = path.join(fs.realpathSync.native(vault.path), note.path.split('/')[0])
    const targets: string[] = []
    if (sameNote(chain.principal.path, note.path)) {
      const files: { abs: string; path: string }[] = []
      listMarkdown(commentsRoot, note.path.split('/')[0], files)
      for (const f of files) {
        if (sameNote(f.path, note.path) || !isScannedPath(`${f.path}.md`, ig)) continue
        const other = readNote(f.abs, f.path)
        if (!other || !isComment(other)) continue
        if (sameNote(climb(vault, ig, other).principal.path, note.path)) targets.push(f.abs)
      }
    }
    targets.push(note.abs)

    let deleted = 0
    try {
      for (const abs of targets) if (await removeFile(abs)) deleted++
    } catch (e) {
      throw deleted > 0 ? markWrote(e, chain.mother) : e
    }
    for (const abs of targets) pruneEmptyDirs(path.dirname(abs), commentsRoot)
    return { deleted, mother: chain.mother }
  })
}
