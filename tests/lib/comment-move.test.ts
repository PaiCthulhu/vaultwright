// Os comentários cuja nota saiu do lugar: a contagem, a mudança à mão e a que segue o histórico.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { VaultConfig } from '@/types'
import { buildVault } from '@/builder/pipeline'
import { commentTargets, followMovedNotes, lostComments, moveComments } from '@/lib/comment-move'
import { listDeleted } from '@/lib/history-api'
import { closeHistory } from '@/lib/history-store'
import { sweepVault } from '@/lib/history-sweep'

let root: string
let vault: VaultConfig
const abs = (rel: string) => path.join(vault.path, ...rel.split('/'))
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true })
  fs.writeFileSync(abs(rel), text)
}
const read = (rel: string) => fs.readFileSync(abs(rel), 'utf8')
const move = (from: string, to: string) => {
  fs.mkdirSync(path.dirname(abs(to)), { recursive: true })
  fs.renameSync(abs(from), abs(to))
}
const comment = (parent: string, body = 'Oi.') =>
  `---\nnote_type: comment\nparent: "[[${parent}]]"\nauthor: "ana"\nauthor_id: "11111111-1111-4111-8111-111111111111"\ncreated_at: 2026-12-01T10:00:00-03:00\n---\n${body}\n`
const NOTE = '---\nstatus: ok\n---\nCorpo.\n'
const FIRST = '_comments/Notas/Minha/2026-12-01 100000 ana-aaaa.md'
const REPLY = '_comments/Notas/Minha/2026-12-01 110000 bia-bbbb.md'
const sweep = () => sweepVault(vault, () => Date.now() + 10_000)
const counts = async () => Array.from((await lostComments(vault)).values(), g => [g.path, g.count, g.principals.length])

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'comment-move-'))
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  vault = { slug: 'v', name: 'V', path: path.join(root, 'vault'), comments: true } as VaultConfig
  put('Notas/Minha.md', NOTE)
  put('Notas/Outra.md', NOTE.replace('ok', 'outra'))
  put('Lisa.md', 'Sem propriedades.\n')
  put(FIRST, comment('Notas/Minha'))
  put(REPLY, comment(FIRST.slice(0, -3), 'Resposta.'))
})
afterEach(() => {
  closeHistory()
  vi.restoreAllMocks()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('lostComments', () => {
  it('nenhum enquanto a nota existe; sem ela, conta o principal e a resposta', async () => {
    expect(await counts()).toEqual([])
    fs.unlinkSync(abs('Notas/Minha.md'))
    expect(await counts()).toEqual([['Notas/Minha', 2, 1]])
  })

  it('a nota escondida, o ciclo e a resposta sem principal ficam de fora', async () => {
    put('.viewerignore', 'Segredo/\n')
    put('_comments/s.md', comment('Segredo/Nota'))
    put('_comments/a.md', comment('_comments/b'))
    put('_comments/b.md', comment('_comments/a'))
    fs.unlinkSync(abs('Notas/Minha.md'))
    fs.unlinkSync(abs(FIRST))
    expect(await counts()).toEqual([])
  })
})

describe('followMovedNotes', () => {
  it('a nota mudou de caminho: só o `parent` do principal muda, e uma segunda vez não faz nada', async () => {
    await sweep()
    move('Notas/Minha.md', 'Arquivo/Nova.md')
    expect(await followMovedNotes(vault)).toEqual([]) // o histórico ainda não viu
    await sweep()
    const reply = read(REPLY)
    expect(await followMovedNotes(vault)).toEqual(['Arquivo/Nova'])
    expect(read(FIRST)).toBe(comment('Arquivo/Nova'))
    expect(read(REPLY)).toBe(reply)
    expect(await followMovedNotes(vault)).toEqual([])
  })

  it('duas mudanças seguidas levam ao último caminho', async () => {
    await sweep()
    move('Notas/Minha.md', 'B.md')
    await sweep()
    move('B.md', 'C.md')
    await sweep()
    expect(await followMovedNotes(vault)).toEqual(['C'])
  })

  it('apagada, ou com os comentários desligados: nada muda', async () => {
    await sweep()
    move('Notas/Minha.md', 'Nova.md')
    await sweep()
    expect(await followMovedNotes({ ...vault, comments: false })).toEqual([])
    fs.unlinkSync(abs('Nova.md'))
    await sweep()
    expect(await followMovedNotes(vault)).toEqual([])
    expect(read(FIRST)).toBe(comment('Notas/Minha'))
  })

  it('o caminho antigo foi ocupado por outra nota: os comentários são dela', async () => {
    await sweep()
    move('Notas/Minha.md', 'Nova.md')
    await sweep()
    put('Notas/Minha.md', NOTE.replace('ok', 'nova'))
    expect(await followMovedNotes(vault)).toEqual([])
  })
})

describe('moveComments', () => {
  beforeEach(async () => {
    await buildVault(vault, { dataRoot: path.join(root, 'data') })
    fs.unlinkSync(abs('Notas/Minha.md'))
  })

  it('leva a conversa, com CRLF e chaves a mais preservados', async () => {
    put(FIRST, comment('Notas/Minha').replace('author:', 'cor: azul\nauthor:').replace(/\n/g, '\r\n'))
    expect(await moveComments(vault, { from: 'Notas/Minha', to: 'Notas/Outra' })).toEqual({ to: 'Notas/Outra', moved: 1, left: 0 })
    expect(read(FIRST)).toBe(comment('Notas/Outra').replace('author:', 'cor: azul\nauthor:').replace(/\n/g, '\r\n'))
    expect(await counts()).toEqual([])
  })

  it.each([
    ['Notas/Minha', 'Lisa', 400],
    ['Notas/Minha', 'Notas/Não Há', 404],
    ['Notas/Minha', '../fora', 400],
    ['Notas/Minha', FIRST.slice(0, -3), 404],
    ['Notas/Outra', 'Notas/Outra', 404],
  ])('recusa de %s para %s: %i', async (from, to, status) => {
    await expect(moveComments(vault, { from, to })).rejects.toMatchObject({ status })
    expect(read(FIRST)).toBe(comment('Notas/Minha'))
  })

  it('os destinos: só as que aceitam comentários, sem ligar para acento e caixa', async () => {
    expect((await commentTargets(vault, 'óutra')).map(n => n.path)).toEqual(['Notas/Outra'])
    expect(await commentTargets(vault, 'lisa')).toEqual([])
  })
})

describe('listDeleted', () => {
  it('conta na nota apagada; a que o histórico não tem vem à parte', async () => {
    await sweep()
    fs.unlinkSync(abs('Notas/Minha.md'))
    await sweep()
    put('_comments/x.md', comment('Velha/Nota'))
    const res = await listDeleted(vault)
    expect(res.notes).toMatchObject([{ path: 'Notas/Minha', comments: 2 }])
    expect(res.lost).toEqual([{ path: 'Velha/Nota', title: 'Nota', comments: 1 }])
    const off = await listDeleted({ ...vault, comments: false })
    expect(off.lost).toBeUndefined()
    expect(off.notes[0]).not.toHaveProperty('comments')
  })
})
