import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import type { PageComment, PageMeta } from '@/builder/types'
import type { VaultConfig } from '@/types'

let mockToken: string | undefined
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (mockToken !== undefined ? { name, value: mockToken } : undefined),
  }),
}))
// O token traz papel e nome "velhos" de propósito em alguns casos: a rota tem de usar o banco.
vi.mock('@/lib/auth', () => ({
  COOKIE_NAME: 'vault_session',
  verifyToken: async (t: string) => {
    if (t === 'admin') return { userId: 1, username: 'root', isAdmin: true }
    if (t === 'ana') return { userId: 2, username: 'ana', isAdmin: false }
    if (t === 'bia') return { userId: 3, username: 'bia', isAdmin: false }
    if (t === 'bia-token-admin') return { userId: 3, username: 'root', isAdmin: true }
    if (t === 'sem-acesso') return { userId: 4, username: 'caio', isAdmin: false }
    if (t === 'apagado') return { userId: 99, username: 'ana', isAdmin: true }
    return null
  },
}))
const ANA = '11111111-1111-4111-8111-111111111111'
const BIA = '22222222-2222-4222-8222-222222222222'
const USERS: Record<number, { id: number; uid: string; username: string; is_admin: number }> = {
  1: { id: 1, uid: '00000000-0000-4000-8000-000000000000', username: 'root', is_admin: 1 },
  2: { id: 2, uid: ANA, username: 'ana', is_admin: 0 },
  3: { id: 3, uid: BIA, username: 'bia', is_admin: 0 },
  4: { id: 4, uid: '33333333-3333-4333-8333-333333333333', username: 'caio', is_admin: 0 },
}
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => USERS[id],
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && (userId === 2 || userId === 3),
}))
let vault: VaultConfig
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => (slug === 'v' ? vault : undefined),
}))
const runRebuild = vi.fn()
vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (...a: unknown[]) => runRebuild(...a),
}))

import { POST, PATCH, DELETE } from '@/app/api/vault/[slug]/comments/route'
import { GET as targetsGet, POST as movePost } from '@/app/api/vault/[slug]/comments/move/route'
import { buildVault } from '@/builder/pipeline'
import { extractFrontmatter, parseYamlFrontmatter } from '@/builder/frontmatter'
import { commentVersion } from '@/lib/comment-version'
import { commentHooks } from '@/lib/comment-store'
import { renderComment } from '@/builder/comment-render'
import { resetWriteLimit } from '@/lib/write-limit'

// O parser real, espionado: o que a API de comentários lhe manda.
vi.mock('@/builder/frontmatter', async importOriginal => {
  const m = await importOriginal<typeof import('@/builder/frontmatter')>()
  return { ...m, parseYamlFrontmatter: vi.fn(m.parseYamlFrontmatter) }
})
// O `renderComment` real, espionado: um teste o faz lançar.
vi.mock('@/builder/comment-render', async importOriginal => {
  const m = await importOriginal<typeof import('@/builder/comment-render')>()
  return { ...m, renderComment: vi.fn(m.renderComment) }
})

const MOTHER = 'Notas/Minha Nota'
const HANDLERS = { POST, PATCH, DELETE }

let root: string
let vaultDir: string

function write(rel: string, content: string) {
  const f = path.join(vaultDir, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}
const read = (p: string) => fs.readFileSync(path.join(vaultDir, `${p}.md`), 'utf-8')
const exists = (p: string) => fs.existsSync(path.join(vaultDir, `${p}.md`))
const fm = (p: string) => extractFrontmatter(read(p), 'x')

// Para conferir o texto de um comentário que a API vai criar sem abrir o arquivo novo: no
// Windows a primeira leitura de um arquivo recém-criado espera o antivírus terminar de varrê-lo,
// e com a máquina carregada essa espera passou dos 5 s de um teste. Espiona o `fsp.writeFile` do
// temporário que o `writeNewFile` dá ao nome final; a função devolvida confere, pelo `stat` (que
// não espera a varredura), que o arquivo final existe com o tamanho do que foi gravado, e devolve
// esse texto. Que o disco tem o mesmo comentário, os testes que rodam o build depois conferem.
function captureWrite(): (p: string) => string {
  const writes = vi.spyOn(fsp, 'writeFile')
  return p => {
    const text = String(writes.mock.lastCall?.[1])
    expect(fs.statSync(path.join(vaultDir, `${p}.md`)).size).toBe(Buffer.byteLength(text))
    return text
  }
}

// Todos os arquivos dentro do vault (caminho relativo com `/`), para provar onde se escreveu.
function allFiles(dir = vaultDir, rel = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? allFiles(path.join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`],
  )
}

async function build() {
  await buildVault(vault, { dataRoot: path.join(root, 'data') })
}
function builtPage(p: string): PageMeta {
  return JSON.parse(fs.readFileSync(path.join(root, 'data', 'v', 'pages', `${p}.json`), 'utf-8'))
}

async function call(
  method: 'POST' | 'PATCH' | 'DELETE',
  body: unknown,
  opts: { slug?: string; headers?: Record<string, string>; raw?: string } = {},
) {
  const slug = opts.slug ?? 'v'
  const req = new NextRequest(`http://localhost/api/vault/${slug}/comments`, {
    method,
    headers: opts.headers ?? { 'content-type': 'application/json' },
    body: opts.raw ?? JSON.stringify(body),
  })
  const res = await HANDLERS[method](req, { params: Promise.resolve({ slug }) })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json()) as any, headers: res.headers }
}

async function create(parent: string, body = 'oi', token = 'ana'): Promise<PageComment> {
  mockToken = token
  const res = await call('POST', { parent, body })
  expect(res.status).toBe(201)
  return res.json.comment
}

beforeEach(async () => {
  resetWriteLimit()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'comments-api-'))
  vaultDir = path.join(root, 'vault')
  vault = {
    slug: 'v', name: 'v', path: vaultDir, description: '', homePage: '', coverImage: null, comments: true,
  }
  write(`${MOTHER}.md`, '---\nstatus: ok\n---\nCorpo da nota.\n')
  write('Notas/Outra.md', '---\nstatus: ok\n---\nOutra.\n')
  write('Notas/Sem Props.md', 'Sem frontmatter.\n')
  write('Notas/Aba.md', `---\nnote_type: tab\nparent: "[[${MOTHER}]]"\n---\nAba.\n`)
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  await build()
  mockToken = 'ana'
  runRebuild.mockReset()
  runRebuild.mockResolvedValue({ ok: true, output: '' })
  vi.mocked(renderComment).mockReset() // volta ao render real
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('POST: criar', () => {
  it('cria o comentário em _comments/<mãe>/ com o frontmatter do servidor', async () => {
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2026, 10, 16, 15, 30, 12))
    const written = captureWrite()
    const res = await call('POST', { parent: MOTHER, body: '  Olá, **mundo**  ' })
    expect(res.status).toBe(201)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const c: PageComment = res.json.comment
    expect(res.json.replyTo).toBeNull()
    expect(c.path).toMatch(/^_comments\/Notas\/Minha Nota\/2026-11-16 153012 ana-[a-z0-9]{4}$/)
    expect(c.author).toBe('ana')
    expect(c.authorId).toBe(ANA)
    expect(c.body).toBe('Olá, **mundo**')
    expect(c.html).toContain('<strong>mundo</strong>')
    expect(c.createdAt).toBe(new Date(2026, 10, 16, 15, 30, 12).toISOString())
    expect(c.updatedAt).toBeNull()

    expect(written(c.path)).toMatch(
      /^---\nnote_type: comment\nparent: "\[\[Notas\/Minha Nota\]\]"\nauthor: "ana"\nauthor_id: "11111111-1111-4111-8111-111111111111"\ncreated_at: 2026-11-16T15:30:12[+-]\d\d:\d\d\n---\nOlá, \*\*mundo\*\*\n$/,
    )
    // Só o comentário foi escrito, e nada de temporário ficou para trás.
    expect(allFiles().sort()).toEqual(
      ['Notas/Aba.md', 'Notas/Minha Nota.md', 'Notas/Outra.md', 'Notas/Sem Props.md', `${c.path}.md`].sort(),
    )
  })

  it('pede o rebuild com a mãe na frente, sem esperar por ele', async () => {
    let finish!: (r: unknown) => void
    runRebuild.mockReturnValue(new Promise(r => { finish = r }))
    const res = await call('POST', { parent: MOTHER, body: 'oi' })
    expect(res.status).toBe(201)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [MOTHER] })
    finish({ ok: true, output: '' })
  })

  it('um rebuild que rejeita não derruba a resposta', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    runRebuild.mockRejectedValue(new Error('x'))
    expect((await call('POST', { parent: MOTHER, body: 'oi' })).status).toBe(201)
    await new Promise(r => setTimeout(r, 0))
    expect(err).toHaveBeenCalled()
  })

  it('o comentário devolvido é igual ao que o build grava depois', async () => {
    write('Mapa.canvas', '{"nodes":[],"edges":[]}')
    const body = 'Veja [[Outra]], [[Notas/Outra|a outra]], [[Mapa]] e [[Não Existe]].\n<b>cru</b>\n\n```dataviewjs\ndv.paragraph(1)\n```'
    const c = await create(MOTHER, body)
    const reply = await create(c.path, 'resposta com [[Minha Nota#Seção]]', 'bia')
    expect(c.html).toContain('href="/vault/v/Notas/Outra"')
    expect(c.html).toContain('href="/vault/v/Mapa"')
    expect(c.html).toContain('vault-dead-link')
    expect(c.html).toContain('&#x3C;b>cru&#x3C;/b>')

    await build()
    expect(builtPage(MOTHER).comments).toEqual([{ comment: c, replies: [reply] }])
  })

  it('aceita a mãe em outra caixa e grava o caminho canônico', async () => {
    const written = captureWrite()
    const c = await create('notas/minha nota')
    expect(extractFrontmatter(written(c.path), 'x').frontmatter.parent).toBe(`[[${MOTHER}]]`)
    expect(c.path.startsWith(`_comments/${MOTHER}/`)).toBe(true)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [MOTHER] })
  })

  it('responde um comentário: mesma pasta, parent = o comentário', async () => {
    const principal = await create(MOTHER)
    mockToken = 'bia'
    const written = captureWrite()
    const res = await call('POST', { parent: principal.path, body: 'resposta' })
    expect(res.status).toBe(201)
    expect(res.json.replyTo).toBe(principal.path)
    const reply: PageComment = res.json.comment
    expect(path.posix.dirname(reply.path)).toBe(`_comments/${MOTHER}`)
    expect(reply.author).toBe('bia')
    expect(extractFrontmatter(written(reply.path), 'x').frontmatter.parent).toBe(`[[${principal.path}]]`)
    expect(runRebuild).toHaveBeenLastCalledWith('v', { first: [MOTHER] })
  })

  it('responder uma resposta grava o parent do principal', async () => {
    const principal = await create(MOTHER)
    const reply = await create(principal.path, 'r1', 'bia')
    mockToken = 'ana'
    const written = captureWrite()
    const res = await call('POST', { parent: reply.path, body: 'r2' })
    expect(res.status).toBe(201)
    expect(res.json.replyTo).toBe(principal.path)
    expect(extractFrontmatter(written(res.json.comment.path), 'x').frontmatter.parent).toBe(`[[${principal.path}]]`)

    await build()
    const threads = builtPage(MOTHER).comments!
    expect(threads).toHaveLength(1)
    expect(threads[0].replies.map(r => r.body).sort()).toEqual(['r1', 'r2'])
  })

  it('responde um comentário escrito à mão fora de _comments/, gravando em _comments/', async () => {
    write('Notas/Recado.md', `---\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: zé\n---\nà mão\n`)
    const written = captureWrite()
    const reply = await create('Notas/Recado', 'resposta')
    expect(reply.path.startsWith(`_comments/${MOTHER}/`)).toBe(true)
    expect(extractFrontmatter(written(reply.path), 'x').frontmatter.parent).toBe('[[Notas/Recado]]')
  })

  it('colisão de nome: sorteia de novo e não sobrescreve', async () => {
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2026, 10, 16, 15, 30, 12))
    const taken = `_comments/${MOTHER}/2026-11-16 153012 ana-aaaa`
    write(`${taken}.md`, 'já existia')
    const suffix = vi.spyOn(commentHooks, 'suffix')
    suffix.mockReturnValueOnce('aaaa').mockReturnValueOnce('aaaa').mockReturnValueOnce('bbbb')
    const res = await call('POST', { parent: MOTHER, body: 'novo' })
    expect(res.status).toBe(201)
    expect(res.json.comment.path).toBe(`_comments/${MOTHER}/2026-11-16 153012 ana-bbbb`)
    expect(read(taken)).toBe('já existia')
  })

  it('colisão em todos os sorteios: 500, sem sobrescrever', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2026, 10, 16, 15, 30, 12))
    vi.spyOn(commentHooks, 'suffix').mockReturnValue('aaaa')
    const taken = `_comments/${MOTHER}/2026-11-16 153012 ana-aaaa`
    write(`${taken}.md`, 'já existia')
    expect((await call('POST', { parent: MOTHER, body: 'novo' })).status).toBe(500)
    expect(read(taken)).toBe('já existia')
    expect(runRebuild).not.toHaveBeenCalled()
    err.mockRestore()
  })

  it('sem hard link no disco: cria pelo plano B, sem sobrescrever', async () => {
    const link = vi.spyOn(fsp, 'link').mockRejectedValue(Object.assign(new Error('x'), { code: 'EPERM' }))
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2026, 10, 16, 15, 30, 12))
    vi.spyOn(commentHooks, 'suffix').mockReturnValueOnce('aaaa').mockReturnValue('bbbb')
    const taken = `_comments/${MOTHER}/2026-11-16 153012 ana-aaaa`
    write(`${taken}.md`, 'já existia')
    const written = captureWrite()
    const c = await create(MOTHER, 'plano b')
    expect(c.path).toBe(`_comments/${MOTHER}/2026-11-16 153012 ana-bbbb`)
    expect(extractFrontmatter(written(c.path), 'x').body).toBe('plano b')
    expect(link).toHaveBeenCalledTimes(2)
    expect(read(taken)).toBe('já existia')
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  it('vinte criações ao mesmo tempo dão vinte arquivos', async () => {
    const all = await Promise.all(
      Array.from({ length: 20 }, (_, i) => call('POST', { parent: MOTHER, body: `c${i}` })),
    )
    expect(all.every(r => r.status === 201)).toBe(true)
    expect(new Set(all.map(r => r.json.comment.path)).size).toBe(20)
  })

  it('o corpo não consegue virar frontmatter', async () => {
    const body = '---\nnote_type: tab\nauthor: root\n---\ntexto'
    const written = captureWrite()
    const c = await create(MOTHER, body)
    const parsed = extractFrontmatter(written(c.path), 'x')
    expect(parsed.frontmatter.note_type).toBe('comment')
    expect(parsed.frontmatter.author).toBe('ana')
    expect(parsed.body).toBe(body)
  })

  it('normaliza CRLF e tira o espaço das pontas', async () => {
    const written = captureWrite()
    const c = await create(MOTHER, '\r\n a\r\nb\rc \r\n')
    expect(c.body).toBe('a\nb\nc')
    expect(written(c.path).endsWith('---\na\nb\nc\n')).toBe(true)
  })

  it.each([
    ['nota inexistente', 'Notas/Nao Existe', 404],
    ['nota sem Propriedades', 'Notas/Sem Props', 400],
    ['aba', 'Notas/Aba', 400],
    ['path traversal', '../fora', 400],
    ['path traversal no meio', 'Notas/../../fora', 400],
    ['barra invertida', 'Notas\\Minha Nota', 400],
    ['segmento com ponto', '.obsidian/app', 400],
    ['caminho absoluto', 'C:/Windows/win', 400],
    ['stream do NTFS', 'Notas/Minha Nota::$DATA', 400],
    ['vazio', '', 400],
    ['não é texto', 5, 400],
  ])('recusa parent: %s', async (_, parent, status) => {
    const before = allFiles()
    const res = await call('POST', { parent, body: 'oi' })
    expect(res.status).toBe(status)
    expect(allFiles()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('recusa nota criada depois do último build (ainda não é comentável no build)', async () => {
    write('Notas/Nova.md', '---\nstatus: ok\n---\nNova.\n')
    expect((await call('POST', { parent: 'Notas/Nova', body: 'oi' })).status).toBe(404)
  })

  it('recusa nota que saiu do vault depois do build', async () => {
    fs.rmSync(path.join(vaultDir, `${MOTHER}.md`))
    expect((await call('POST', { parent: MOTHER, body: 'oi' })).status).toBe(404)
  })

  it('recusa resposta a comentário órfão e a arquivo inválido de _comments/', async () => {
    write('_comments/x/orfao.md', '---\nnote_type: comment\nparent: "[[Nao/Existe]]"\nauthor: ana\n---\noi\n')
    write('_comments/x/lixo.md', 'sem frontmatter')
    expect((await call('POST', { parent: '_comments/x/orfao', body: 'oi' })).status).toBe(400)
    expect((await call('POST', { parent: '_comments/x/lixo', body: 'oi' })).status).toBe(404)
  })

  it('corpo vazio, só espaço, ausente ou que não é texto: 400', async () => {
    for (const body of ['', '  \n\t ', undefined, 5, null, ['a']]) {
      expect((await call('POST', { parent: MOTHER, body })).status).toBe(400)
    }
    expect(allFiles().some(f => f.startsWith('_comments/'))).toBe(false)
  })

  it('corpo com 10.000 caracteres passa, com 10.001 não', async () => {
    expect((await call('POST', { parent: MOTHER, body: 'a'.repeat(10_000) })).status).toBe(201)
    expect((await call('POST', { parent: MOTHER, body: ` ${'a'.repeat(10_000)} ` })).status).toBe(201)
    expect((await call('POST', { parent: MOTHER, body: 'a'.repeat(10_001) })).status).toBe(400)
  })

  it('exige application/json', async () => {
    const raw = JSON.stringify({ parent: MOTHER, body: 'oi' })
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      expect((await call('POST', null, { raw, headers: { 'content-type': type } })).status).toBe(415)
    }
    expect((await call('POST', null, { raw, headers: {} })).status).toBe(415)
    expect((await call('POST', null, { raw, headers: { 'content-type': 'application/json; charset=utf-8' } })).status).toBe(201)
  })

  it('JSON inválido ou que não é objeto: 400', async () => {
    for (const raw of ['{', '5', '"x"', 'null', '[]']) {
      expect((await call('POST', null, { raw })).status).toBe(400)
    }
  })

  it('requisição grande demais: 413', async () => {
    const res = await call('POST', { parent: MOTHER, body: 'a'.repeat(200_000) })
    expect(res.status).toBe(413)
  })

  it('_comments escondida pelo .viewerignore: 409, sem escrever', async () => {
    write('.viewerignore', '_comments/\n')
    const res = await call('POST', { parent: MOTHER, body: 'oi' })
    expect(res.status).toBe(409)
    expect(fs.existsSync(path.join(vaultDir, '_comments'))).toBe(false)
  })

  it('_comments que é uma junção para fora do vault: 409, sem escrever lá', async () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    try {
      fs.symlinkSync(outside, path.join(vaultDir, '_comments'), 'junction')
    } catch {
      return // ambiente sem permissão para criar link
    }
    const res = await call('POST', { parent: MOTHER, body: 'oi' })
    expect(res.status).toBe(409)
    expect(fs.readdirSync(outside)).toEqual([])
  })

  it('username que não cabe em nome de arquivo: saneado no nome, intacto no author', async () => {
    USERS[2].username = '../a:b/c'
    try {
      const res = await call('POST', { parent: MOTHER, body: 'oi' })
      expect(res.status).toBe(201)
      const c: PageComment = res.json.comment
      expect(c.author).toBe('../a:b/c')
      expect(path.posix.dirname(c.path)).toBe(`_comments/${MOTHER}`)
      expect(path.posix.basename(c.path)).toMatch(/^\d{4}-\d\d-\d\d \d{6} __a_b_c-[a-z0-9]{4}$/)
    } finally {
      USERS[2].username = 'ana'
    }
  })

  it('author hostil não quebra o YAML', async () => {
    const hostile = 'ana: x\nnote_type: tab # "\'\\'
    USERS[2].username = hostile
    try {
      const written = captureWrite()
      const c = await create(MOTHER)
      expect(c.author).toBe(hostile)
      const parsed = extractFrontmatter(written(c.path), 'x').frontmatter
      expect(parsed.author).toBe(hostile)
      expect(parsed.note_type).toBe('comment')
    } finally {
      USERS[2].username = 'ana'
    }
  })

  it('sessão sem um id de conta que valha: 500, sem criar pasta nem arquivo', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const before = allFiles()
    USERS[2].uid = null as unknown as string
    try {
      expect((await call('POST', { parent: MOTHER, body: 'oi' })).status).toBe(500)
    } finally {
      USERS[2].uid = ANA
    }
    expect(allFiles()).toEqual(before)
    expect(fs.existsSync(path.join(vaultDir, '_comments'))).toBe(false)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('nota com # no nome: o parent é gravado de um jeito que o builder lê', async () => {
    write('Notas/C# e [x].md', '---\nstatus: ok\n---\nNota.\n')
    await build()
    const c = await create('Notas/C# e [x]')
    await build()
    expect(builtPage('Notas/C# e [x]').comments).toEqual([{ comment: c, replies: [] }])
  })
})

describe('PATCH: editar', () => {
  it('o autor edita: corpo novo, updated_at, o resto preservado', async () => {
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2026, 10, 16, 15, 30, 12))
    const c = await create(MOTHER, 'antes')
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2026, 10, 17, 9, 2, 0))
    runRebuild.mockClear()

    const res = await call('PATCH', { path: c.path, body: ' depois [[Outra]] ', version: commentVersion(c) })
    expect(res.status).toBe(200)
    const e: PageComment = res.json.comment
    expect(e).toMatchObject({
      path: c.path, author: 'ana', authorId: ANA, body: 'depois [[Outra]]', createdAt: c.createdAt,
      updatedAt: new Date(2026, 10, 17, 9, 2, 0).toISOString(),
    })
    expect(e.html).toContain('href="/vault/v/Notas/Outra"')
    expect(read(c.path)).toMatch(
      /^---\nnote_type: comment\nparent: "\[\[Notas\/Minha Nota\]\]"\nauthor: "ana"\nauthor_id: "11111111-1111-4111-8111-111111111111"\ncreated_at: 2026-11-16T15:30:12[+-]\d\d:\d\d\nupdated_at: 2026-11-17T09:02:00[+-]\d\d:\d\d\n---\ndepois \[\[Outra\]\]\n$/,
    )
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [MOTHER] })
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])

    await build()
    expect(builtPage(MOTHER).comments).toEqual([{ comment: e, replies: [] }])
  })

  it('editar uma resposta mantém o parent e pede o build da mãe', async () => {
    const principal = await create(MOTHER)
    const reply = await create(principal.path, 'r', 'bia')
    runRebuild.mockClear()
    const res = await call('PATCH', { path: reply.path, body: 'r2', version: commentVersion(reply) })
    expect(res.status).toBe(200)
    expect(fm(reply.path).frontmatter.parent).toBe(`[[${principal.path}]]`)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [MOTHER] })
  })

  it('versão desatualizada: 409 com o comentário atual, sem gravar', async () => {
    const c = await create(MOTHER, 'v1')
    const first = await call('PATCH', { path: c.path, body: 'v2', version: commentVersion(c) })
    expect(first.status).toBe(200)
    runRebuild.mockClear()
    const stale = await call('PATCH', { path: c.path, body: 'v3', version: commentVersion(c) })
    expect(stale.status).toBe(409)
    expect(stale.json.comment).toEqual(first.json.comment)
    expect(fm(c.path).body).toBe('v2')
    expect(runRebuild).not.toHaveBeenCalled()
    // Com a versão nova, passa.
    const ok = await call('PATCH', { path: c.path, body: 'v3', version: commentVersion(first.json.comment) })
    expect(ok.status).toBe(200)
  })

  it('arquivo mexido à mão (corpo trocado, sem updated_at): 409', async () => {
    const c = await create(MOTHER, 'v1')
    write(`${c.path}.md`, read(c.path).replace('v1', 'mexido no editor'))
    const res = await call('PATCH', { path: c.path, body: 'v2', version: commentVersion(c) })
    expect(res.status).toBe(409)
    expect(res.json.comment.body).toBe('mexido no editor')
  })

  it('duas edições ao mesmo tempo com a mesma versão: uma passa, a outra leva 409', async () => {
    const c = await create(MOTHER, 'v1')
    const version = commentVersion(c)
    vi.spyOn(commentHooks, 'now').mockReturnValue(new Date(2030, 0, 1))
    const [a, b] = await Promise.all([
      call('PATCH', { path: c.path, body: 'a', version }),
      call('PATCH', { path: c.path, body: 'b', version }),
    ])
    expect([a.status, b.status].sort()).toEqual([200, 409])
  })

  it('outro leitor não edita, e o admin também não', async () => {
    const c = await create(MOTHER, 'da ana')
    for (const token of ['bia', 'admin']) {
      mockToken = token
      runRebuild.mockClear()
      const res = await call('PATCH', { path: c.path, body: 'invadido', version: commentVersion(c) })
      expect(res.status).toBe(403)
      expect(fm(c.path).body).toBe('da ana')
      expect(runRebuild).not.toHaveBeenCalled()
    }
  })

  it('a conta que trocou de nome edita e apaga o que escreveu, e a edição grava o nome atual', async () => {
    const c = await create(MOTHER, 'da ana')
    USERS[2].username = 'bia2'
    try {
      const res = await call('PATCH', { path: c.path, body: 'x', version: commentVersion(c) })
      expect(res.status).toBe(200)
      expect(res.json.comment).toMatchObject({ author: 'bia2', authorId: ANA })
      expect(fm(c.path).frontmatter).toMatchObject({ author: 'bia2', author_id: ANA, parent: `[[${MOTHER}]]` })
      expect((await call('DELETE', { path: c.path })).status).toBe(200)
    } finally {
      USERS[2].username = 'ana'
    }
  })

  // `author: ana` escrito por outra conta: a `ana` de agora é uma conta nova com o nome da antiga.
  it.each([
    ['com o id da conta antiga', `author_id: "${BIA}"\n`],
    ['sem id', ''],
    ['com um id que não vale', `author_id: [${ANA}]\n`],
  ])('o nome sozinho não dá autoria: comentário %s', async (_, line) => {
    const p = `_comments/${MOTHER}/antigo`
    const text = `---\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: ana\n${line}---\nantigo\n`
    write(`${p}.md`, text)
    const version = commentVersion({ body: 'antigo', createdAt: null, updatedAt: null })
    expect((await call('PATCH', { path: p, body: 'x', version })).status).toBe(403)
    expect((await call('DELETE', { path: p })).status).toBe(403)
    expect(read(p)).toBe(text)
    mockToken = 'admin'
    expect((await call('PATCH', { path: p, body: 'x', version })).status).toBe(403)
    expect((await call('DELETE', { path: p })).status).toBe(200)
  })

  it('edita um comentário escrito à mão: mantém as chaves extras, o parent e o instante da criação', async () => {
    const p = `_comments/${MOTHER}/na mao`
    write(`${p}.md`, `---\nnote_type: comment\nparent: ${MOTHER}\nauthor: ana\nauthor_id: ${ANA}\ncreated_at: "2026-11-16T10:00:00+02:00"\ntags: [x, "a: b"]\nresolvido: true\nnota: "linha 1\\nlinha 2 --- # fim"\naninhado:\n  n: 3\n---\nà mão\n`)
    const current = { body: 'à mão', createdAt: '2026-11-16T08:00:00.000Z', updatedAt: null }
    const res = await call('PATCH', { path: p, body: 'editado', version: commentVersion(current) })
    expect(res.status).toBe(200)
    expect(res.json.comment.createdAt).toBe('2026-11-16T08:00:00.000Z')
    const parsed = fm(p).frontmatter
    expect(Object.keys(parsed).sort()).toEqual([
      'aninhado', 'author', 'author_id', 'created_at', 'nota', 'note_type', 'parent', 'resolvido', 'tags', 'updated_at',
    ])
    expect(parsed.parent).toBe(MOTHER)
    expect(parsed.author).toBe('ana')
    expect(parsed.tags).toEqual(['x', 'a: b'])
    expect(parsed.resolvido).toBe(true)
    expect(parsed.nota).toBe('linha 1\nlinha 2 --- # fim')
    expect(parsed.aninhado).toEqual({ n: 3 })
    expect(fm(p).body).toBe('editado')

    // Uma segunda edição mantém tudo de novo.
    const again = await call('PATCH', { path: p, body: 'de novo', version: commentVersion(res.json.comment) })
    expect(again.status).toBe(200)
    expect(fm(p).frontmatter.tags).toEqual(['x', 'a: b'])
    expect(fm(p).frontmatter.aninhado).toEqual({ n: 3 })
  })

  it.each([
    ['YAML quebrado', '---\nnote_type: comment\nparent: "[[x]]\nauthor: [ana\n---\ncorpo\n'],
    ['note_type trocado', `---\nnote_type: tab\nparent: "[[${MOTHER}]]"\nauthor: ana\n---\ncorpo\n`],
    ['parent que não é texto', '---\nnote_type: comment\nparent: [[x]]\nauthor: ana\n---\ncorpo\n'],
    ['frontmatter em JSON', '---json\n{"note_type":"comment","parent":"x","author":"ana"}\n---\ncorpo\n'],
    ['frontmatter em CoffeeScript', '---coffee\nnote_type: "comment"\nparent: "x"\nauthor: "ana"\n---\ncorpo\n'],
    ['motor desconhecido', '---toml\nnote_type = "comment"\nparent = "x"\nauthor = "ana"\n---\ncorpo\n'],
    ['motor herdado de Object.prototype', `---valueOf\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: ana\n---\ncorpo\n`],
  ])('arquivo que não é comentário válido (%s): 422, sem regravar', async (_, content) => {
    const p = `_comments/${MOTHER}/quebrado`
    write(`${p}.md`, content)
    const res = await call('PATCH', { path: p, body: 'x', version: commentVersion({ body: 'corpo', createdAt: null, updatedAt: null }) })
    expect(res.status).toBe(422)
    expect(read(p)).toBe(content)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('arquivo com a extensão em outra caixa não é comentário para a API (o build não o vê)', async () => {
    const p = `_comments/${MOTHER}/caixa`
    const content = `---\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: ana\n---\ncorpo\n`
    write(`${p}.MD`, content)
    const version = commentVersion({ body: 'corpo', createdAt: null, updatedAt: null })
    expect((await call('PATCH', { path: p, body: 'x', version })).status).toBe(404)
    expect((await call('DELETE', { path: p })).status).toBe(404)
    expect(fs.readFileSync(path.join(vaultDir, `${p}.MD`), 'utf-8')).toBe(content)
  })

  it('comentário com o motor YAML declarado (---YAML) continua comentário', async () => {
    const p = `_comments/${MOTHER}/yaml`
    write(`${p}.md`, `---YAML\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: ana\nauthor_id: ${ANA}\n---\ncorpo\n`)
    const res = await call('PATCH', { path: p, body: 'editado', version: commentVersion({ body: 'corpo', createdAt: null, updatedAt: null }) })
    expect(res.status).toBe(200)
    expect(fm(p).body).toBe('editado')
  })

  it.each(['js', 'javascript', 'JS'])('frontmatter em JavaScript (---%s) não roda: 422 no editar, 404 no apagar', async engine => {
    const p = `_comments/${MOTHER}/js`
    const g = globalThis as { __commentJsRan?: boolean }
    delete g.__commentJsRan
    const content = `---${engine}\n{ note_type: "comment", parent: "x", author: (globalThis.__commentJsRan = true, "ana") }\n---\ncorpo\n`
    write(`${p}.md`, content)
    const version = commentVersion({ body: 'corpo', createdAt: null, updatedAt: null })
    expect((await call('PATCH', { path: p, body: 'x', version })).status).toBe(422)
    expect((await call('DELETE', { path: p })).status).toBe(404)
    expect((await call('POST', { parent: p, body: 'x' })).status).not.toBe(201)
    expect(g.__commentJsRan).toBeUndefined()
    expect(read(p)).toBe(content)
  })

  it.each([
    ['fora de _comments/ (uma nota)', MOTHER, 400],
    ['comentário escrito à mão fora de _comments/', 'Notas/Recado', 400],
    ['path traversal', '_comments/../Notas/Minha Nota', 400],
    ['path traversal para fora do vault', '_comments/../../fora', 400],
    ['barra invertida', '_comments\\x', 400],
    ['segmento com ponto', '_comments/.x/y', 400],
    ['inexistente', '_comments/Notas/Minha Nota/nao existe', 404],
    ['arquivo de _comments/ que não é comentário', '_comments/x/lixo', [422, 404]],
    ['a pasta _comments em si', '_comments', 400],
  ])('recusa alvo: %s', async (_, target, status) => {
    write('Notas/Recado.md', `---\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: ana\n---\nà mão\n`)
    write('_comments/x/lixo.md', '---\nauthor: ana\n---\nnão é comentário\n')
    write('../fora.md', '---\nnote_type: comment\nparent: x\nauthor: ana\n---\nfora\n')
    const before = allFiles().map(f => [f, fs.readFileSync(path.join(vaultDir, f), 'utf-8')])
    const version = commentVersion({ body: 'à mão', createdAt: null, updatedAt: null })
    for (const method of ['PATCH', 'DELETE'] as const) {
      const res = await call(method, { path: target, body: 'x', version })
      const want = Array.isArray(status) ? status[method === 'PATCH' ? 0 : 1] : status
      expect(res.status).toBe(want)
    }
    expect(allFiles().map(f => [f, fs.readFileSync(path.join(vaultDir, f), 'utf-8')])).toEqual(before)
    expect(fs.readFileSync(path.join(root, 'fora.md'), 'utf-8')).toContain('fora')
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('comentário alcançado por uma junção dentro de _comments/: 404', async () => {
    const real = path.join(root, 'fora')
    fs.mkdirSync(real)
    fs.writeFileSync(path.join(real, 'c.md'), '---\nnote_type: comment\nparent: x\nauthor: ana\n---\nfora\n')
    fs.mkdirSync(path.join(vaultDir, '_comments'))
    try {
      fs.symlinkSync(real, path.join(vaultDir, '_comments', 'atalho'), 'junction')
    } catch {
      return // ambiente sem permissão para criar link
    }
    const version = commentVersion({ body: 'fora', createdAt: null, updatedAt: null })
    expect((await call('PATCH', { path: '_comments/atalho/c', body: 'x', version })).status).toBe(404)
    expect((await call('DELETE', { path: '_comments/atalho/c' })).status).toBe(404)
    expect(fs.readFileSync(path.join(real, 'c.md'), 'utf-8')).toContain('fora')
  })

  it('corpo vazio, corpo longo demais e versão ausente: 400', async () => {
    const c = await create(MOTHER, 'v1')
    const version = commentVersion(c)
    expect((await call('PATCH', { path: c.path, body: '  ', version })).status).toBe(400)
    expect((await call('PATCH', { path: c.path, body: 'a'.repeat(10_001), version })).status).toBe(400)
    expect((await call('PATCH', { path: c.path, body: 'x' })).status).toBe(400)
    expect((await call('PATCH', { path: c.path, body: 'x', version: 5 })).status).toBe(400)
    expect(fm(c.path).body).toBe('v1')
  })
})

describe('frontmatter pesado demais para o parser', () => {
  const ALIASES = `a: &a x\nl:\n${'  - *a\n'.repeat(21)}`
  const HEAVY_ERROR = 'O frontmatter do comentário é pesado demais para o app ler'
  const heavyComment = (parent: string) =>
    `---\nnote_type: comment\nparent: "[[${parent}]]"\nauthor: ana\n${ALIASES}---\ncorpo\n`
  // Nenhum texto com os aliases chegou ao parser pela API (o build não passa por este espião).
  const neverParsed = () => expect(vi.mocked(parseYamlFrontmatter).mock.calls.filter(([text]) => text.includes('*a'))).toEqual([])
  beforeEach(() => {
    vi.mocked(parseYamlFrontmatter).mockClear()
  })

  it('a mãe pesada recebe o comentário, e o build o anexa', async () => {
    write(`${MOTHER}.md`, `---\nstatus: ok\n${ALIASES}---\nCorpo.\n`)
    await build()
    const c = await create(MOTHER)
    const reply = await create(c.path)
    neverParsed()
    await build()
    expect(builtPage(MOTHER).comments).toEqual([{ comment: c, replies: [reply] }])
  })

  it('um comentário pesado fora de _comments/ não é tomado por nota: 404, sem gravar', async () => {
    write('Notas/C.md', heavyComment(MOTHER))
    write('Notas/R.md', '---\nnote_type: comment\nparent: "[[Notas/C]]"\nauthor: ana\n---\nr\n')
    await build()
    const before = allFiles()
    for (const parent of ['Notas/C', 'Notas/R']) expect((await call('POST', { parent, body: 'oi' })).status).toBe(404)
    expect(allFiles()).toEqual(before)
    neverParsed()
  })

  it('o arquivo pesado de _comments/ não se responde, não se edita nem se apaga, e não atrapalha os outros', async () => {
    const p = '_comments/Notas/Minha Nota/x'
    write(`${p}.md`, heavyComment(MOTHER))
    expect((await call('POST', { parent: p, body: 'oi' })).status).toBe(404)
    const patch = await call('PATCH', { path: p, body: 'novo', version: 'v' })
    expect([patch.status, patch.json.error]).toEqual([422, HEAVY_ERROR])
    const del = await call('DELETE', { path: p })
    expect([del.status, del.json.error]).toEqual([422, HEAVY_ERROR])
    expect(read(p)).toBe(heavyComment(MOTHER))
    const c = await create(MOTHER)
    expect((await call('PATCH', { path: c.path, body: 'novo', version: commentVersion(c) })).status).toBe(200)
    expect((await call('DELETE', { path: c.path })).json).toEqual({ deleted: 1 })
    neverParsed()
  })

  it('a edição não deixa o comentário pesado demais: 422, sem gravar', async () => {
    const p = '_comments/Notas/Minha Nota/y'
    // Regravada em bloco, a lista de itens curtos triplica de tamanho.
    const text = `---\nnote_type: comment\nparent: "[[${MOTHER}]]"\nauthor: ana\nauthor_id: ${ANA}\nm: [${'z,'.repeat(12_500)}z]\n---\ncorpo\n`
    write(`${p}.md`, text)
    const version = commentVersion({ body: 'corpo', createdAt: null, updatedAt: null })
    const res = await call('PATCH', { path: p, body: 'novo', version })
    expect([res.status, res.json.error]).toEqual([422, 'O frontmatter do comentário não pôde ser regravado'])
    expect(read(p)).toBe(text)
  })
})

describe('trava do Windows e falha depois da escrita', () => {
  const errno = (code: string) => Object.assign(new Error(code), { code })
  afterEach(() => vi.restoreAllMocks())

  it('editar insiste quando o rename é recusado por trava', async () => {
    const c = await create(MOTHER, 'antes')
    const real = fsp.rename.bind(fsp)
    let refusals = 0
    vi.spyOn(fsp, 'rename').mockImplementation(async (a, b) => {
      if (refusals < 2) {
        refusals++
        throw errno(refusals === 1 ? 'EPERM' : 'EBUSY')
      }
      return real(a, b)
    })
    const res = await call('PATCH', { path: c.path, body: 'depois', version: commentVersion(c) })
    expect(res.status).toBe(200)
    expect(refusals).toBe(2)
    expect(fm(c.path).body).toBe('depois')
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
  })

  it('editar que não consegue trocar o arquivo: 500, o antigo fica inteiro e sem temporário', async () => {
    const c = await create(MOTHER, 'antes')
    const before = read(c.path)
    runRebuild.mockClear()
    vi.spyOn(fsp, 'rename').mockRejectedValue(errno('EIO'))
    const res = await call('PATCH', { path: c.path, body: 'depois', version: commentVersion(c) })
    expect(res.status).toBe(500)
    expect(read(c.path)).toBe(before)
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('cascata que falha no meio: 500, mas o build é pedido com a mãe na frente', async () => {
    const c = await create(MOTHER, 'principal')
    const r = await create(c.path, 'resposta')
    runRebuild.mockClear()
    const real = fsp.unlink.bind(fsp)
    vi.spyOn(fsp, 'unlink').mockImplementation(async p => {
      if (String(p).endsWith(`${path.basename(c.path)}.md`)) throw errno('EIO')
      return real(p)
    })
    const res = await call('DELETE', { path: c.path })
    expect(res.status).toBe(500)
    expect(exists(r.path)).toBe(false)
    expect(exists(c.path)).toBe(true)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [MOTHER] })
  })
})

describe('DELETE: apagar', () => {
  it('apagar um principal leva as respostas junto e diz quantos arquivos saíram', async () => {
    const principal = await create(MOTHER, 'p')
    const r1 = await create(principal.path, 'r1', 'bia')
    const r2 = await create(r1.path, 'r2', 'ana')
    const outro = await create(MOTHER, 'outra conversa', 'bia')
    const respostaDoOutro = await create(outro.path, 'fica', 'ana')
    // Resposta de resposta escrita à mão, em outra pasta de _comments/.
    write('_comments/Avulsos/mao.md', `---\nnote_type: comment\nparent: "[[${r1.path}]]"\nauthor: zé\n---\nà mão\n`)
    // Fora de _comments/: a API não apaga.
    write('Notas/Recado.md', `---\nnote_type: comment\nparent: "[[${principal.path}]]"\nauthor: zé\n---\nfora\n`)
    runRebuild.mockClear()

    mockToken = 'ana'
    const res = await call('DELETE', { path: principal.path })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ deleted: 4 })
    for (const p of [principal.path, r1.path, r2.path, '_comments/Avulsos/mao']) expect(exists(p)).toBe(false)
    for (const p of [outro.path, respostaDoOutro.path, 'Notas/Recado', MOTHER]) expect(exists(p)).toBe(true)
    // A pasta que ficou vazia sai; a que ainda tem comentário fica.
    expect(fs.existsSync(path.join(vaultDir, '_comments', 'Avulsos'))).toBe(false)
    expect(fs.existsSync(path.join(vaultDir, '_comments', MOTHER))).toBe(true)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [MOTHER] })

    await build()
    expect(builtPage(MOTHER).comments).toEqual([{ comment: outro, replies: [respostaDoOutro] }])
  })

  it('apagar o último comentário remove as pastas vazias, mas não _comments', async () => {
    const c = await create(MOTHER)
    expect((await call('DELETE', { path: c.path })).json).toEqual({ deleted: 1 })
    expect(fs.readdirSync(path.join(vaultDir, '_comments'))).toEqual([])
  })

  it('apagar uma resposta apaga só ela', async () => {
    const principal = await create(MOTHER, 'p')
    const r1 = await create(principal.path, 'r1', 'bia')
    write('_comments/Avulsos/mao.md', `---\nnote_type: comment\nparent: "[[${r1.path}]]"\nauthor: zé\n---\nà mão\n`)
    mockToken = 'bia'
    const res = await call('DELETE', { path: r1.path })
    expect(res.json).toEqual({ deleted: 1 })
    expect(exists(principal.path)).toBe(true)
    expect(exists('_comments/Avulsos/mao')).toBe(true)
    expect(runRebuild).toHaveBeenLastCalledWith('v', { first: [MOTHER] })
  })

  it('o admin apaga o comentário de outro; outro leitor não', async () => {
    const c = await create(MOTHER, 'da ana')
    mockToken = 'bia'
    expect((await call('DELETE', { path: c.path })).status).toBe(403)
    expect(exists(c.path)).toBe(true)
    mockToken = 'admin'
    const res = await call('DELETE', { path: c.path })
    expect(res.status).toBe(200)
    expect(res.json).toEqual({ deleted: 1 })
    expect(exists(c.path)).toBe(false)
  })

  it('a dona do principal apaga a conversa com respostas de outros', async () => {
    const principal = await create(MOTHER, 'p', 'ana')
    await create(principal.path, 'r', 'bia')
    mockToken = 'ana'
    expect((await call('DELETE', { path: principal.path })).json).toEqual({ deleted: 2 })
  })

  it('apagar duas vezes: a segunda é 404', async () => {
    const c = await create(MOTHER)
    expect((await call('DELETE', { path: c.path })).status).toBe(200)
    expect((await call('DELETE', { path: c.path })).status).toBe(404)
  })

  it('comentário órfão em _comments/: o autor apaga, e o build é pedido sem frente', async () => {
    write('_comments/x/orfao.md', `---\nnote_type: comment\nparent: "[[Nao/Existe]]"\nauthor: ana\nauthor_id: ${ANA}\n---\noi\n`)
    const res = await call('DELETE', { path: '_comments/x/orfao' })
    expect(res.json).toEqual({ deleted: 1 })
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [] })
  })

  it('ciclo de parent escrito à mão não trava', async () => {
    write('_comments/x/a.md', `---\nnote_type: comment\nparent: "[[_comments/x/b]]"\nauthor: ana\nauthor_id: ${ANA}\n---\na\n`)
    write('_comments/x/b.md', '---\nnote_type: comment\nparent: "[[_comments/x/a]]"\nauthor: ana\n---\nb\n')
    expect((await call('POST', { parent: '_comments/x/a', body: 'oi' })).status).toBe(400)
    expect((await call('DELETE', { path: '_comments/x/a' })).status).toBe(200)
    expect(exists('_comments/x/b')).toBe(true)
  })
})

describe('corpo fundo demais e render que lança', () => {
  const FUNDO = '>'.repeat(3000)
  const ERRO = 'O comentário tem aninhamento demais'
  // Arquivos de `_comments/` com o conteúdo, para provar que nada foi criado nem alterado.
  const snapshot = () =>
    allFiles()
      .filter(f => f.startsWith('_comments/'))
      .map(f => [f, fs.readFileSync(path.join(vaultDir, f), 'utf-8')])

  it('POST com aninhamento demais: 400 com a mensagem fixa, sem gravar nem pedir build', async () => {
    const res = await call('POST', { parent: MOTHER, body: FUNDO })
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ error: ERRO })
    expect(snapshot()).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('PATCH com aninhamento demais: 400 com a mensagem fixa, o arquivo fica como estava', async () => {
    const c = await create(MOTHER, 'v1')
    const before = snapshot()
    runRebuild.mockClear()
    const res = await call('PATCH', { path: c.path, body: FUNDO, version: commentVersion(c) })
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ error: ERRO })
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('sem sessão continua 401 antes de olhar o corpo fundo', async () => {
    const c = await create(MOTHER, 'v1')
    mockToken = undefined
    expect((await call('POST', { parent: MOTHER, body: FUNDO })).status).toBe(401)
    expect((await call('PATCH', { path: c.path, body: FUNDO, version: commentVersion(c) })).status).toBe(401)
  })

  it('render que lança no POST: 500 antes de gravar, sem pedir build', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(renderComment).mockImplementation(() => {
      throw new Error('render quebrou')
    })
    const res = await call('POST', { parent: MOTHER, body: 'oi' })
    expect(res.status).toBe(500)
    expect(allFiles().some(f => f.startsWith('_comments/'))).toBe(false)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('render que lança no PATCH: 500 antes de gravar, sem pedir build', async () => {
    const c = await create(MOTHER, 'v1')
    const before = snapshot()
    runRebuild.mockClear()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.mocked(renderComment).mockImplementation(() => {
      throw new Error('render quebrou')
    })
    const res = await call('PATCH', { path: c.path, body: 'v2', version: commentVersion(c) })
    expect(res.status).toBe(500)
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })
})

describe('quem pode', () => {
  let target: PageComment
  const calls = (): [string, () => ReturnType<typeof call>][] => [
    ['POST', () => call('POST', { parent: MOTHER, body: 'oi' })],
    ['PATCH', () => call('PATCH', { path: target.path, body: 'x', version: commentVersion(target) })],
    ['DELETE', () => call('DELETE', { path: target.path })],
  ]
  async function expectRefused(status: number) {
    const before = allFiles().map(f => [f, fs.readFileSync(path.join(vaultDir, f), 'utf-8')])
    for (const [, run] of calls()) expect((await run()).status).toBe(status)
    expect(allFiles().map(f => [f, fs.readFileSync(path.join(vaultDir, f), 'utf-8')])).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  }
  beforeEach(async () => {
    target = await create(MOTHER, 'da ana')
    runRebuild.mockClear()
  })

  it('sem sessão: 401', async () => {
    mockToken = undefined
    await expectRefused(401)
  })
  it('token inválido: 401', async () => {
    mockToken = 'lixo'
    await expectRefused(401)
  })
  it('usuário apagado com token ainda válido (e de admin): 401', async () => {
    mockToken = 'apagado'
    await expectRefused(401)
  })
  it('sem acesso ao vault: 403', async () => {
    mockToken = 'sem-acesso'
    await expectRefused(403)
  })
  it('vault desconhecido: 404 para o admin, 403 para o leitor', async () => {
    mockToken = 'admin'
    expect((await call('POST', { parent: MOTHER, body: 'oi' }, { slug: 'zzz' })).status).toBe(404)
    mockToken = 'ana'
    expect((await call('POST', { parent: MOTHER, body: 'oi' }, { slug: 'zzz' })).status).toBe(403)
  })
  it('flag desligada ou ausente: 403, até para o admin', async () => {
    for (const flag of [false, undefined]) {
      vault = { ...vault, comments: flag }
      mockToken = 'ana'
      await expectRefused(403)
      mockToken = 'admin'
      await expectRefused(403)
    }
  })
  it('a sessão é conferida antes do corpo da requisição', async () => {
    mockToken = undefined
    expect((await call('POST', null, { raw: '{', headers: { 'content-type': 'text/plain' } })).status).toBe(401)
  })
  it('o papel vem do banco: token de admin de quem não é admin não apaga o de outro', async () => {
    mockToken = 'bia-token-admin'
    expect((await call('DELETE', { path: target.path })).status).toBe(403)
    expect(exists(target.path)).toBe(true)
  })
  it('o papel vem do banco: quem virou admin depois do login apaga o de outro', async () => {
    USERS[3].is_admin = 1
    try {
      mockToken = 'bia'
      expect((await call('DELETE', { path: target.path })).status).toBe(200)
    } finally {
      USERS[3].is_admin = 0
    }
  })
  it('leitor com acesso comenta e responde; admin sem permissão explícita também', async () => {
    mockToken = 'bia'
    expect((await call('POST', { parent: target.path, body: 'resposta' })).status).toBe(201)
    mockToken = 'admin'
    const res = await call('POST', { parent: MOTHER, body: 'do admin' })
    expect(res.status).toBe(201)
    expect(res.json.comment.author).toBe('root')
  })
})

describe('limite de escrita', () => {
  // Pedidos baratos (400 por falta de `parent`) que gastam as 30 fichas sem escrever nada.
  async function drain() {
    for (let i = 0; i < 30; i++) expect((await call('POST', {})).status).toBe(400)
  }
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()) // sem reposição de fichas durante o teste
  })

  it('a 31ª requisição seguida do mesmo usuário é 429 com Retry-After e nada vai ao disco', async () => {
    await drain()
    const before = allFiles().sort()
    const res = await call('POST', { parent: MOTHER, body: 'oi' })
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.json.retryAfterMs).toBeGreaterThan(0)
    expect(allFiles().sort()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('PATCH e DELETE dividem o mesmo balde do POST', async () => {
    const c = await create(MOTHER, 'primeiro') // gasta uma ficha
    for (let i = 0; i < 29; i++) expect((await call('POST', {})).status).toBe(400)
    const before = allFiles().sort()
    expect((await call('PATCH', { path: c.path, body: 'novo', version: commentVersion(c) })).status).toBe(429)
    expect((await call('DELETE', { path: c.path, version: commentVersion(c) })).status).toBe(429)
    expect(allFiles().sort()).toEqual(before)
  })

  it('a checagem vem antes do corpo: Content-Type errado com o balde vazio é 429, não 415', async () => {
    await drain()
    const res = await call('POST', undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })
    expect(res.status).toBe(429)
  })

  it('sem sessão é 401 e não consome ficha', async () => {
    mockToken = undefined
    for (let i = 0; i < 5; i++) expect((await call('POST', {})).status).toBe(401)
    mockToken = 'ana'
    await drain()
    expect((await call('POST', {})).status).toBe(429)
  })

  it('o balde é por usuário: outro usuário ainda escreve', async () => {
    await drain()
    mockToken = 'bia'
    expect((await call('POST', {})).status).toBe(400)
  })
})

describe('POST: chave de idempotência', () => {
  const key = 'k'.repeat(32)

  it('o mesmo envio repetido devolve o comentário que já existe, sem criar outro', async () => {
    const first = await call('POST', { parent: MOTHER, body: 'oi', key })
    const again = await call('POST', { parent: MOTHER, body: 'oi', key })
    expect([first.status, again.status]).toEqual([201, 201])
    expect(again.json.comment).toEqual(first.json.comment)
    expect(again.json.replyTo).toBeNull()
    expect(allFiles().filter(f => f.startsWith('_comments/'))).toEqual([`${first.json.comment.path}.md`])
    expect(runRebuild).toHaveBeenCalledTimes(2)
  })

  it('dois pedidos ao mesmo tempo com a mesma chave criam um só', async () => {
    const all = await Promise.all([1, 2].map(() => call('POST', { parent: MOTHER, body: 'oi', key })))
    expect(all.map(r => r.status)).toEqual([201, 201])
    expect(all[1].json.comment.path).toBe(all[0].json.comment.path)
  })

  it('a resposta repetida também', async () => {
    const principal = await create(MOTHER)
    const first = await call('POST', { parent: principal.path, body: 'r', key })
    const again = await call('POST', { parent: principal.path, body: 'r', key })
    expect(again.json).toMatchObject({ comment: first.json.comment, replyTo: principal.path })
  })

  it('outro corpo, outro alvo, outro autor ou outra chave criam outro comentário', async () => {
    const paths = new Set<string>()
    const post = async (body: Record<string, unknown>, token = 'ana') => {
      mockToken = token
      const res = await call('POST', body)
      expect(res.status).toBe(201)
      paths.add(res.json.comment.path)
      return res.json.comment as PageComment
    }
    const principal = await post({ parent: MOTHER, body: 'oi', key })
    await post({ parent: MOTHER, body: 'oi!', key })
    await post({ parent: principal.path, body: 'oi', key })
    await post({ parent: MOTHER, body: 'oi', key }, 'bia')
    await post({ parent: MOTHER, body: 'oi', key: 'z'.repeat(32) })
    expect(paths.size).toBe(5)
  })

  it('a repetição é da conta, não do nome: renomeada, acha a sua; outra conta com o nome dela, não', async () => {
    const first = await call('POST', { parent: MOTHER, body: 'oi', key })
    USERS[2].username = 'bia2'
    USERS[3].username = 'ana'
    try {
      expect((await call('POST', { parent: MOTHER, body: 'oi', key })).json.comment.path).toBe(first.json.comment.path)
      mockToken = 'bia'
      expect((await call('POST', { parent: MOTHER, body: 'oi', key })).json.comment.path).not.toBe(first.json.comment.path)
    } finally {
      USERS[2].username = 'ana'
      USERS[3].username = 'bia'
    }
  })

  it.each([[''], ['curta'], ['a'.repeat(65)], ['../'.repeat(8)], [123], [null]])('chave inválida é 400: %j', async bad => {
    expect((await call('POST', { parent: MOTHER, body: 'oi', key: bad })).status).toBe(400)
    expect(allFiles().some(f => f.startsWith('_comments/'))).toBe(false)
  })

  it('writtenAt fica entre a gravação e a resposta', async () => {
    const before = Date.now()
    const { json } = await call('POST', { parent: MOTHER, body: 'oi', key })
    expect(json.writtenAt).toBeGreaterThanOrEqual(before)
    expect(json.writtenAt).toBeLessThanOrEqual(Date.now())
  })
})

describe('mover os comentários de uma nota que saiu do lugar', () => {
  const ctx = { params: Promise.resolve({ slug: 'v' }) }
  const move = async (body: unknown, token = 'admin') => {
    mockToken = token
    const res = await movePost(new NextRequest('http://localhost/api/vault/v/comments/move', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }), ctx)
    return { status: res.status, json: await res.json() }
  }

  it('só um admin, pelo banco e não pelo token, e com os comentários ligados', async () => {
    const url = 'http://localhost/api/vault/v/comments/move?q='
    for (const [token, status] of [['ana', 403], ['bia-token-admin', 403], ['admin', 200]] as const) {
      expect((await move({ from: MOTHER, to: MOTHER }, token)).status).toBe(status === 200 ? 404 : status)
      expect((await targetsGet(new NextRequest(url), ctx)).status).toBe(status)
    }
    vault.comments = false
    expect((await move({ from: MOTHER, to: MOTHER })).status).toBe(403)
  })

  it('leva a conversa, pede o build com o destino na frente, e o build a mostra lá', async () => {
    write('Notas/Destino.md', '---\nstatus: ok\n---\nCorpo.\n')
    const c = await create(MOTHER)
    await build()
    fs.unlinkSync(path.join(vaultDir, `${MOTHER}.md`))
    runRebuild.mockClear()
    expect(await move({ from: MOTHER, to: 'Notas/Destino' })).toEqual({ status: 200, json: { to: 'Notas/Destino', moved: 1, left: 0 } })
    expect(runRebuild).toHaveBeenCalledExactlyOnceWith('v', { first: ['Notas/Destino'] })
    await build()
    expect(builtPage('Notas/Destino').comments?.map(t => t.comment.path)).toEqual([c.path])
  })

  it('corpo sem `from` ou `to`: 400', async () => {
    expect((await move({ from: MOTHER })).status).toBe(400)
  })
})
