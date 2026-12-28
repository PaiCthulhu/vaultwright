import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { NextRequest } from 'next/server'
import type { PageMeta, PageProperty } from '@/builder/types'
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
const USERS: Record<number, { id: number; uid?: string; username: string; is_admin: number }> = {
  1: { id: 1, uid: 'uid-root', username: 'root', is_admin: 1 },
  2: { id: 2, uid: 'uid-ana', username: 'ana', is_admin: 0 },
  3: { id: 3, username: 'bia', is_admin: 0 },
  4: { id: 4, username: 'caio', is_admin: 0 },
}
vi.mock('@/lib/db', () => ({
  dbGetUserById: (id: number) => USERS[id],
  dbUserHasVaultAccess: (userId: number, slug: string) => slug === 'v' && (userId === 2 || userId === 3),
  dbGetUserVaultLevel: (userId: number, slug: string) =>
    slug !== 'v' ? null : userId === 2 ? 'editor' : userId === 3 ? 'reader' : null,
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

import { PATCH } from '@/app/api/vault/[slug]/properties/route'
import { buildVault } from '@/builder/pipeline'
import { MAX_EDIT_ATTEMPTS, propertyHooks } from '@/lib/property-store'
import { afterPropertyWrite } from '@/lib/property-api'
import { historyFile, withHistory } from '@/lib/history-store'
import { noteHooks } from '@/lib/note-create'
import { resetWriteLimit } from '@/lib/write-limit'
import { isHistoryFile, removeRoot } from '../lib/property-ops-fixture'

const NOTE = 'Notas/Minha Nota'
const NOTE_TEXT = [
  '---',
  'status: ok',
  'rating: 3',
  'done: false',
  'due: 2024-01-05',
  'genres:',
  '  - a',
  '  - b',
  'cover: img/a.png',
  'note_type: character',
  'ID: 7',
  'meta: {a: 1}',
  'poster: img/a.png',
  '---',
  'Corpo da nota.',
  '',
].join('\n')

let root: string
let vaultDir: string

function write(rel: string, content: string | Buffer) {
  const f = path.join(vaultDir, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
}
// Troca o `.obsidian/types.json` (sem rebuild).
const setTypes = (types: Record<string, string>) => write('.obsidian/types.json', JSON.stringify({ types }))
const noteFile = (p = NOTE) => path.join(vaultDir, `${p}.md`)
const read = (p = NOTE) => fs.readFileSync(noteFile(p), 'utf-8')
const bytes = (p = NOTE) => fs.readFileSync(noteFile(p))

// Todos os arquivos dentro do vault (caminho relativo com `/`), para provar onde se escreveu.
function allFiles(dir = vaultDir, rel = ''): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? allFiles(path.join(dir, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`],
  )
}
// O histórico entra: uma edição recusada também não grava nada nele.
const snapshot = () => allFiles().sort().map(f => [f, fs.readFileSync(path.join(vaultDir, f), 'latin1')])

async function build() {
  await buildVault(vault, { dataRoot: path.join(root, 'data') })
}
function builtPage(p: string): PageMeta {
  return JSON.parse(fs.readFileSync(path.join(root, 'data', 'v', 'pages', `${p}.json`), 'utf-8'))
}
const builtRow = (p: string, key: string): PageProperty | undefined =>
  builtPage(p).properties?.find(r => r.key === key)

async function patch(body: unknown, opts: { slug?: string; headers?: Record<string, string>; raw?: string } = {}) {
  const slug = opts.slug ?? 'v'
  const req = new NextRequest(`http://localhost/api/vault/${slug}/properties`, {
    method: 'PATCH',
    headers: opts.headers ?? { 'content-type': 'application/json' },
    body: opts.raw ?? JSON.stringify(body),
  })
  const res = await PATCH(req, { params: Promise.resolve({ slug }) })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.status, json: (await res.json()) as any, headers: res.headers }
}

const edit = (key: string, value: unknown, expected: unknown, extra: Record<string, unknown> = {}) =>
  patch({ path: NOTE, key, value, expected, ...extra })

// As linhas de log das gravações.
const writeLogs = () =>
  vi.mocked(console.log).mock.calls.map(c => c[0]).filter(m => typeof m === 'string' && m.startsWith('[properties]'))

beforeEach(async () => {
  resetWriteLimit()
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'properties-api-'))
  vaultDir = path.join(root, 'vault')
  vault = {
    slug: 'v', name: 'v', path: vaultDir, description: '', homePage: '', coverImage: null, comments: true,
  }
  write(`${NOTE}.md`, NOTE_TEXT)
  write('Notas/Outra.md', '---\nstatus: ok\n---\nOutra.\n')
  write('Notas/Aba.md', `---\nnote_type: tab\nparent: "[[${NOTE}]]"\norder: 1\nstatus: x\n---\nAba.\n`)
  write('Notas/Comum.md', '---\nparent: x\nstatus: ok\n---\nComum.\n')
  write('Notas/Sem Props.md', 'Sem frontmatter.\n')
  write('.vaultwright/properties.json', '{"version":1,"properties":{"ID":{"readonly":true}}}')
  write('.obsidian/types.json', '{"types":{"rating":"number"}}')
  write('img/a.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  await build()
  vi.mocked(console.log).mockClear()
  mockToken = 'ana'
  runRebuild.mockReset()
  runRebuild.mockResolvedValue({ ok: true, output: '' })
})

afterEach(() => {
  vi.restoreAllMocks()
  removeRoot(root)
})

describe('quem pode', () => {
  async function expectRefused(status: number) {
    const before = snapshot()
    expect((await edit('status', 'novo', 'ok')).status).toBe(status)
    expect(snapshot()).toEqual(before)
    expect(fs.existsSync(historyFile(vaultDir))).toBe(false)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  }

  it.each([
    ['sem sessão', undefined, 401],
    ['token inválido', 'lixo', 401],
    ['usuário apagado com token ainda válido (e de admin)', 'apagado', 401],
    ['sem acesso ao vault', 'sem-acesso', 403],
    ['leitora', 'bia', 403],
    ['leitora com token que diz admin: o papel vem do banco', 'bia-token-admin', 403],
  ])('%s: recusa, sem gravar nem pedir build', async (_, token, status) => {
    mockToken = token
    await expectRefused(status)
  })

  it('vault inexistente: 404 para o admin, 403 para a editora', async () => {
    const before = snapshot()
    mockToken = 'admin'
    expect((await patch({ path: NOTE, key: 'status', value: 'novo', expected: 'ok' }, { slug: 'zzz' })).status).toBe(404)
    mockToken = 'ana'
    expect((await patch({ path: NOTE, key: 'status', value: 'novo', expected: 'ok' }, { slug: 'zzz' })).status).toBe(403)
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('editora: 200', async () => {
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.json.property).toEqual({ key: 'status', type: 'text', value: 'novo', html: 'novo' })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok\n', 'status: "novo"\n'))
  })

  it('admin, sem permissão explícita: 200, e o log leva o nome do banco', async () => {
    mockToken = 'admin'
    expect((await edit('status', 'novo', 'ok')).status).toBe(200)
    expect(writeLogs()).toEqual(['[properties] "root" "v" "Notas/Minha Nota" "status"'])
  })

  it('a sessão é conferida antes do corpo da requisição', async () => {
    mockToken = undefined
    expect((await patch(null, { raw: '{' })).status).toBe(401)
    mockToken = 'bia'
    expect((await patch(null, { raw: '{' })).status).toBe(403)
  })
})

describe('corpo da requisição', () => {
  it('exige application/json: 415', async () => {
    const raw = JSON.stringify({ path: NOTE, key: 'status', value: 'novo', expected: 'ok' })
    expect((await patch(null, { raw, headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    expect((await patch(null, { raw, headers: {} })).status).toBe(415)
    expect(read()).toBe(NOTE_TEXT)
  })

  it('requisição grande demais: 413', async () => {
    expect((await edit('status', 'a'.repeat(200_000), 'ok')).status).toBe(413)
    expect(read()).toBe(NOTE_TEXT)
  })

  it('JSON inválido ou que não é objeto: 400', async () => {
    for (const raw of ['{', '[]', '5', 'null']) expect((await patch(null, { raw })).status).toBe(400)
  })

  it.each([
    ['sem path', { key: 'status', value: 'x', expected: 'ok' }, 'path ausente ou inválido'],
    ['path vazio', { path: '', key: 'status', value: 'x', expected: 'ok' }, 'path ausente ou inválido'],
    ['path que não é texto', { path: 5, key: 'status', value: 'x', expected: 'ok' }, 'path ausente ou inválido'],
    ['sem key', { path: NOTE, value: 'x', expected: 'ok' }, 'key ausente ou inválida'],
    ['key vazia', { path: NOTE, key: '', value: 'x', expected: 'ok' }, 'key ausente ou inválida'],
    ['key que não é texto', { path: NOTE, key: 5, value: 'x', expected: 'ok' }, 'key ausente ou inválida'],
    ['key longa demais', { path: NOTE, key: 'k'.repeat(1001), value: 'x', expected: 'ok' }, 'key ausente ou inválida'],
    ['sem value', { path: NOTE, key: 'status', expected: 'ok' }, 'value ausente'],
    ['sem expected', { path: NOTE, key: 'status', value: 'x' }, 'expected ausente'],
    ['confirm que não é boolean', { path: NOTE, key: 'status', value: 'x', expected: 'ok', confirm: 'sim' }, 'confirm inválido'],
  ])('%s: 400', async (_, body, error) => {
    const res = await patch(body)
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ error })
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('value e expected null contam como presentes', async () => {
    expect((await edit('status', null, 'ok')).status).toBe(200)
    expect((await edit('status', 'de novo', null)).status).toBe(200)
  })
})

describe('caminho', () => {
  const COMMENT = '---\nnote_type: comment\nparent: "[[Notas/Minha Nota]]"\nauthor: ana\nstatus: ok\n---\noi\n'

  it.each([
    ['path traversal', '../fora', 400],
    ['barra invertida', 'Notas\\Minha Nota', 400],
    ['stream do NTFS', 'Notas::$INDEX_ALLOCATION/Minha Nota', 400],
    ['segmento com ponto', 'Notas/.oculta', 400],
    ['dentro de _comments/', '_comments/x/c', 404],
    ['dentro de _comments/ em outra caixa', '_COMMENTS/x/c', 404],
    ['inexistente', 'Notas/Nao Existe', 404],
    ['extensão em outra caixa', 'Notas/Maiuscula', 404],
    ['ponto no fim do segmento', 'Notas./Minha Nota', 404],
    ['com a extensão', 'Notas/Minha Nota.md', 404],
    ['uma pasta', 'Notas', 404],
  ])('%s: %i, sem gravar', async (_, p, status) => {
    write('_comments/x/c.md', COMMENT)
    write('Notas/Maiuscula.MD', '---\nstatus: ok\n---\n')
    fs.writeFileSync(path.join(root, 'fora.md'), '---\nstatus: ok\n---\nfora\n')
    const before = snapshot()
    const res = await patch({ path: p, key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(status)
    expect(res.json.error).toBe(status === 400 ? 'Caminho inválido' : 'Nota não encontrada')
    expect(snapshot()).toEqual(before)
    expect(fs.readFileSync(path.join(root, 'fora.md'), 'utf-8')).toContain('fora')
    expect(runRebuild).not.toHaveBeenCalled()
  })

  // Nos dois casos abaixo há JSON no build, então só a checagem do caminho barra a escrita.
  it('extensão que passou a ser .MD depois do build: 404, sem gravar', async () => {
    write('Notas/Maiuscula.md', '---\nstatus: ok\n---\n')
    await build()
    const md = path.join(vaultDir, 'Notas', 'Maiuscula.md')
    fs.renameSync(md, `${md}.tmp-rename`)
    fs.renameSync(`${md}.tmp-rename`, path.join(vaultDir, 'Notas', 'Maiuscula.MD'))
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pages', 'Notas', 'Maiuscula.json'))).toBe(true)
    const res = await patch({ path: 'Notas/Maiuscula', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(404)
    expect(fs.readFileSync(path.join(vaultDir, 'Notas', 'Maiuscula.MD'), 'utf-8')).toBe('---\nstatus: ok\n---\n')
  })

  it('_comments/ com um JSON de página no build (resto de build antigo): 404, sem gravar', async () => {
    write('_comments/x/c.md', COMMENT)
    for (const dir of ['_comments', '_COMMENTS']) {
      const json = path.join(root, 'data', 'v', 'pages', dir, 'x', 'c.json')
      fs.mkdirSync(path.dirname(json), { recursive: true })
      fs.writeFileSync(json, JSON.stringify({ path: `${dir}/x/c`, properties: [] }))
    }
    for (const p of ['_comments/x/c', '_COMMENTS/x/c']) {
      expect((await patch({ path: p, key: 'status', value: 'novo', expected: 'ok' })).status).toBe(404)
    }
    expect(read('_comments/x/c')).toBe(COMMENT)
  })

  it('nota escondida pelo .viewerignore: 404', async () => {
    write('.viewerignore', 'Notas/Minha Nota.md\n')
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(404)
    expect(read()).toBe(NOTE_TEXT)
  })

  it('pasta escondida pelo .viewerignore: 404', async () => {
    write('.viewerignore', 'Notas/\n')
    expect((await edit('status', 'novo', 'ok')).status).toBe(404)
    expect(read()).toBe(NOTE_TEXT)
  })

  it('nota alcançada por uma junção dentro do vault: 404', async ({ skip }) => {
    try {
      fs.symlinkSync(path.join(vaultDir, 'Notas'), path.join(vaultDir, 'Atalho'), 'junction')
    } catch {
      skip('ambiente sem permissão para criar link')
    }
    const res = await patch({ path: 'Atalho/Minha Nota', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(404)
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('pasta trocada por uma junção para fora do vault depois do build: 404, sem gravar lá', async ({ skip }) => {
    // No build, `Ponte/` era pasta comum: o JSON de `Ponte/N` existe, e só a checagem
    // canônica impede a escrita de seguir a junção.
    write('Ponte/N.md', '---\nstatus: ok\n---\ndentro\n')
    await build()
    fs.rmSync(path.join(vaultDir, 'Ponte'), { recursive: true })
    const outside = path.join(root, 'fora-dir')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'N.md'), '---\nstatus: ok\n---\nfora\n')
    try {
      fs.symlinkSync(outside, path.join(vaultDir, 'Ponte'), 'junction')
    } catch {
      skip('ambiente sem permissão para criar link')
    }
    expect(fs.existsSync(path.join(root, 'data', 'v', 'pages', 'Ponte', 'N.json'))).toBe(true)
    const res = await patch({ path: 'Ponte/N', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(404)
    expect(fs.readdirSync(outside)).toEqual(['N.md'])
    expect(fs.readFileSync(path.join(outside, 'N.md'), 'utf-8')).toBe('---\nstatus: ok\n---\nfora\n')
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('outra caixa: grava o arquivo canônico e pede o build com o caminho canônico', async () => {
    const before = allFiles().sort()
    const res = await patch({ path: 'notas/minha nota', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(200)
    expect(read()).toBe(NOTE_TEXT.replace('status: ok\n', 'status: "novo"\n'))
    expect(allFiles().filter(f => !isHistoryFile(f)).sort()).toEqual(before)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [NOTE] })
    expect(writeLogs()).toEqual(['[properties] "ana" "v" "Notas/Minha Nota" "status"'])
  })
})

describe('build', () => {
  it('nota criada depois do build: 404', async () => {
    write('Notas/Nova.md', '---\nstatus: ok\n---\nNova.\n')
    const res = await patch({ path: 'Notas/Nova', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(404)
    expect(res.json.error).toBe('Nota não encontrada')
    expect(read('Notas/Nova')).toBe('---\nstatus: ok\n---\nNova.\n')
  })

  it('nota sem propriedades no build: 422', async () => {
    const res = await patch({ path: 'Notas/Sem Props', key: 'status', value: 'novo', expected: null })
    expect(res.status).toBe(422)
    expect(res.json.error).toBe('A nota não tem propriedades editáveis')
  })

  it('JSON do build ilegível: 404', async () => {
    fs.writeFileSync(path.join(root, 'data', 'v', 'pages', `${NOTE}.json`), '{')
    expect((await edit('status', 'novo', 'ok')).status).toBe(404)
    expect(read()).toBe(NOTE_TEXT)
  })

  it('a chave é conferida no disco, não no JSON do build', async () => {
    write(`${NOTE}.md`, NOTE_TEXT.replace('status: ok\n', 'status: ok\nnova: 1\n'))
    const res = await edit('nova', 2, 1)
    expect(res.status).toBe(200)
    expect(read()).toContain('nova: 2\n')
  })
})

describe('chave', () => {
  it.each([
    ['ausente', NOTE, 'nada', 'A propriedade não existe na nota'],
    ['cover (escondida)', NOTE, 'cover', 'Esta propriedade não se edita'],
    ['note_type (escondida)', NOTE, 'note_type', 'Esta propriedade não se edita'],
    ['parent numa aba', 'Notas/Aba', 'parent', 'Esta propriedade não se edita'],
    ['order numa aba', 'Notas/Aba', 'order', 'Esta propriedade não se edita'],
    ['ID (readonly)', NOTE, 'ID', 'A propriedade é somente leitura'],
    ['objeto', NOTE, 'meta', 'A propriedade é somente leitura'],
    ['imagem', NOTE, 'poster', 'A propriedade é somente leitura'],
  ])('%s: 422', async (_, p, key, error) => {
    const before = snapshot()
    mockToken = 'admin' // nem o admin edita
    const res = await patch({ path: p, key, value: 'x', expected: null })
    expect(res.status).toBe(422)
    expect(res.json.error).toBe(error)
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('parent numa nota comum é propriedade como outra qualquer', async () => {
    const res = await patch({ path: 'Notas/Comum', key: 'parent', value: 'y', expected: 'x' })
    expect(res.status).toBe(200)
    expect(read('Notas/Comum')).toBe('---\nparent: "y"\nstatus: ok\n---\nComum.\n')
  })
})

describe('valor', () => {
  it.each([
    ['número em texto', 'rating', '12', 3],
    ['texto com quebra de linha', 'status', 'a\nb', 'ok'],
    ['lista com item repetido', 'genres', ['a', 'a'], ['a', 'b']],
    ['data que não existe', 'due', '2024-02-30', '2024-01-05'],
    ['checkbox em texto', 'done', 'true', false],
  ])('%s: 400, sem gravar', async (_, key, value, expected) => {
    const res = await edit(key, value, expected)
    expect(res.status).toBe(400)
    expect(typeof res.json.error).toBe('string')
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it.each([
    ['caminho solto', 'status', 'img/b.png', 'ok'],
    ['wikilink', 'status', '[[img/b.png]]', 'ok'],
    ['wikilink com alias e extensão em maiúsculas', 'status', '[[b.PNG|capa]]', 'ok'],
    ['imagem que existe no vault', 'status', 'img/a.png', 'ok'],
    ['item de lista', 'genres', ['a', 'img/c.jpg'], ['a', 'b']],
    // Um embed de imagem no meio do texto vira <img> na saída do DataviewJS e põe a imagem no
    // assets.json, mesmo sem nenhuma página citá-la.
    ['embed no meio do texto', 'status', 'x ![[img/a.png]] y', 'ok'],
    ['embed com legenda e tamanho', 'status', 'x ![[img/b.png|legenda|120]] y', 'ok'],
    ['embed em maiúsculas', 'status', 'x ![[B.PNG]]', 'ok'],
    ['embed que não fecha', 'status', 'x ![[img/b.png', 'ok'],
    ['embed com segmento de ponto', 'status', 'x ![[../../api/x.png]] y', 'ok'],
    ['URL com embed', 'status', 'https://example.com/![[img/a.png]]', 'ok'],
    ['embed num item de lista', 'genres', ['a', 'x ![[img/a.png]]'], ['a', 'b']],
    ['embed aberto num item e fechado no outro', 'genres', ['![[img/a.png|', 'x]]'], ['a', 'b']],
    ['embed que só aparece com os itens colados', 'genres', ['x !', '[[img/a.png]] y'], ['a', 'b']],
    // A saída do DataviewJS lê o valor como HTML: entidades viram texto, comentários e tags somem.
    ['embed com entidades', 'status', '!&#91;&#91;img/a.png&#93;&#93;', 'ok'],
    ['embed partido por comentário', 'status', '!<!---->[[img/a.png]]', 'ok'],
    ['embed partido por tag', 'status', '!<x></x>[[img/a.png]]', 'ok'],
    ['item com embed em entidades', 'genres', ['a', '!&#x5B;[img/a.png]]'], ['a', 'b']],
  ])('citar imagem do vault (%s): 400, sem gravar', async (_, key, value, expected) => {
    const res = await edit(key, value, expected)
    expect(res.status).toBe(400)
    expect(res.json.error).toBe('O valor não pode citar imagem do vault')
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  })

  it.each([
    ['embed de nota', 'x ![[Outra Nota]] y'],
    ['wikilink para imagem, sem !', 'x [[img/a.png]] y'],
    ['! longe do wikilink', 'x ! [[img/a.png]]'],
  ])('não é embed de imagem (%s): passa', async (_, value) => {
    const res = await edit('status', value, 'ok')
    expect(res.status).toBe(200)
    expect(read()).toContain(`status: ${JSON.stringify(value)}\n`)
  })

  it('URL http(s) terminada em .png passa', async () => {
    const res = await edit('status', 'https://example.com/a.png', 'ok')
    expect(res.status).toBe(200)
    expect(res.json.property.locked).toBeUndefined()
    expect(read()).toContain('status: "https://example.com/a.png"\n')
  })

  it('texto só de espaços é gravado como chave vazia', async () => {
    const res = await edit('status', '   ', 'ok')
    expect(res.status).toBe(200)
    expect(res.json.property).toEqual({ key: 'status', type: 'text', value: null, html: '' })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok\n', 'status:\n'))
  })

  it('lista vazia', async () => {
    const res = await edit('genres', [], ['a', 'b'])
    expect(res.status).toBe(200)
    expect(read()).toBe(NOTE_TEXT.replace('genres:\n  - a\n  - b\n', 'genres: []\n'))
  })
})

// Uma edição pelo viewer nunca muda o tipo da propriedade: o tipo que o próximo build daria ao
// valor gravado tem de ser o da linha.
describe('tipo da propriedade', () => {
  const TYPED = NOTE_TEXT.replace(
    'due: 2024-01-05\n',
    'due: 2024-01-05\nwhen: 2024-01-05T10:30\ntags:\n  - x\naliases:\n  - y\n',
  )

  beforeEach(() => {
    write(`${NOTE}.md`, TYPED)
  })

  it.each([
    ['limpar um número inferido', 'rating', null, 3],
    ['limpar um checkbox inferido', 'done', null, false],
    ['limpar uma data inferida', 'due', null, '2024-01-05'],
    ['limpar uma data-hora inferida', 'when', null, '2024-01-05T10:30'],
    ['texto que recebe cara de data', 'status', '2024-01-02', 'ok'],
    ['texto que recebe cara de data-hora', 'status', '2024-01-02T10:00', 'ok'],
  ])('%s: 400, sem gravar, sem log nem build', async (_, key, value, expected) => {
    setTypes({})
    const res = await edit(key, value, expected)
    expect(res.status).toBe(400)
    expect(res.json).toEqual({ error: 'O valor mudaria o tipo da propriedade' })
    expect(read()).toBe(TYPED)
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  })

  it('limpar um tipo declarado no types.json grava a chave vazia', async () => {
    const res = await edit('rating', null, 3)
    expect(res.status).toBe(200)
    expect(res.json.property).toEqual({ key: 'rating', type: 'number', value: null, html: '' })
    expect(read()).toBe(TYPED.replace('rating: 3\n', 'rating:\n'))
  })

  it.each([
    ['tags esvaziada', 'tags', [], ['x'], 'tags'],
    ['aliases esvaziada', 'aliases', [], ['y'], 'aliases'],
    ['tags com outro item', 'tags', ['z'], ['x'], 'tags'],
    ['lista esvaziada com []', 'genres', [], ['a', 'b'], 'multitext'],
    ['texto comum', 'status', 'novo', 'ok', 'text'],
    ['texto limpo com null', 'status', null, 'ok', 'text'],
    ['texto limpo com espaços', 'status', '   ', 'ok', 'text'],
    ['texto "true"', 'status', 'true', 'ok', 'text'],
    ['texto "123"', 'status', '123', 'ok', 'text'],
    ['número trocado', 'rating', 5, 3, 'number'],
    ['checkbox trocado', 'done', true, false, 'checkbox'],
    ['data trocada', 'due', '2025-03-04', '2024-01-05', 'date'],
    ['data-hora trocada', 'when', '2025-03-04T00:00', '2024-01-05T10:30', 'datetime'],
  ])('%s: 200, o tipo fica', async (_, key, value, expected, type) => {
    setTypes({})
    const res = await edit(key, value, expected)
    expect(res.status).toBe(200)
    expect(res.json.property.type).toBe(type)
    expect(res.json.property.mismatch).toBeUndefined()
    expect(read()).not.toBe(TYPED)
  })
})

describe('conflito', () => {
  it('expected diferente do disco: 409 com a linha atual, sem gravar', async () => {
    const changed = NOTE_TEXT.replace('status: ok', 'status: mudou')
    write(`${NOTE}.md`, changed)
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A propriedade mudou desde que foi aberta')
    expect(res.json.property).toMatchObject({ key: 'status', value: 'mudou' })
    expect(read()).toBe(changed)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('mismatch sem confirm: 409; com confirm: grava no tipo da propriedade', async () => {
    const mismatched = NOTE_TEXT.replace('rating: 3', 'rating: "12"')
    write(`${NOTE}.md`, mismatched)
    for (const extra of [{}, { confirm: false }]) {
      const res = await edit('rating', 12, '12', extra)
      expect(res.status).toBe(409)
      expect(res.json.error).toBe('O valor atual não é do tipo da propriedade: confirme para substituir')
      expect(res.json.property).toMatchObject({ key: 'rating', type: 'number', value: '12', mismatch: true })
    }
    expect(read()).toBe(mismatched)
    expect(runRebuild).not.toHaveBeenCalled()

    const res = await edit('rating', 12, '12', { confirm: true })
    expect(res.status).toBe(200)
    expect(res.json.property).toEqual({ key: 'rating', type: 'number', value: 12, html: '12' })
    expect(read()).toBe(NOTE_TEXT.replace('rating: 3', 'rating: 12'))
  })

  // O `expected` e o `confirm` vêm antes da validação do valor: o tipo do disco pode não ser
  // mais o que o cliente viu, e então o valor mandado não vale para ele.
  it('o disco mudou de tipo sem rebuild: 409 com a linha atual, não 400', async () => {
    setTypes({})
    await build()
    expect(builtRow(NOTE, 'rating')).toMatchObject({ type: 'number', value: 3 })
    const changed = NOTE_TEXT.replace('rating: 3', 'rating: três')
    write(`${NOTE}.md`, changed)
    const res = await edit('rating', 4, 3)
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A propriedade mudou desde que foi aberta')
    expect(res.json.property.type).toBe('text')
    expect(res.json.property.value).toBe('três')
    expect(read()).toBe(changed)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  })

  it('types.json mudou o tipo depois do build: 409 com a linha atual, sem gravar', async () => {
    setTypes({})
    await build()
    setTypes({ rating: 'text' })
    const res = await edit('rating', 4, 3)
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A propriedade mudou desde que foi aberta')
    expect(res.json.property).toMatchObject({ key: 'rating', type: 'text', value: '3' })
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('types.json passou a checkbox depois do build: 409 de mismatch antes do 400 do valor', async () => {
    setTypes({ rating: 'checkbox' })
    const res = await edit('rating', 4, 3)
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('O valor atual não é do tipo da propriedade: confirme para substituir')
    expect(res.json.property).toMatchObject({ key: 'rating', type: 'checkbox', value: 3, mismatch: true })
    // Com o confirm, o valor é conferido contra o tipo da linha. Um número ainda é o valor do
    // tipo do build (number): o cliente recebe de novo a linha atual, e nada se grava.
    const stale = await edit('rating', 4, 3, { confirm: true })
    expect(stale.status).toBe(409)
    expect(stale.json.property).toMatchObject({ key: 'rating', type: 'checkbox', mismatch: true })
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
    // Um booleano, o valor do tipo novo, passa.
    const ok = await edit('rating', true, 3, { confirm: true })
    expect(ok.status).toBe(200)
    expect(ok.json.property).toMatchObject({ key: 'rating', type: 'checkbox', value: true })
    expect(read()).toBe(NOTE_TEXT.replace('rating: 3', 'rating: true'))
  })

  it('o tipo do build é o do disco: um valor fora do tipo continua 400', async () => {
    const res = await edit('rating', 'quatro', 3)
    expect(res.status).toBe(400)
    expect(res.json.property).toBeUndefined()
    expect(read()).toBe(NOTE_TEXT)
  })

  // O `types.json` mudou o tipo sem mudar o valor normalizado: nenhum dos dois 409 acima
  // dispara, e o valor mandado foi pensado para o tipo do build. O 400 da validação vira o 409
  // com a linha atual; um valor válido no tipo novo passa, sem laço até o rebuild.
  it('types.json mudou o tipo sem mudar o valor: 409 com a linha atual, e o valor do tipo novo passa', async () => {
    setTypes({ due: 'text' })
    await build()
    expect(builtRow(NOTE, 'due')).toMatchObject({ type: 'text', value: '2024-01-05' })
    setTypes({ due: 'date' })
    const res = await edit('due', 'amanhã', '2024-01-05')
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A propriedade mudou desde que foi aberta')
    expect(res.json.property).toMatchObject({ key: 'due', type: 'date', value: '2024-01-05' })
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])

    const again = await edit('due', '2024-02-03', res.json.property.value)
    expect(again.status).toBe(200)
    expect(again.json.property).toMatchObject({ key: 'due', type: 'date', value: '2024-02-03' })
    expect(read()).toBe(NOTE_TEXT.replace('due: 2024-01-05', 'due: 2024-02-03'))
  })

  it('a declaração saiu do types.json depois do build (mismatch confirmado): 409, não 400', async () => {
    const mismatched = NOTE_TEXT.replace('rating: 3', 'rating: "12"')
    write(`${NOTE}.md`, mismatched)
    await build()
    expect(builtRow(NOTE, 'rating')).toMatchObject({ type: 'number', value: '12', mismatch: true })
    setTypes({})
    const res = await edit('rating', 12, '12', { confirm: true })
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A propriedade mudou desde que foi aberta')
    expect(res.json.property).toEqual({ key: 'rating', type: 'text', value: '12', html: '12' })
    expect(read()).toBe(mismatched)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('a nota muda em outra chave durante a gravação: refaz e mantém as duas mudanças', async () => {
    const hook = vi.spyOn(propertyHooks, 'beforeCommit').mockImplementationOnce(file => {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('rating: 3', 'rating: 4'))
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(hook).toHaveBeenCalledTimes(2)
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"').replace('rating: 3', 'rating: 4'))
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [NOTE] })
  })

  it('rename preso (EBUSY) enquanto outra chave muda no disco: refaz e mantém as duas mudanças', async () => {
    const rename = vi.spyOn(fsp, 'rename').mockImplementationOnce(async (_from, to) => {
      fs.writeFileSync(to, fs.readFileSync(to, 'utf-8').replace('rating: 3', 'rating: 4'))
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(rename).toHaveBeenCalledTimes(2)
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"').replace('rating: 3', 'rating: 4'))
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [NOTE] })
  })

  it('a nota muda na mesma chave durante a gravação: 409 com o valor externo, que fica', async () => {
    vi.spyOn(propertyHooks, 'beforeCommit').mockImplementationOnce(file => {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace('status: ok', 'status: externo'))
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A propriedade mudou desde que foi aberta')
    expect(res.json.property).toMatchObject({ key: 'status', value: 'externo' })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: externo'))
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  })

  it('a nota muda a cada tentativa: 409 depois de MAX_EDIT_ATTEMPTS, sem perder nada', async () => {
    expect(MAX_EDIT_ATTEMPTS).toBe(4)
    const hook = vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(file => {
      const t = fs.readFileSync(file, 'utf-8')
      fs.writeFileSync(file, t.replace(/rating: (\d+)/, (_, n: string) => `rating: ${Number(n) + 1}`))
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(409)
    expect(res.json.error).toBe('A nota mudou enquanto era gravada')
    expect(res.json.property).toMatchObject({ key: 'status', value: 'ok' })
    expect(hook).toHaveBeenCalledTimes(4)
    expect(read()).toBe(NOTE_TEXT.replace('rating: 3', 'rating: 7'))
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('duas edições ao mesmo tempo em chaves diferentes: as duas ficam', async () => {
    const [a, b] = await Promise.all([edit('status', 'novo', 'ok'), edit('rating', 5, 3)])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"').replace('rating: 3', 'rating: 5'))
  })

  it('duas edições ao mesmo tempo na mesma chave com o mesmo expected: uma passa, a outra leva 409', async () => {
    const res = await Promise.all([edit('status', 'um', 'ok'), edit('status', 'dois', 'ok')])
    expect(res.map(r => r.status).sort()).toEqual([200, 409])
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "um"'))
  })
})

// A configuração de propriedades (tipos e travas) é lida a cada requisição. Ausente conta como
// vazia, como no build; um erro de leitura, ou um arquivo que segue malformado, não falha aberto.
describe('configuração de propriedades do vault', () => {
  const CONFIG_ERROR = 'A configuração de propriedades do vault não pôde ser lida'
  const warns = () => vi.mocked(console.warn).mock.calls.map(c => String(c[0]))

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  it.each([
    ['.vaultwright/properties.json', 'ID', 8, 7],
    ['.obsidian/types.json', 'status', 'novo', 'ok'],
  ])('%s ilegível (uma pasta, EISDIR): 503, sem gravar nem pedir build', async (rel, key, value, expected) => {
    fs.rmSync(path.join(vaultDir, rel))
    fs.mkdirSync(path.join(vaultDir, rel))
    const before = snapshot()
    const res = await edit(key, value, expected)
    expect(res.status).toBe(503)
    expect(res.json).toEqual({ error: CONFIG_ERROR })
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
    // O aviso diz o arquivo e o código, sem o caminho absoluto.
    const warning = warns().find(w => w.includes(rel))
    expect(warning).toContain('EISDIR')
    expect(warning).not.toContain(vaultDir)
    expect(warning).not.toContain(root)
    // O 503 sai antes de tocar a nota: nem uma nota inexistente chega ao 404.
    expect((await patch({ path: 'Notas/Nao Existe', key, value, expected })).status).toBe(503)
  })

  // O caso que motivou o 503: o Windows segura o arquivo (antivírus, indexador, sincronizador).
  // A leitura espera a trava como a da nota, e só depois das tentativas recusa a edição.
  describe('.vaultwright/properties.json preso pelo Windows (EBUSY)', () => {
    const busyError = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    const isLockFile = (p: unknown): boolean =>
      typeof p === 'string' && path.basename(p) === 'properties.json' && path.basename(path.dirname(p)) === '.vaultwright'
    function holdLockFile(times: number): () => number {
      let reads = 0
      const realAsync = fsp.readFile.bind(fsp) as (...a: unknown[]) => Promise<unknown>
      vi.spyOn(fsp, 'readFile').mockImplementation(((p: unknown, ...rest: unknown[]) => {
        if (!isLockFile(p)) return realAsync(p, ...rest)
        reads++
        return reads <= times ? Promise.reject(busyError()) : realAsync(p, ...rest)
      }) as typeof fsp.readFile)
      return () => reads
    }

    it('preso em toda leitura: 503 depois das tentativas, sem gravar nem pedir build', async () => {
      const reads = holdLockFile(Infinity)
      const before = snapshot()
      const res = await edit('ID', 8, 7)
      expect(res.status).toBe(503)
      expect(res.json).toEqual({ error: CONFIG_ERROR })
      // A primeira leitura e as 5 repetições do `overLocks`.
      expect(reads()).toBe(6)
      expect(snapshot()).toEqual(before)
      expect(runRebuild).not.toHaveBeenCalled()
      expect(writeLogs()).toEqual([])
      expect(warns().find(w => w.includes('.vaultwright/properties.json'))).toContain('EBUSY')
    })

    it('preso só na primeira leitura: espera, e a trava readonly vale', async () => {
      const reads = holdLockFile(1)
      const res = await edit('ID', 8, 7)
      expect(reads()).toBe(2)
      expect(res.status).toBe(422)
      expect(res.json.error).toBe('A propriedade é somente leitura')
      expect(read()).toBe(NOTE_TEXT)
      expect(runRebuild).not.toHaveBeenCalled()
    })
  })

  // Malformado não falha aberto: lido no meio de uma regravação que não é atômica, o arquivo
  // vazio ou cortado tiraria as travas readonly e os tipos declarados por um instante. A API
  // relê uma vez e, se continuar malformado, recusa a edição. O build segue ignorando o arquivo.
  describe('malformado', () => {
    const FILES = [
      ['.vaultwright/properties.json', 'ID', 8, 7],
      ['.obsidian/types.json', 'status', 'novo', 'ok'],
    ] as const
    // Conta as leituras do arquivo e, se pedido, troca o conteúdo das primeiras.
    function spyConfigReads(rel: string, firstReads: string[] = []): () => number {
      let reads = 0
      const realAsync = fsp.readFile.bind(fsp) as (...a: unknown[]) => Promise<unknown>
      vi.spyOn(fsp, 'readFile').mockImplementation(((p: unknown, ...rest: unknown[]) => {
        if (typeof p !== 'string' || path.relative(vaultDir, p).split(path.sep).join('/') !== rel) return realAsync(p, ...rest)
        reads++
        return reads <= firstReads.length ? Promise.resolve(firstReads[reads - 1]) : realAsync(p, ...rest)
      }) as typeof fsp.readFile)
      return () => reads
    }

    it.each(FILES.flatMap(f => [[...f, '{'], [...f, '']]))(
      '%s malformado nas duas leituras (%#): 503, sem gravar nem pedir build',
      async (rel, key, value, expected, content) => {
        write(rel, content)
        const reads = spyConfigReads(rel)
        const before = snapshot()
        const res = await edit(key, value, expected)
        expect(res.status).toBe(503)
        expect(res.json).toEqual({ error: CONFIG_ERROR })
        expect(reads()).toBe(2)
        expect(snapshot()).toEqual(before)
        expect(runRebuild).not.toHaveBeenCalled()
        expect(writeLogs()).toEqual([])
        expect(warns().find(w => w.includes(rel))).toContain('edição recusada')
        // O 503 sai antes de tocar a nota: nem uma nota inexistente chega ao 404.
        expect((await patch({ path: 'Notas/Nao Existe', key, value, expected })).status).toBe(503)
      },
    )

    it('.vaultwright/properties.json cortado só na primeira leitura: relê, e a trava readonly vale', async () => {
      const reads = spyConfigReads('.vaultwright/properties.json', ['{"version":1,"propert'])
      const res = await edit('ID', 8, 7)
      expect(reads()).toBe(2)
      expect(res.status).toBe(422)
      expect(res.json.error).toBe('A propriedade é somente leitura')
      expect(read()).toBe(NOTE_TEXT)
      expect(runRebuild).not.toHaveBeenCalled()
    })

    it('.obsidian/types.json vazio só na primeira leitura: relê, e o tipo declarado vale', async () => {
      // Com o `number` declarado, `"12"` é mismatch e pede confirmação; sem tipos, seria texto.
      write(`${NOTE}.md`, NOTE_TEXT.replace('rating: 3', 'rating: "12"'))
      const reads = spyConfigReads('.obsidian/types.json', [''])
      const res = await edit('rating', 13, '12')
      expect(reads()).toBe(2)
      expect(res.status).toBe(409)
      expect(res.json.property).toMatchObject({ key: 'rating', type: 'number', mismatch: true })
      expect(read()).toContain('rating: "12"')
    })

    it('arquivo bem formado é lido uma vez só', async () => {
      const reads = spyConfigReads('.vaultwright/properties.json')
      expect((await edit('ID', 8, 7)).status).toBe(422)
      expect(reads()).toBe(1)
    })
  })

  it('os dois arquivos ausentes: sem tipos declarados nem travas', async () => {
    fs.rmSync(path.join(vaultDir, '.vaultwright'), { recursive: true })
    fs.rmSync(path.join(vaultDir, '.obsidian'), { recursive: true })
    const res = await edit('ID', 8, 7)
    expect(res.status).toBe(200)
    expect(res.json.property.locked).toBeUndefined()
    expect(read()).toContain('ID: 8\n')
    expect(warns()).toEqual([])
  })

  it('a config é relida a cada requisição', async () => {
    expect((await edit('status', 'um', 'ok')).status).toBe(200)
    write('.vaultwright/properties.json', '{"version":1,"properties":{"status":{"readonly":true}}}')
    const res = await edit('status', 'dois', 'um')
    expect(res.status).toBe(422)
    expect(res.json.error).toBe('A propriedade é somente leitura')
  })
})

describe('sucesso', () => {
  it('a linha devolvida é igual à que o build grava depois', async () => {
    const cases: [string, string, unknown, unknown][] = [
      [NOTE, 'status', 'Veja [[Notas/Outra]] e [[Nao Existe]] <b>', 'ok'],
      [NOTE, 'genres', ['x', '[[Notas/Outra|outra]]'], ['a', 'b']],
      [NOTE, 'due', '2025-03-04', '2024-01-05'],
      [NOTE, 'done', true, false],
    ]
    const rows: PageProperty[] = []
    for (const [p, key, value, expected] of cases) {
      const res = await patch({ path: p, key, value, expected })
      expect(res.status).toBe(200)
      rows.push(res.json.property)
    }
    expect(rows[0].html).toContain('href="/vault/v/Notas/Outra"')
    expect(rows[0].html).toContain('vault-dead-link')
    expect(rows[0].html).toContain('&lt;b&gt;')

    await build()
    cases.forEach(([p, key], i) => expect(rows[i]).toEqual(builtRow(p, key)))
  })

  it('pede o rebuild com a nota na frente e loga a gravação', async () => {
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(runRebuild).toHaveBeenCalledTimes(1)
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [NOTE] })
    expect(writeLogs()).toEqual(['[properties] "ana" "v" "Notas/Minha Nota" "status"'])
  })

  it('um rebuild que rejeita não derruba a resposta', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    runRebuild.mockRejectedValue(new Error('x'))
    expect((await edit('status', 'novo', 'ok')).status).toBe(200)
    await new Promise(r => setTimeout(r, 0))
    expect(err).toHaveBeenCalled()
  })

  it('fora do bloco, a nota fica byte a byte igual (CRLF, BOM e comentários)', async () => {
    const crlf =
      '\uFEFF---\r\n# comentário de topo\r\nstatus: ok # fim de linha\r\n# entre chaves\r\nrating: 3\r\n---\r\nCorpo\r\ncom CRLF.\r\n'
    write('Notas/Crlf.md', crlf)
    await build()
    const res = await patch({ path: 'Notas/Crlf', key: 'status', value: 'novo', expected: 'ok' })
    expect(res.status).toBe(200)
    const want = Buffer.from(crlf.replace('status: ok # fim de linha\r\n', 'status: "novo"\r\n'), 'utf8')
    expect(bytes('Notas/Crlf').equals(want)).toBe(true)
    expect(bytes('Notas/Crlf').subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true)
  })

  it('a edição entra no histórico com o nome do usuário no banco, no caminho canônico', async () => {
    expect((await patch({ path: NOTE, key: 'status', value: 'novo', expected: 'ok' })).status).toBe(200)
    const { versions } = withHistory(vaultDir, h => h.versions(NOTE, { limit: 10 }))
    expect(versions.map(x => [x.source, x.username, x.userUid])).toEqual([['app', 'ana', 'uid-ana'], ['external', null, null]])
  })

  it('só a nota muda no vault: nada de temporário nem de _comments/', async () => {
    const before = snapshot().filter(([f]) => f !== `${NOTE}.md`)
    expect((await edit('genres', ['c'], ['a', 'b'])).status).toBe(200)
    expect(snapshot().filter(([f]) => f !== `${NOTE}.md` && !isHistoryFile(f))).toEqual(before)
    expect(read()).toBe(NOTE_TEXT.replace('genres:\n  - a\n  - b\n', 'genres:\n  - "c"\n'))
  })

  it('mesmo valor: 200 com a linha atual, sem gravar, sem build e sem log', async () => {
    const mtime = fs.statSync(noteFile()).mtimeMs
    for (const [key, value] of [
      ['status', 'ok'],
      ['rating', 3],
      ['genres', ['a', 'b']],
      ['due', '2024-01-05'],
      ['done', false],
    ] as const) {
      const res = await edit(key, value, value)
      expect(res.status).toBe(200)
      expect(res.json.property).toEqual(builtRow(NOTE, key))
    }
    expect(read()).toBe(NOTE_TEXT)
    expect(fs.statSync(noteFile()).mtimeMs).toBe(mtime)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  })
})

describe('erros', () => {
  it('erro depois de gravar: 500, o arquivo já mudou e o build é pedido assim mesmo', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(propertyHooks, 'afterCommit').mockImplementation(() => {
      throw new Error('depois da gravação')
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(500)
    expect(res.json).toEqual({ error: 'Erro ao gravar a propriedade' })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"'))
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [NOTE] })
    expect(writeLogs()).toEqual(['[properties] "ana" "v" "Notas/Minha Nota" "status"'])
    expect(err).toHaveBeenCalled()
  })

  // A troca chega ao disco e o `rename` devolve erro (uma rede que cai depois). `after` roda em seguida.
  const failAfterRename = (code: string, after: () => void = () => {}) => {
    const rename = fsp.rename.bind(fsp)
    return vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => {
      await rename(from, to)
      after()
      throw Object.assign(new Error('rede'), { code })
    })
  }

  it.each([
    ['valor posto', 'status', 'novo', 'ok', 'status: ok', 'status: "novo"'],
    ['valor tirado', 'status', null, 'ok', 'status: ok', 'status:'],
    ['lista esvaziada', 'genres', [], ['a', 'b'], 'genres:\n  - a\n  - b', 'genres: []'],
  ])('a troca vale e devolve EBUSY (%s): 200 com o valor, e o build é pedido', async (_, key, value, expected, from, to) => {
    failAfterRename('EBUSY')
    const res = await edit(key, value, expected)
    expect(res.status).toBe(200)
    expect(res.json.property).toMatchObject({ key, value })
    expect(read()).toBe(NOTE_TEXT.replace(from, to))
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
    expect(writeLogs()).toHaveLength(1)
  })

  it('a troca vale, devolve EBUSY e outra chave muda logo depois: 200, com as duas mudanças e o build', async () => {
    failAfterRename('EBUSY', () => write(`${NOTE}.md`, read().replace('rating: 3', 'rating: 4')))
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(res.json.property).toMatchObject({ key: 'status', value: 'novo' })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"').replace('rating: 3', 'rating: 4'))
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('a troca vale e devolve EIO: 200 com o valor, e o build é pedido', async () => {
    failAfterRename('EIO')
    const res = await edit('status', null, 'ok')
    expect(res.status).toBe(200)
    expect(res.json.property).toMatchObject({ key: 'status', value: null })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status:'))
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  const alien = () => write(`${NOTE}.md`, read().replace('"novo"', 'alheio'))
  const otherKey = () => write(`${NOTE}.md`, read().replace(/rating: \d+/, 'rating: 99'))
  // As primeiras tentativas perdem para outra gravação, e a última vale mas devolve erro.
  const lastFails = (code: string, after: () => void) => {
    let n = 0
    return vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(file => {
      if (++n < MAX_EDIT_ATTEMPTS) fs.writeFileSync(file, read().replace(/rating: \d+/, `rating: 1${n}`))
      else failAfterRename(code, after)
    })
  }

  it.each(['EBUSY', 'EIO'])('a última tentativa vale com %s e outra chave muda logo depois: 200, e o build é pedido', async code => {
    const hook = lastFails(code, otherKey)
    const res = await edit('status', 'novo', 'ok')
    expect(hook).toHaveBeenCalledTimes(MAX_EDIT_ATTEMPTS)
    expect(res.status).toBe(200)
    expect(res.json.property).toMatchObject({ key: 'status', value: 'novo' })
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"').replace('rating: 3', 'rating: 99'))
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('a troca vale com EIO e outra chave muda logo depois: 200, sem gravar de novo', async () => {
    failAfterRename('EIO', otherKey)
    const hook = vi.spyOn(propertyHooks, 'beforeCommit')
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(res.json.property).toMatchObject({ key: 'status', value: 'novo' })
    expect(hook).toHaveBeenCalledTimes(1)
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('a troca vale com EIO e outra pessoa põe outro valor: 409 com a linha relida, e o build é pedido', async () => {
    failAfterRename('EIO', alien)
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(409)
    expect(res.json.property).toMatchObject({ key: 'status', value: 'alheio' })
    expect(read()).toContain('status: alheio')
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('EIO sem a troca ter valido, com outra chave mudada no meio: 409 com a linha relida, sem tentar de novo', async () => {
    vi.spyOn(fsp, 'rename').mockImplementationOnce(async () => {
      otherKey()
      throw Object.assign(new Error('rede'), { code: 'EIO' })
    })
    const hook = vi.spyOn(propertyHooks, 'beforeCommit')
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(409)
    expect(res.json.property).toMatchObject({ key: 'status', value: 'ok' })
    expect(hook).toHaveBeenCalledTimes(1)
    expect(read()).toBe(NOTE_TEXT.replace('rating: 3', 'rating: 99'))
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('a última tentativa perde para outro valor na mesma chave: 409 com a linha relida', async () => {
    let n = 0
    vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(file => {
      const t = read()
      fs.writeFileSync(file, ++n < MAX_EDIT_ATTEMPTS ? t.replace(/rating: \d+/, `rating: 1${n}`) : t.replace('status: ok', 'status: alheio'))
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(409)
    expect(res.json.property).toMatchObject({ key: 'status', value: 'alheio' })
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('a troca vale com EIO e a nota some logo depois: 404, e o build é pedido', async () => {
    failAfterRename('EIO', () => fs.rmSync(path.join(vaultDir, `${NOTE}.md`)))
    expect((await edit('status', 'novo', 'ok')).status).toBe(404)
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('a troca que vale com EBUSY na última tentativa: 200, e o build é pedido', async () => {
    let n = 0
    vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(file => {
      if (++n < MAX_EDIT_ATTEMPTS) fs.writeFileSync(file, read().replace(/rating: \d+/, `rating: 1${n}`))
      else failAfterRename('EBUSY')
    })
    const res = await edit('status', 'novo', 'ok')
    expect(n).toBe(MAX_EDIT_ATTEMPTS)
    expect(res.status).toBe(200)
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"').replace('rating: 3', 'rating: 13'))
    expect(runRebuild.mock.calls).toEqual([['v', { first: [NOTE] }]])
  })

  it('EIO sem a troca ter valido: 500 sem build', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(fsp, 'rename').mockRejectedValueOnce(Object.assign(new Error('rede'), { code: 'EIO' }))
    expect((await edit('status', 'novo', 'ok')).status).toBe(500)
    expect(read()).toBe(NOTE_TEXT)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('erro antes de gravar: 500 sem build', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(() => {
      throw new Error('antes da gravação')
    })
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(500)
    expect(read()).toBe(NOTE_TEXT)
    expect(allFiles().filter(f => f.endsWith('.tmp'))).toEqual([])
    expect(runRebuild).not.toHaveBeenCalled()
    expect(err).toHaveBeenCalled()
  })

  it.each([
    ['âncora no alvo', 'status: &s ok', 'A propriedade usa uma âncora do YAML, ou uma referência a uma, e não pode ser reescrita'],
    ['alias no alvo', 'base: &b ok\nstatus: *b', 'A propriedade usa uma âncora do YAML, ou uma referência a uma, e não pode ser reescrita'],
  ])('frontmatter que não se reescreve (%s): 422, sem gravar', async (_, line, error) => {
    const text = NOTE_TEXT.replace('status: ok', line)
    write(`${NOTE}.md`, text)
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(422)
    expect(res.json.error).toBe(error)
    expect(read()).toBe(text)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it.each([
    ['sem frontmatter', 'status: ok\n', 'A nota não tem propriedades'],
    ['YAML quebrado', '---\nstatus: [\n---\n', 'As propriedades da nota não puderam ser lidas'],
    ['chave repetida', '---\nstatus: ok\nstatus: ok\n---\n', 'A nota tem uma propriedade repetida'],
    ['outro motor', '---js\n{ status: "ok" }\n---\n', 'As propriedades da nota não puderam ser lidas'],
    ['lista em vez de mapa', '---\n- status\n---\n', 'O bloco de propriedades da nota não é uma lista de nomes e valores'],
    ['aliases demais', `---\nstatus: ok\na: &a x\nl:\n${'  - *a\n'.repeat(21)}---\n`, 'As propriedades da nota são pesadas demais para o app editar: texto ou referências do YAML demais'],
  ])('frontmatter ilegível no disco (%s): 422, sem gravar', async (_, text, error) => {
    write(`${NOTE}.md`, text)
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(422)
    expect(res.json.error).toBe(error)
    expect(read()).toBe(text)
  })

  it('nota grande comum (60 mil caracteres, 10 mil itens, alguns aliases) continua editável', async () => {
    const text = NOTE_TEXT.replace('status: ok', `status: ok\nlonga: [${Array(10_000).fill('abcd').join(',')}]\nx: &x [p, q]\ny: *x\ntexto: "${'t'.repeat(9_000)}"`)
    write(`${NOTE}.md`, text)
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(read()).toBe(text.replace('status: ok', 'status: "novo"'))
  })

  it('nota que não é UTF-8: 422, sem gravar', async () => {
    const latin1 = Buffer.from('---\nstatus: ok\ntitulo: caf\xe9\n---\n', 'latin1')
    write(`${NOTE}.md`, latin1)
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(422)
    expect(res.json.error).toBe('A nota não está em UTF-8')
    expect(bytes().equals(latin1)).toBe(true)
  })

  it('nota que sumiu depois do build: 404', async () => {
    fs.rmSync(noteFile())
    expect((await edit('status', 'novo', 'ok')).status).toBe(404)
  })

  it('nota presa pelo Windows na primeira leitura (EBUSY): espera e grava', async () => {
    // A primeira leitura da nota, pela API que for, recusa como o Windows recusa um arquivo
    // que o antivírus ou o indexador segura naquele instante.
    let busy = 0
    const firstNoteRead = (p: unknown): boolean => {
      if (busy > 0 || typeof p !== 'string' || path.basename(p) !== 'Minha Nota.md') return false
      busy++
      return true
    }
    const busyError = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    const realSync = fs.readFileSync.bind(fs) as (...a: unknown[]) => unknown
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (firstNoteRead(p)) throw busyError()
      return realSync(p, ...rest)
    }) as typeof fs.readFileSync)
    const realAsync = fsp.readFile.bind(fsp) as (...a: unknown[]) => Promise<unknown>
    vi.spyOn(fsp, 'readFile').mockImplementation(((p: unknown, ...rest: unknown[]) =>
      firstNoteRead(p) ? Promise.reject(busyError()) : realAsync(p, ...rest)) as typeof fsp.readFile)

    const res = await edit('status', 'novo', 'ok')
    expect(busy).toBe(1)
    expect(res.status).toBe(200)
    expect(read()).toBe(NOTE_TEXT.replace('status: ok', 'status: "novo"'))
  })
})

describe('linha de log da gravação', () => {
  it('escapa U+2028, U+2029 e U+0085 do que o usuário digitou', () => {
    afterPropertyWrite({ slug: 'v', username: 'a\u2028b\u0085c', key: 'k\u2029' }, 'Notas/N\u2028')
    const [line] = writeLogs() as string[]
    expect(line).not.toMatch(/[\u2028\u2029\u0085]/)
    expect(line).toBe('[properties] "a\\u2028b\\u0085c" "v" "Notas/N\\u2028" "k\\u2029"')
  })

  it('sem caminho de nota, loga null sem aspas', () => {
    afterPropertyWrite({ slug: 'v', username: 'ana', key: 'status' }, null)
    expect(writeLogs()).toEqual(['[properties] "ana" "v" null "status"'])
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [] })
  })
})

describe('seleção única', () => {
  beforeEach(async () => {
    write('.vaultwright/properties.json', JSON.stringify({
      version: 1,
      properties: { ID: { readonly: true }, status: { select: ['ok', 'todo', 'done'], colors: { done: 'green' } } },
    }))
    await build()
    vi.mocked(console.log).mockClear()
  })

  it('a linha devolvida é a que o build seguinte grava', async () => {
    const res = await edit('status', 'done', 'ok')
    expect(res.status).toBe(200)
    await build()
    expect(res.json.property).toStrictEqual(builtRow(NOTE, 'status'))
    expect(res.json.property).toMatchObject({ select: true, colors: { done: 'green' } })
  })

  it('um valor fora da lista é aceito e gravado como texto entre aspas', async () => {
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(200)
    expect(read()).toContain('status: "novo"')
    await build()
    expect(res.json.property).toStrictEqual(builtRow(NOTE, 'status'))
  })
})

describe('base da nota (.vaultwright v2)', () => {
  const BASE = 'Notas/Minha Base.base'
  const CONFIG = JSON.stringify({
    version: 2,
    properties: { ID: { readonly: true } },
    bases: {
      [BASE]: {
        properties: {
          status: { options: [{ name: 'ok', color: 'green' }, { name: 'todo', color: 'blue', custom: { hex: '#123456', opacity: 50 } }] },
          genres: { format: 'multi-select', options: [{ name: 'a', color: 'red' }] },
          site: { format: 'url' },
        },
      },
    },
  }, null, 2)
  const configText = () => fs.readFileSync(path.join(vaultDir, '.vaultwright', 'properties.json'), 'utf-8')
  const options = (key: string) => JSON.parse(configText()).bases[BASE].properties[key].options

  beforeEach(async () => {
    write(BASE, 'filters:\n  and:\n    - file.inFolder("Notas")\n')
    write('Notas/Site.md', '---\nsite: "https://a.b"\n---\nSite.\n')
    write('.vaultwright/properties.json', CONFIG)
    await build()
    vi.mocked(console.log).mockClear()
  })

  it('a linha devolvida é igual à que o build grava depois, com a visão da base', async () => {
    expect(builtPage(NOTE).base).toBe(BASE)
    expect(builtRow(NOTE, 'status')).toMatchObject({ select: true, colors: { ok: 'green', todo: 'blue' } })
    const cases: [string, string, unknown, unknown][] = [
      [NOTE, 'status', 'todo', 'ok'],
      [NOTE, 'genres', ['a', 'x'], ['a', 'b']],
      ['Notas/Site', 'site', 'https://c.d', 'https://a.b'],
    ]
    const rows: PageProperty[] = []
    for (const [p, key, value, expected] of cases) {
      const res = await patch({ path: p, key, value, expected })
      expect(res.status).toBe(200)
      rows.push(res.json.property)
    }
    expect(rows[0]).toMatchObject({ select: true, custom: { todo: { hex: '#123456', opacity: 50 } } })
    expect(rows[1]).toMatchObject({ format: 'multi-select', colors: { a: 'red' } })
    expect(rows[2]).toMatchObject({ format: 'url', html: '<a href="https://c.d">https://c.d</a>' })
    await build()
    cases.forEach(([p, key], i) => expect(rows[i]).toStrictEqual(builtRow(p, key)))
  })

  // O formato de URL deixa a linha sem trava de imagem (o valor aparece como texto), mas o código do
  // vault pode ler o mesmo valor como imagem: a recusa não depende do formato.
  it.each([
    ['caminho de imagem', 'img/a.png'],
    ['embed', 'x ![[img/a.png]]'],
  ])('chave com formato url: valor que cita imagem (%s) é 400', async (_, value) => {
    const res = await patch({ path: 'Notas/Site', key: 'site', value, expected: 'https://a.b' })
    expect(res.status).toBe(400)
    expect(res.json.error).toBe('O valor não pode citar imagem do vault')
    expect(read('Notas/Site')).toBe('---\nsite: "https://a.b"\n---\nSite.\n')
  })

  it('manageProperties desligado: um valor novo não toca o .vaultwright', async () => {
    expect((await edit('status', 'nova', 'ok')).status).toBe(200)
    expect((await edit('genres', ['a', 'b', 'z'], ['a', 'b'])).status).toBe(200)
    expect(configText()).toBe(CONFIG)
  })

  describe('manageProperties ligado', () => {
    beforeEach(() => {
      vault.manageProperties = true
    })

    it('valor novo de seleção vira opção no fim, sem cor e em NFC; o que não é novo não entra', async () => {
      const nfd = 'Ac\u0327a\u0303o'
      expect((await edit('status', nfd, 'ok')).status).toBe(200)
      expect(options('status')).toEqual([
        { name: 'ok', color: 'green' }, { name: 'todo', color: 'blue', custom: { hex: '#123456', opacity: 50 } }, { name: 'Ação' },
      ])
      // `b` já estava na nota: não é novo. `a` já é opção.
      const res = await edit('genres', ['a', 'b', 'z'], ['a', 'b'])
      expect(res.status).toBe(200)
      expect(options('genres')).toEqual([{ name: 'a', color: 'red' }, { name: 'z' }])
      await build()
      expect(res.json.property).toStrictEqual(builtRow(NOTE, 'genres'))
    })

    it.each([
      ['a troca vale com EBUSY', false],
      ['e outra chave muda logo depois', true],
    ])('%s: o valor novo também vira opção', async (_, other) => {
      const rename = fsp.rename.bind(fsp)
      vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => {
        await rename(from, to)
        if (other) write(`${NOTE}.md`, read().replace('rating: 3', 'rating: 4'))
        throw Object.assign(new Error('rede'), { code: 'EBUSY' })
      })
      expect((await edit('status', 'nova', 'ok')).status).toBe(200)
      expect(options('status').map((o: { name: string }) => o.name)).toEqual(['ok', 'todo', 'nova'])
    })

    it('valor que já é opção, ou chave sem options na base, não grava o .vaultwright', async () => {
      expect((await edit('status', 'todo', 'ok')).status).toBe(200)
      expect((await patch({ path: 'Notas/Site', key: 'site', value: 'https://x.y', expected: 'https://a.b' })).status).toBe(200)
      expect(configText()).toBe(CONFIG)
    })

    it('falha ao gravar a opção não desfaz o valor: só avisa no log', async () => {
      const { vaultwrightHooks } = await import('@/lib/vaultwright-store')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      vaultwrightHooks.beforeCommit = () => {
        throw new Error('falha simulada')
      }
      try {
        const res = await edit('status', 'nova', 'ok')
        expect(res.status).toBe(200)
        expect(read()).toContain('status: "nova"')
        expect(runRebuild).toHaveBeenCalledTimes(1)
      } finally {
        vaultwrightHooks.beforeCommit = () => {}
      }
      expect(configText()).toBe(CONFIG)
      expect(warn.mock.calls.map(c => String(c[0])).some(m =>
        m.startsWith('[properties] opção não gravada no .vaultwright:') && m.includes('falha simulada'),
      )).toBe(true)
    })
  })
})

describe('chave gerida pela base que a nota não tem (missing)', () => {
  const BASE = 'Jogos/Jogos.base'
  const CONFIG = JSON.stringify({
    version: 2,
    properties: { ID: { readonly: true } },
    bases: {
      [BASE]: {
        order: ['status', 'prazo', 'nota', 'plataformas'],
        properties: {
          status: { format: 'select', options: [{ name: 'todo' }, { name: 'done' }] },
          prazo: {},
          nota: {},
          plataformas: { format: 'multi-select' },
          cover: {},
          ID: {},
        },
      },
    },
  }, null, 2)
  const A = 'Jogos/A'
  const B = 'Jogos/B'
  const A_TEXT = '---\nstatus: todo\nnota: 5\ntitulo: x\n---\nCorpo A.\n'
  const B_TEXT = 'Corpo B.\n'
  const fill = (p: string, key: string, value: unknown, expected: unknown = null) => patch({ path: p, key, value, expected })

  beforeEach(async () => {
    write(BASE, 'filters:\n  and:\n    - file.inFolder("Jogos")\n')
    write(`${A}.md`, A_TEXT)
    write(`${B}.md`, B_TEXT)
    write('.vaultwright/properties.json', CONFIG)
    setTypes({ rating: 'number', prazo: 'date' })
    vault.manageProperties = true
    await build()
    vi.mocked(console.log).mockClear()
  })

  it('o build traz as linhas ausentes', () => {
    expect(builtRow(A, 'prazo')).toMatchObject({ type: 'date', value: null, missing: true })
    expect(builtRow(B, 'nota')).toMatchObject({ type: 'number', value: null, missing: true })
    expect(builtRow(A, 'ID')).toMatchObject({ locked: 'readonly', missing: true })
  })

  it('preencher grava a chave no lugar da order, e a linha devolvida é a do próximo build', async () => {
    const prazo = await fill(A, 'prazo', '2024-02-03')
    expect(prazo.status).toBe(200)
    expect(read(A)).toBe('---\nstatus: todo\nprazo: 2024-02-03\nnota: 5\ntitulo: x\n---\nCorpo A.\n')
    expect(prazo.json.property.missing).toBeUndefined()
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [A] })
    const plataformas = await fill(A, 'plataformas', ['pc'], [])
    expect(plataformas.status).toBe(200)
    expect(read(A)).toBe('---\nstatus: todo\nprazo: 2024-02-03\nnota: 5\nplataformas:\n  - "pc"\ntitulo: x\n---\nCorpo A.\n')
    await build()
    expect(prazo.json.property).toStrictEqual(builtRow(A, 'prazo'))
    expect(plataformas.json.property).toStrictEqual(builtRow(A, 'plataformas'))
  })

  it('nota sem frontmatter ganha o bloco, e o corpo fica igual', async () => {
    const res = await fill(B, 'nota', 7)
    expect(res.status).toBe(200)
    expect(read(B)).toBe('---\nnota: 7\n---\nCorpo B.\n')
    await build()
    expect(res.json.property).toStrictEqual(builtRow(B, 'nota'))
  })

  it('valor vazio numa linha ausente não grava nada', async () => {
    const before = snapshot()
    const res = await fill(A, 'prazo', null)
    expect(res.status).toBe(200)
    expect(res.json.property).toMatchObject({ key: 'prazo', missing: true })
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('valor fora do tipo da linha ausente é 400, sem gravar', async () => {
    const before = snapshot()
    expect((await fill(B, 'nota', 'sete')).status).toBe(400)
    expect(snapshot()).toEqual(before)
  })

  it.each([
    ['com a mesma grafia', 'prazo'],
    ['em outra caixa', 'Prazo'],
  ])('outro já criou a chave (%s): 409 com a linha atual, sem gravar', async (_, written) => {
    write(`${A}.md`, `---\nstatus: todo\n${written}: 2024-01-01\nnota: 5\n---\nCorpo A.\n`)
    const before = snapshot()
    const res = await fill(A, 'prazo', '2024-02-03')
    expect(res.status).toBe(409)
    expect(res.json.property).toMatchObject({ key: written, value: '2024-01-01' })
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('chave escondida que a nota tem em outra caixa: o 422 vem antes do 409', async () => {
    write(`${A}.md`, '---\nstatus: todo\nCover: "algo"\n---\nCorpo A.\n')
    const before = snapshot()
    const res = await fill(A, 'cover', 'x')
    expect(res.status).toBe(422)
    expect(res.json.error).toBe('Esta propriedade não se edita')
    expect(res.json.property).toBeUndefined()
    expect(snapshot()).toEqual(before)
  })

  it.each([
    ['manageProperties desligado', A, 'prazo', '2024-02-03', 'A propriedade não existe na nota', false],
    ['manageProperties desligado, sem frontmatter', B, 'status', 'todo', 'A nota não tem propriedades', false],
    ['chave que a base não gere', A, 'outra', 'x', 'A propriedade não existe na nota', true],
    ['chave escondida', A, 'cover', 'x', 'Esta propriedade não se edita', true],
    ['chave somente leitura', A, 'ID', 'x', 'A propriedade é somente leitura', true],
  ])('%s: 422, sem gravar', async (_, p, key, value, error, manage) => {
    vault.manageProperties = manage
    const before = snapshot()
    const res = await fill(p, key, value)
    expect(res.status).toBe(422)
    expect(res.json.error).toBe(error)
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })
})

describe('ordem da base na gravação de um valor', () => {
  const BASE = 'Jogos/Jogos.base'
  const config = (order?: string[]) => JSON.stringify({
    version: 2,
    properties: {},
    bases: { [BASE]: { ...(order ? { order } : {}), properties: { status: {}, prazo: {}, nota: {} } } },
  }, null, 2)
  const A = 'Jogos/A'
  // `cover` é escondida: fica onde está.
  const A_TEXT = '---\ntitulo: x\ncover: c.png\nnota: 5\nstatus: todo\n---\nCorpo A.\n'
  const set = (p: string, key: string, value: unknown, expected: unknown) => patch({ path: p, key, value, expected })

  beforeEach(async () => {
    write(BASE, 'filters:\n  and:\n    - file.inFolder("Jogos")\n')
    write(`${A}.md`, A_TEXT)
    write('Fora/F.md', A_TEXT)
    write('.vaultwright/properties.json', config(['status', 'prazo', 'nota']))
    setTypes({ rating: 'number', prazo: 'date' })
    vault.manageProperties = true
    await build()
    vi.mocked(console.log).mockClear()
  })

  it('manageProperties ligado: as visíveis seguem a order na mesma gravação, e a linha é a do próximo build', async () => {
    const res = await set(A, 'nota', 6, 5)
    expect(res.status).toBe(200)
    expect(read(A)).toBe('---\nstatus: todo\ncover: c.png\nnota: 6\ntitulo: x\n---\nCorpo A.\n')
    expect(runRebuild).toHaveBeenCalledWith('v', { first: [A] })
    await build()
    expect(res.json.property).toStrictEqual(builtRow(A, 'nota'))
  })

  it('manageProperties desligado: só o bloco da chave muda, mesmo com order na base', async () => {
    vault.manageProperties = false
    expect((await set(A, 'nota', 6, 5)).status).toBe(200)
    expect(read(A)).toBe('---\ntitulo: x\ncover: c.png\nnota: 6\nstatus: todo\n---\nCorpo A.\n')
  })

  it('preencher uma chave ausente também reordena', async () => {
    expect((await set(A, 'prazo', '2024-02-03', null)).status).toBe(200)
    expect(read(A)).toBe('---\nstatus: todo\ncover: c.png\nprazo: 2024-02-03\nnota: 5\ntitulo: x\n---\nCorpo A.\n')
  })

  it('aba órfã na base: parent e note_type, escondidas nela, ficam no lugar', async () => {
    write(`${A}.md`, '---\ntitulo: x\nparent: "[[Nada]]"\nnota: 5\nnote_type: tab\nstatus: todo\n---\nCorpo A.\n')
    await build()
    expect((await set(A, 'nota', 6, 5)).status).toBe(200)
    expect(read(A)).toBe('---\nstatus: todo\nparent: "[[Nada]]"\nnota: 6\nnote_type: tab\ntitulo: x\n---\nCorpo A.\n')
  })

  it.each([
    ['comentário de coluna 0', '---\ntitulo: x\n# c\nnota: 5\nstatus: todo\n---\nCorpo A.\n', '---\ntitulo: x\n# c\nnota: 6\nstatus: todo\n---\nCorpo A.\n'],
    ['âncora em outra chave', '---\ntitulo: &t x\nnota: 5\nstatus: todo\n---\nCorpo A.\n', '---\ntitulo: &t x\nnota: 6\nstatus: todo\n---\nCorpo A.\n'],
  ])('%s: a reordenação recusa e o valor se grava assim mesmo', async (_, before, after) => {
    write(`${A}.md`, before)
    await build()
    expect((await set(A, 'nota', 6, 5)).status).toBe(200)
    expect(read(A)).toBe(after)
  })

  it('nota fora da base não reordena', async () => {
    expect((await set('Fora/F', 'nota', 6, 5)).status).toBe(200)
    expect(read('Fora/F')).toBe('---\ntitulo: x\ncover: c.png\nnota: 6\nstatus: todo\n---\nCorpo A.\n')
  })

  it('base sem order não reordena', async () => {
    write('.vaultwright/properties.json', config())
    expect((await set(A, 'nota', 6, 5)).status).toBe(200)
    expect(read(A)).toBe('---\ntitulo: x\ncover: c.png\nnota: 6\nstatus: todo\n---\nCorpo A.\n')
  })

  it('o mesmo valor não grava nem reordena', async () => {
    const before = snapshot()
    const res = await set(A, 'nota', 5, 5)
    expect(res.status).toBe(200)
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('expected diferente do disco: o mesmo 409, sem gravar nem reordenar', async () => {
    const before = snapshot()
    const res = await set(A, 'nota', 6, 4)
    expect(res.status).toBe(409)
    expect(res.json.property).toMatchObject({ key: 'nota', value: 5 })
    expect(snapshot()).toEqual(before)
  })
})

describe('comparação em NFC', () => {
  const nfc = 'Ação'
  const nfd = 'Ac\u0327a\u0303o'

  beforeEach(async () => {
    write('Notas/Acento.md', `---\nstatus: "${nfc}"\ngenres:\n  - "${nfc}"\n---\nAcento.\n`)
    await build()
    vi.mocked(console.log).mockClear()
  })

  it('valor que só muda a forma Unicode não reescreve a nota, não pede build e não é conflito', async () => {
    const before = fs.readFileSync(noteFile('Notas/Acento'))
    for (const [key, value] of [['status', nfd], ['genres', [nfd]]] as const) {
      const res = await patch({ path: 'Notas/Acento', key, value, expected: value })
      expect(res.status).toBe(200)
      expect(res.json.property).toEqual(builtRow('Notas/Acento', key))
    }
    expect(fs.readFileSync(noteFile('Notas/Acento')).equals(before)).toBe(true)
    expect(runRebuild).not.toHaveBeenCalled()
    expect(writeLogs()).toEqual([])
  })

  it('expected em outra forma Unicode não é 409', async () => {
    const res = await patch({ path: 'Notas/Acento', key: 'status', value: 'novo', expected: nfd })
    expect(res.status).toBe(200)
    expect(read('Notas/Acento')).toContain('status: "novo"')
    const list = await patch({ path: 'Notas/Acento', key: 'genres', value: ['x'], expected: [nfd] })
    expect(list.status).toBe(200)
  })
})

describe('limite de escrita', () => {
  async function drain() {
    for (let i = 0; i < 30; i++) expect((await patch({})).status).toBe(400)
  }
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now()) // sem reposição de fichas durante o teste
  })

  it('a 31ª requisição seguida do mesmo usuário é 429 com Retry-After e a nota não muda', async () => {
    await drain()
    const before = snapshot()
    const res = await edit('status', 'novo', 'ok')
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('1')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.json.retryAfterMs).toBeGreaterThan(0)
    expect(snapshot()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('a checagem vem antes do corpo: Content-Type errado com o balde vazio é 429, não 415', async () => {
    await drain()
    const res = await patch(undefined, { headers: { 'content-type': 'text/plain' }, raw: '{}' })
    expect(res.status).toBe(429)
  })

  it('sem sessão é 401 e não consome ficha', async () => {
    mockToken = undefined
    for (let i = 0; i < 5; i++) expect((await patch({})).status).toBe(401)
    mockToken = 'ana'
    await drain()
    expect((await patch({})).status).toBe(429)
  })
})

describe('relação: criar a nota junto com o valor', () => {
  const OWN = 'Notas/Fichas.base'
  const PLACES = 'Mundo/Lugares.base'
  const HERO = 'Notas/Heroi'
  const HERO_TEXT = '---\nlocais:\n  - "[[Alfa]]"\n---\nCorpo.\n'
  const config = (entry: Record<string, unknown>) => write('.vaultwright/properties.json', JSON.stringify({
    version: 2, properties: { geral: { relation: 'Mundo/Vilas' } }, bases: { [OWN]: { order: [], properties: { locais: entry } } },
  }))
  const create = (...names: string[]) => names.map(n => ({ item: `[[${n}]]`, folder: 'Mundo/Cidades' }))
  const save = (value: unknown, extra: Record<string, unknown> = {}, expected: unknown = ['[[Alfa]]']) =>
    patch({ path: HERO, key: 'locais', value, expected, ...extra })
  const files = () => snapshot().filter(([f]) => !isHistoryFile(f as string))
  const exists = (p: string) => fs.existsSync(noteFile(p))

  beforeEach(async () => {
    vault.createNotes = true
    write(OWN, 'filters:\n  and:\n    - file.inFolder("Notas")\n')
    write(PLACES, 'filters:\n  and:\n    - file.inFolder("Mundo/Cidades")\n    - Tags.contains("Cidade")\n')
    write('Mundo/Cidades/Alfa.md', '---\nTags:\n  - Cidade\n---\n')
    write('.obsidian/types.json', '{"types":{"locais":"multitext","geral":"multitext","Tags":"multitext"}}')
    write(`${HERO}.md`, HERO_TEXT)
    config({ format: 'relation', relation: PLACES })
    await build()
    vi.mocked(console.log).mockClear()
  })

  afterEach(() => {
    noteHooks.beforeWrite = () => {}
  })

  it('cria a nota, grava o link e põe as duas na frente do build', async () => {
    const res = await save(['[[Alfa]]', '[[Beta]]'], { create: create('Beta') })
    expect(res.status).toBe(200)
    expect(res.json.created).toEqual(['Mundo/Cidades/Beta'])
    expect(res.json.property.value).toEqual(['[[Alfa]]', '[[Beta]]'])
    expect(read('Mundo/Cidades/Beta')).toBe('---\nTags:\n  - "Cidade"\n---\n')
    expect(read(HERO)).toBe('---\nlocais:\n  - "[[Alfa]]"\n  - "[[Beta]]"\n---\nCorpo.\n')
    expect(runRebuild.mock.calls).toEqual([['v', { first: [HERO, 'Mundo/Cidades/Beta'] }]])
    expect(withHistory(vaultDir, h => h.last('Mundo/Cidades/Beta'))).toMatchObject({ source: 'app', username: 'ana', userUid: 'uid-ana' })
    // A linha devolvida já conhece a nota nova, como a do próximo build.
    await build()
    expect(res.json.property).toStrictEqual(builtRow(HERO, 'locais'))
    expect(builtPage('Mundo/Cidades/Beta').base).toBe(PLACES)
  })

  it('nome igual ao de uma nota de outra pasta: o link sai com o caminho', async () => {
    write('Beta.md', 'outra')
    const res = await save(['[[Beta]]', '[[Alfa]]'], { create: create('Beta') })
    expect(res.json.property.value).toEqual(['[[Mundo/Cidades/Beta]]', '[[Alfa]]'])
    expect(read(HERO)).toContain('"[[Mundo/Cidades/Beta]]"')
    expect(read('Beta')).toBe('outra')
  })

  it('relação geral, com alvo pasta, sem frontmatter', async () => {
    write('Mundo/Vilas/Zeta.md', 'x')
    write(`${HERO}.md`, '---\ngeral: []\n---\n')
    const res = await patch({ path: HERO, key: 'geral', value: ['[[Beta]]'], expected: [], create: [{ item: '[[Beta]]', folder: 'Mundo/Vilas' }] })
    expect(res.status).toBe(200)
    expect(read('Mundo/Vilas/Beta')).toBe('')
  })

  describe('recusa sem deixar nada', () => {
    async function refused(res: Awaited<ReturnType<typeof patch>>, status: number, code?: string, before?: unknown) {
      expect(res.status).toBe(status)
      expect(res.json.code).toBe(code)
      if (before) expect(files()).toEqual(before)
      expect(runRebuild).not.toHaveBeenCalled()
      expect(writeLogs()).toEqual([])
    }

    it('vault sem createNotes: 403 create-disabled; leitora: 403', async () => {
      const before = files()
      delete vault.createNotes
      await refused(await save(['[[Beta]]'], { create: create('Beta') }), 403, 'create-disabled', before)
      vault.createNotes = true
      mockToken = 'bia'
      await refused(await save(['[[Beta]]'], { create: create('Beta') }), 403, undefined, before)
    })

    it('sem createNotes, um valor com link morto segue gravando', async () => {
      delete vault.createNotes
      const res = await save(['[[Beta]]'])
      expect(res.status).toBe(200)
      expect(res.json).not.toHaveProperty('created')
      expect(exists('Mundo/Cidades/Beta')).toBe(false)
    })

    it.each([
      ['não é lista', 'x'], ['item sem folder', [{ item: '[[Beta]]' }]], ['null', null],
      ['fora do valor', [{ item: '[[Gama]]', folder: 'Mundo/Cidades' }]],
      ['nome inválido', [{ item: '[[NUL]]', folder: 'Mundo/Cidades' }]],
    ])('create malformado (%s): 400 create-invalid', async (_, value) => {
      const before = files()
      await refused(await save(['[[Beta]]', '[[NUL]]'], { create: value }), 400, 'create-invalid', before)
    })

    it('chave que não é relação: 400 create-invalid', async () => {
      const before = files()
      await refused(
        await edit('genres', ['a', 'b', '[[Beta]]'], ['a', 'b'], { create: create('Beta') }), 400, 'create-invalid', before)
    })

    it('expected velho: 409 com a linha atual, e nenhuma nota', async () => {
      const before = files()
      const res = await save(['[[Beta]]'], { create: create('Beta') }, ['[[Velho]]'])
      await refused(res, 409, undefined, before)
      expect(res.json.property.value).toEqual(['[[Alfa]]'])
    })

    it('a base alvo mudou depois do build: 409 create-place', async () => {
      write(PLACES, 'filters:\n  and:\n    - file.inFolder("Mundo/Outras")\n')
      const before = files()
      await refused(await save(['[[Beta]]'], { create: create('Beta') }), 409, 'create-place', before)
    })

    it('nome que já existe: 409 create-exists', async () => {
      const before = files()
      await refused(await save(['[[ALFA]]'], { create: create('ALFA') }), 409, 'create-exists', before)
    })

    it('a recusa diz qual das notas foi', async () => {
      const before = files()
      const item = async (names: string[], asked: unknown = create(...names)) => {
        const res = await save(names.map(n => `[[${n}]]`), { create: asked })
        return [res.json.code, res.json.item]
      }
      expect(await item(['Beta', 'ALFA'])).toEqual(['create-exists', '[[ALFA]]'])
      expect(await item(['Beta', 'NUL'])).toEqual(['create-invalid', '[[NUL]]'])
      expect(await item(['Beta', 'Gama'], [...create('Beta'), { item: '[[Gama]]', folder: 'Outra' }]))
        .toEqual(['create-place', '[[Gama]]'])
      expect(await item(['Beta'], create('Beta', 'Gama'))).toEqual(['create-invalid', '[[Gama]]'])
      expect(await item(['Beta'], 'x')).toEqual(['create-invalid', undefined])
      expect(files()).toEqual(before)
    })

    it('valor que cita imagem do vault: 400', async () => {
      const before = files()
      await refused(await save(['[[Beta]]', '![[img/a.png]]'], { create: create('Beta') }), 400, undefined, before)
    })

    it('duas notas, e a segunda falha: nenhuma fica e o valor não muda', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const before = files()
      noteHooks.beforeWrite = p => {
        if (p.endsWith('Gama')) throw new Error('disco')
      }
      await refused(await save(['[[Beta]]', '[[Gama]]'], { create: create('Beta', 'Gama') }), 500, undefined, before)
    })

    it('a gravação do valor falha: a nota sai', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const before = files()
      vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(() => {
        expect(exists('Mundo/Cidades/Beta')).toBe(true)
        throw new Error('disco')
      })
      await refused(await save(['[[Beta]]'], { create: create('Beta') }), 500, undefined, before)
    })

    it('outro troca o valor na hora da gravação: 409 e a nota sai', async () => {
      vi.spyOn(propertyHooks, 'beforeCommit').mockImplementationOnce(() => write(`${HERO}.md`, HERO_TEXT.replace('Alfa', 'Outra')))
      const res = await save(['[[Beta]]'], { create: create('Beta') })
      await refused(res, 409)
      expect(res.json).not.toHaveProperty('leftover')
      expect(exists('Mundo/Cidades/Beta')).toBe(false)
    })
  })

  it('a nota muda em outra parte no meio: tenta de novo com a mesma nota criada', async () => {
    vi.spyOn(propertyHooks, 'beforeCommit').mockImplementationOnce(() => write(`${HERO}.md`, HERO_TEXT.replace('Corpo', 'Outro')))
    const res = await save(['[[Beta]]'], { create: create('Beta') })
    expect(res.status).toBe(200)
    expect(res.json.created).toEqual(['Mundo/Cidades/Beta'])
    expect(read(HERO)).toBe('---\nlocais:\n  - "[[Beta]]"\n---\nOutro.\n')
  })

  it('a nota criada que não sai é relatada, e o build é pedido', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(propertyHooks, 'beforeCommit').mockImplementation(() => {
      write('Mundo/Cidades/Beta.md', 'editada por outro')
      throw new Error('disco')
    })
    const res = await save(['[[Beta]]'], { create: create('Beta') })
    expect(res.status).toBe(500)
    expect(res.json).toEqual({ error: 'Erro ao gravar a propriedade', leftover: ['Mundo/Cidades/Beta'] })
    expect(read(HERO)).toBe(HERO_TEXT)
    expect(runRebuild.mock.calls).toEqual([['v', { first: ['Mundo/Cidades/Beta'] }]])
  })

  it('erro depois de o valor chegar ao disco: a nota fica', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(propertyHooks, 'afterCommit').mockImplementation(() => {
      throw new Error('depois da gravação')
    })
    expect((await save(['[[Beta]]'], { create: create('Beta') })).status).toBe(500)
    expect(read(HERO)).toContain('[[Beta]]')
    expect(exists('Mundo/Cidades/Beta')).toBe(true)
    // As notas criadas vão ao log e à frente do build, como no sucesso.
    expect(runRebuild.mock.calls).toEqual([['v', { first: [HERO, 'Mundo/Cidades/Beta'] }]])
    expect(writeLogs()).toEqual([
      `[properties] "ana" "v" "${HERO}" "locais"`, '[properties] "ana" "v" "Mundo/Cidades/Beta" nota criada',
    ])
  })

  it('a troca devolve erro com a nota já mudada, e depois outro erro: as criadas vão junto', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const rename = fsp.rename
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (String(to).endsWith('Heroi.md')) throw new Error('depois da troca')
    })
    vi.spyOn(propertyHooks, 'afterCommit').mockImplementation(() => {
      throw new Error('depois da gravação')
    })
    expect((await save(['[[Beta]]'], { create: create('Beta') })).status).toBe(500)
    expect(exists('Mundo/Cidades/Beta')).toBe(true)
    expect(runRebuild.mock.calls).toEqual([['v', { first: [HERO, 'Mundo/Cidades/Beta'] }]])
  })

  it('o link que já estava no valor leva a uma nota viva: 400 create-invalid, e o alvo não troca', async () => {
    write('Beta.md', 'outra')
    write(`${HERO}.md`, HERO_TEXT.replace('Alfa', 'Beta'))
    const before = files()
    for (const value of [['[[Beta]]'], ['[[Beta]]', '[[Alfa]]']]) {
      const res = await save(value, { create: create('Beta') }, ['[[Beta]]'])
      expect(res.status).toBe(400)
      expect(res.json).toMatchObject({ code: 'create-invalid', item: '[[Beta]]' })
    }
    expect(files()).toEqual(before)
    expect(runRebuild).not.toHaveBeenCalled()
  })

  it('dois pedidos iguais ao mesmo tempo: um cria, o outro é 409', async () => {
    const both = await Promise.all([1, 2].map(() => save(['[[Beta]]'], { create: create('Beta') })))
    expect(both.map(r => r.status).sort()).toEqual([200, 409])
    expect(exists('Mundo/Cidades/Beta')).toBe(true)
    expect(read(HERO)).toContain('[[Beta]]')
  })

  it('o link morto já estava no valor: a nota nasce e o valor fica', async () => {
    write(`${HERO}.md`, HERO_TEXT.replace('Alfa', 'Beta'))
    const res = await save(['[[Beta]]'], { create: create('Beta') }, ['[[Beta]]'])
    expect(res.status).toBe(200)
    expect(res.json.created).toEqual(['Mundo/Cidades/Beta'])
    expect(res.json.property.html).toContain('/vault/v/Mundo/Cidades/Beta')
    expect(runRebuild).toHaveBeenCalledTimes(1)
  })

  describe('limite de uma página', () => {
    const from = async (items: string[], value: string[], extra: Record<string, unknown> = {}) => {
      write(`${HERO}.md`, `---\nlocais: [${items.map(i => `"${i}"`).join(', ')}]\n---\n`)
      return save(value, extra, items)
    }
    beforeEach(() => config({ format: 'relation', relation: PLACES, limit: 1 }))

    it.each([
      [['a'], ['a', 'b'], 400], [[], ['a', 'b'], 400], [['a', 'b'], ['a', 'c'], 400],
      [['a', 'b', 'c'], ['a', 'b'], 200], [['a'], ['b'], 200], [['a', 'b'], [], 200], [['a', 'b'], ['a', 'b'], 200],
    ])('%j → %j: %i', async (before, after, status) => {
      const res = await from(before, after)
      expect(res.status).toBe(status)
      expect(res.json.code).toBe(status === 400 ? 'relation-limit' : undefined)
    })

    it('com create, a recusa vem antes de a nota nascer', async () => {
      const res = await from(['[[Alfa]]'], ['[[Alfa]]', '[[Beta]]'], { create: create('Beta') })
      expect(res.json.code).toBe('relation-limit')
      expect(exists('Mundo/Cidades/Beta')).toBe(false)
    })

    it('limit numa chave que não é relação não conta', async () => {
      config({ format: 'multi-select', limit: 1 })
      expect((await from(['a'], ['a', 'b'])).status).toBe(200)
    })
  })
})
