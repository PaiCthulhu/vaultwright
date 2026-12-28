// O vínculo dos comentários antigos, sem `author_id`, à conta de quem os escreveu.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import type { VaultConfig } from '@/types'
import { linkComments } from '@/lib/comment-link'

const ANA = '11111111-1111-4111-8111-111111111111'
const BIA = '22222222-2222-4222-8222-222222222222'
const GONE = '99999999-9999-4999-8999-999999999999'
const ID = `author_id: "${ANA}"\n`

let root: string
let vault: VaultConfig
const abs = (rel: string) => path.join(vault.path, ...rel.split('/'))
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
  fs.writeFileSync(abs(rel), text)
}
const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8')
const comment = (author: string, more = '') =>
  `---\nnote_type: comment\nparent: "[[Notas/Minha]]"\nauthor: ${author}\n${more}created_at: 2026-12-01T10:00:00-03:00\n---\nOi.\n`
const link = (write: boolean, author = 'ana') =>
  linkComments(vault, { author, user: { uid: ANA }, accountExists: uid => uid === ANA || uid === BIA, write })

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-link-'))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vault = { slug: 'v', name: 'V', path: path.join(root, 'vault') } as VaultConfig
  fs.mkdirSync(vault.path)
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('linkComments', () => {
  it('só conta sem `write`; com ele grava a linha depois de `author`, e uma segunda vez não acha nada', async () => {
    put('_comments/Notas/a.md', comment('"ana"'))
    put('_comments/b.md', comment('ana'))
    expect(await link(false)).toEqual({ found: 2, linked: 0, failed: [] })
    expect(read('_comments/b.md')).toBe(comment('ana'))
    expect(await link(true)).toEqual({ found: 2, linked: 2, failed: [] })
    expect(read('_comments/Notas/a.md')).toBe(comment('"ana"', ID))
    expect(read('_comments/b.md')).toBe(comment('ana', ID))
    expect(await link(true)).toEqual({ found: 0, linked: 0, failed: [] })
  })

  it('o id que não vale ou de conta que não existe é trocado; o de outra conta fica', async () => {
    const bad = [`author_id: "${GONE}"\n`, 'author_id: 42\n', 'author_id:\n', `author_id:\n  - ${ANA}\n`, `author_id: ${GONE.replace(/9/g, 'A')}\n`]
    bad.forEach((line, i) => put(`_comments/${i}.md`, comment('ana', line)))
    put('_comments/bia.md', comment('ana', `author_id: ${BIA}\n`))
    expect(await link(true)).toEqual({ found: bad.length, linked: bad.length, failed: [] })
    bad.forEach((_, i) => expect(read(`_comments/${i}.md`)).toBe(comment('ana', ID)))
    expect(read('_comments/bia.md')).toBe(comment('ana', `author_id: ${BIA}\n`))
  })

  it('o autor é o texto exato do arquivo; número conta como texto', async () => {
    put('_comments/a.md', comment('" ana"'))
    put('_comments/b.md', comment('Ana'))
    put('_comments/c.md', comment('[ana]'))
    put('_comments/n.md', comment('42'))
    expect(await link(true)).toEqual({ found: 0, linked: 0, failed: [] })
    expect(await link(true, '42')).toEqual({ found: 1, linked: 1, failed: [] })
    expect(await link(true, ' ana')).toEqual({ found: 1, linked: 1, failed: [] })
  })

  it('BOM, CRLF, comentário YAML e chaves a mais ficam byte a byte', async () => {
    const text = (id: string) => ('\uFEFF' + comment('ana # quem', `${id}cor:   azul\n# fim\n`)).replace(/\n/g, '\r\n')
    put('_comments/a.md', text(''))
    expect(await link(true)).toEqual({ found: 1, linked: 1, failed: [] })
    expect(read('_comments/a.md')).toBe(text(ID))
  })

  it('fora de `_comments/`, escondido ou que não é comentário: não entra', async () => {
    put('.viewerignore', '_comments/Segredo/\n')
    put('Notas/Recado.md', comment('ana'))
    put('_comments/Segredo/a.md', comment('ana'))
    put('_comments/nota.md', '---\nauthor: ana\n---\nOi.\n')
    expect(await link(true)).toEqual({ found: 0, linked: 0, failed: [] })
  })

  it('o arquivo ganha o id de uma conta que existe entre a varredura e a gravação: fica como está', async () => {
    put('_comments/a.md', comment('ana', `author_id: "${GONE}"\n`))
    const taken = comment('ana', `author_id: "${BIA}"\n`)
    const readFile = fsp.readFile as (...a: unknown[]) => Promise<unknown>
    const spy = vi.spyOn(fsp, 'readFile').mockImplementationOnce((async (...a: unknown[]) => {
      put('_comments/a.md', taken)
      return readFile(...a)
    }) as typeof fsp.readFile)
    expect(await link(true)).toEqual({ found: 1, linked: 0, failed: ['_comments/a'] })
    expect(spy).toHaveBeenCalled()
    expect(read('_comments/a.md')).toBe(taken)
  })

  it('uma junção dentro de `_comments/` não é seguida', async () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'x.md'), comment('ana'))
    put('_comments/a.md', comment('ana'))
    fs.symlinkSync(outside, abs('_comments/atalho'), 'junction')
    expect(await link(true)).toEqual({ found: 1, linked: 1, failed: [] })
    expect(fs.readFileSync(path.join(outside, 'x.md'), 'utf8')).toBe(comment('ana'))
  })

  it('o que não dá para regravar entra em `failed`, fica como estava, e os outros seguem', async () => {
    const latin = Buffer.from(comment('ana').replace('Oi.', 'Ol\u00e1.'), 'latin1')
    put('_comments/a.md', '')
    fs.writeFileSync(abs('_comments/a.md'), latin)
    const anchor = comment('ana', `author_id: &x ${GONE}\noutra: *x\n`)
    put('_comments/b.md', anchor)
    put('_comments/c.md', comment('ana'))
    expect(await link(true)).toEqual({ found: 3, linked: 1, failed: ['_comments/a', '_comments/b'] })
    expect(fs.readFileSync(abs('_comments/a.md')).equals(latin)).toBe(true)
    expect(read('_comments/b.md')).toBe(anchor)
    expect(read('_comments/c.md')).toBe(comment('ana', ID))
  })
})
