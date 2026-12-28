import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawn } from 'child_process'
import { createHash, randomBytes } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { setImmediate as tick } from 'timers/promises'
import { deflateSync } from 'zlib'
import Database from 'better-sqlite3'
import {
  HistoryUnavailable,
  closeHistory,
  historyFile,
  readHistory,
  withHistory,
  type HistoryDb,
  type HistoryVersion,
  type OperationFile,
} from '@/lib/history-store'
import { breakPages } from './history-corrupt'
import { patientHistory } from './history-patient'

const NOTE = 'Notes/My Note'
const EXT = { source: 'external' } as const
const APP = { source: 'app', username: 'ana' } as const
const [ANA, BIA] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
const STAT = { mtimeMs: 1700000000000.123, ctimeMs: 1700000000001.5, size: 7 }
const b = (s: string) => Buffer.from(s, 'utf8')
const sha = (s: string) => createHash('sha256').update(b(s)).digest('hex')

let root: string
let vault: string
const dir = () => path.join(vault, '.vaultwright')
const write = <T>(fn: (h: HistoryDb) => T): T => withHistory(vault, fn)
// Do mais velho para o mais novo.
const all = (p = NOTE): HistoryVersion[] => write(h => h.versions(p, { limit: 1000 })).versions.reverse()
const texts = (p = NOTE) => write(h => all(p).map(v => (v.hash === null ? null : h.content(v.hash).toString('utf8'))))
// Uma consulta direta no arquivo, com o store fechado.
function sql<T>(query: string): T[] {
  closeHistory()
  const db = new Database(historyFile(vault), { readonly: true })
  try {
    return db.prepare(query).all() as T[]
  } finally {
    db.close()
  }
}
function unavailable(fn: () => unknown): HistoryUnavailable {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(HistoryUnavailable)
    // A mensagem vai para o log: sem caminho da máquina.
    expect((e as Error).message).not.toContain(root)
    return e as HistoryUnavailable
  }
  throw new Error('esperava HistoryUnavailable')
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'history-store-'))
  vault = path.join(root, 'vault')
  fs.mkdirSync(vault)
})

afterEach(() => {
  vi.useRealTimers()
  closeHistory()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('conteúdo que se corrompeu', () => {
  const freePages = () => sql<{ freelist_count: number }>('PRAGMA freelist_count')[0].freelist_count

  it('cancelIntent fecha a intenção, e o resto da transação vale', () => {
    const big = randomBytes(40_000)
    const id = write(h => h.openIntent('Notes/Big', b('a'), big, APP))
    breakPages(vault, big)
    const free = freePages()
    write(h => {
      h.cancelIntent(id)
      h.record(NOTE, b('b'), EXT)
    })
    expect(sql('SELECT id FROM intents')).toEqual([])
    expect(texts()).toEqual(['b'])
    // O conteúdo fica inteiro onde estava: nenhuma página dele foi solta para outro usar.
    expect(sql('SELECT hash FROM blobs')).toHaveLength(3)
    expect(freePages()).toBe(free)
  })

  it('cancelamento desfeito com a transação: a intenção e o conteúdo dela ficam', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    expect(() => write(h => {
      h.cancelIntent(id)
      throw new Error('desfaz')
    })).toThrow('desfaz')
    write(h => h.confirmIntent(id))
    expect(texts()).toEqual(['a', 'b'])
  })

  it('com o banco preso por outro logo depois do commit, o conteúdo sem dono fica, sem erro nem espera', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    const other = new Database(historyFile(vault), { timeout: 0 })
    const exec = Database.prototype.pragma
    // O outro processo pega a trava entre o commit e a limpeza.
    const spy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, source, options) {
      if (source === 'busy_timeout = 0') other.exec('BEGIN IMMEDIATE')
      return exec.call(this, source, options)
    })
    const start = performance.now()
    write(h => h.cancelIntent(id))
    expect(performance.now() - start).toBeLessThan(2000)
    spy.mockRestore()
    other.exec('ROLLBACK')
    other.close()
    expect(sql('SELECT id FROM intents')).toEqual([])
    expect(sql('SELECT hash FROM blobs')).toHaveLength(2)
    expect(sql('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
  })

  it('dropStaleIntents fecha a corrompida e as outras', () => {
    const big = randomBytes(40_000)
    write(h => {
      h.openIntent('Notes/Big', b('a'), big, APP)
      h.openIntent(NOTE, b('a'), b('b'), APP)
    })
    breakPages(vault, big)
    write(h => h.dropStaleIntents(Date.now() + 1000))
    expect(sql('SELECT id FROM intents')).toEqual([])
  })
})

it('openIntents: só as abertas daquela operação, com o caminho de hoje', () => {
  const op = (operationId: string) => ({ source: 'operation', operationId }) as const
  const ids = write(h => [
    h.openIntent('A', b('a'), b('a1'), op('x')),
    h.openIntent('B', b('b'), b('b1'), op('x')),
    h.openIntent('C', b('c'), b('c1'), op('y')),
    h.openIntent('D', b('d'), b('d1'), APP),
  ])
  write(h => {
    h.confirmIntent(ids[1])
    h.rename('A', 'A2')
  })
  expect(write(h => h.openIntents('x'))).toEqual(['A2'])
  expect(write(h => h.openIntents('z'))).toEqual([])
})

describe('record e content', () => {
  it('bytes iguais aos da última versão: null e nenhuma versão nova', () => {
    const first = write(h => h.record(NOTE, b('a'), { source: 'baseline' }, 1000))
    expect(first).toMatchObject({ path: NOTE, at: 1000, source: 'baseline', username: null, operationId: null })
    expect(write(h => h.record(NOTE, b('a'), EXT))).toBeNull()
    expect(all()).toEqual([first])
  })

  it('bytes diferentes: outra versão, inclusive ao voltar a um conteúdo antigo', () => {
    for (const s of ['a', 'b', 'a']) write(h => h.record(NOTE, b(s), EXT))
    expect(texts()).toEqual(['a', 'b', 'a'])
  })

  it.each([
    ['BOM e CRLF', Buffer.from('\uFEFF---\r\na: 1\r\n---\r\n', 'utf8')],
    ['0 byte', Buffer.alloc(0)],
    ['só o BOM', Buffer.from([0xef, 0xbb, 0xbf])],
    ['fora de UTF-8', Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3])],
  ])('devolve os bytes exatos: %s', (_name, bytes) => {
    const v = write(h => h.record(NOTE, bytes, EXT))!
    closeHistory()
    expect(readHistory(vault, h => h.content(v.hash!))!.equals(bytes)).toBe(true)
  })

  it('conteúdo igual em notas diferentes é um blob só', () => {
    write(h => h.record('A', b('igual'), EXT))
    write(h => h.record('B', b('igual'), EXT))
    expect(sql('SELECT hash FROM blobs')).toHaveLength(1)
  })

  it('nomes como __proto__ e constructor são notas comuns', () => {
    for (const p of ['__proto__', 'constructor']) write(h => h.record(p, b(p), EXT))
    expect(write(h => h.live()).map(n => n.path).sort()).toEqual(['__proto__', 'constructor'])
  })

  it('erro ao conferir um conteúdo já guardado sai como veio; só o estragado se regrava', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    closeHistory()
    const prepare = Database.prototype.prepare
    const spy = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, q: string) {
      const statement = prepare.call(this, q)
      if (q === 'SELECT data FROM blobs WHERE hash = ?') {
        statement.get = () => { throw Object.assign(new Error(root), { code: 'SQLITE_IOERR_READ' }) }
      }
      return statement
    } as never)
    try {
      expect(unavailable(() => write(h => h.openIntent(NOTE, b('a'), b('b'), APP))).message).toContain('SQLITE_IOERR_READ')
    } finally {
      spy.mockRestore()
      closeHistory()
    }
    expect(texts()).toEqual(['a'])
  })

  it('content de um hash que não existe: HistoryUnavailable', () => {
    unavailable(() => write(h => h.content('nada')))
  })
})

describe('intenções', () => {
  it('confirmada: a última versão tem a origem e o usuário, e o estado de antes entrou como external', () => {
    write(h => h.record(NOTE, b('velho'), { source: 'baseline' }))
    const id = write(h => h.openIntent(NOTE, b('mudou por fora'), b('novo'), { ...APP, operationId: 'op-1' }))
    expect(texts()).toEqual(['velho', 'mudou por fora'])
    write(h => h.confirmIntent(id))
    expect(texts()).toEqual(['velho', 'mudou por fora', 'novo'])
    expect(all().map(v => v.source)).toEqual(['baseline', 'external', 'app'])
    expect(all()[2]).toMatchObject({ username: 'ana', operationId: 'op-1' })
  })

  it('o estado de antes já guardado não se repete', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    write(h => h.confirmIntent(h.openIntent(NOTE, b('a'), b('b'), APP)))
    expect(texts()).toEqual(['a', 'b'])
  })

  it.each(['external', 'baseline'] as const)('a varredura (%s) vê a nota antes da confirmação: sai com a origem da intenção, uma vez só', source => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    expect(write(h => h.record(NOTE, b('b'), { source }))).toMatchObject(APP)
    write(h => h.confirmIntent(id))
    expect(all().map(v => v.source)).toEqual(['external', 'app'])
  })

  it('já fechada pela varredura, confirmar depois de outra edição não traz o conteúdo de volta', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    write(h => h.record(NOTE, b('b'), EXT))
    write(h => h.record(NOTE, b('c'), EXT))
    write(h => h.confirmIntent(id))
    expect(texts()).toEqual(['a', 'b', 'c'])
  })

  it('o número de uma intenção fechada não volta a ser usado', () => {
    const closed = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    write(h => h.cancelIntent(closed))
    const open = write(h => h.openIntent(NOTE, b('a'), b('c'), APP))
    expect(open).not.toBe(closed)
    write(h => h.confirmIntent(closed))
    expect(texts()).toEqual(['a'])
  })

  it('o processo caiu depois de gravar: a escrita seguinte guarda o estado de antes com a origem da intenção', () => {
    write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    write(h => h.openIntent(NOTE, b('b'), b('c'), { source: 'app', username: 'bia' }))
    expect(all().map(v => v.username)).toEqual([null, 'ana'])
  })

  it('só vale para o mesmo caminho e o mesmo hash', () => {
    write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    expect(write(h => h.record('Outra', b('b'), EXT))).toMatchObject({ source: 'external', username: null })
    expect(write(h => h.record(NOTE, b('c'), EXT))).toMatchObject({ source: 'external', username: null })
  })

  it('confirmada depois de outra versão: guarda o conteúdo e a varredura relê a nota', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    write(h => {
      h.record(NOTE, b('c'), EXT)
      h.setStat(NOTE, STAT)
      h.confirmIntent(id)
    })
    expect(texts()).toEqual(['a', 'c', 'b'])
    // Sem stat, a varredura lê o arquivo de novo e o estado do disco volta a ser o último.
    expect(write(h => h.live())[0].stat).toBeNull()
  })

  it('cancelada: o mesmo hash por fora sai external, e o conteúdo não gravado não fica no banco', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    write(h => h.cancelIntent(id))
    expect(sql('SELECT hash FROM blobs')).toHaveLength(1)
    expect(write(h => h.record(NOTE, b('b'), EXT))).toMatchObject({ source: 'external', username: null })
  })

  it('cancelar não tira o conteúdo que uma versão ou outra intenção usa', () => {
    write(h => h.record('Outra', b('b'), EXT))
    const one = write(h => h.openIntent(NOTE, b('a'), b('b'), APP))
    const two = write(h => h.openIntent('Terceira', null, b('d'), APP))
    const three = write(h => h.openIntent('Quarta', null, b('d'), APP))
    write(h => h.cancelIntent(one))
    write(h => h.cancelIntent(two))
    write(h => h.confirmIntent(three))
    expect(texts('Outra')).toEqual(['b'])
    expect(texts('Quarta')).toEqual(['d'])
  })

  it('dropStaleIntents descarta só as abertas antes do instante dado', () => {
    vi.useFakeTimers({ now: 1000, toFake: ['Date'] })
    write(h => h.openIntent('Velha', null, b('v'), APP))
    vi.setSystemTime(2000)
    write(h => h.openIntent('Nova', null, b('n'), APP))
    write(h => h.dropStaleIntents(2000))
    expect(write(h => h.record('Velha', b('v'), EXT))).toMatchObject({ source: 'external' })
    expect(write(h => h.record('Nova', b('n'), EXT))).toMatchObject({ source: 'app' })
  })

  it('sem estado de antes: a nota que o histórico dava como viva ganha a marca de apagada', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    write(h => h.confirmIntent(h.openIntent(NOTE, null, b('a'), { source: 'restore', username: 'ana' })))
    expect(texts()).toEqual(['a', null, 'a'])
    expect(all()[2].source).toBe('restore')
  })
})

describe('apagar e renomear', () => {
  it('markDeleted leva a nota de live() para deleted(), e gravar no mesmo caminho a traz de volta', () => {
    const v = write(h => h.record(NOTE, b('a'), EXT))!
    write(h => h.markDeleted(NOTE, 5000))
    expect(write(h => h.live())).toEqual([])
    expect(write(h => h.deleted())).toEqual([{ path: NOTE, at: 5000, versionId: v.id }])
    expect(write(h => h.last(NOTE))).toMatchObject({ hash: null, source: 'external' })

    expect(write(h => h.record(NOTE, b('a'), EXT))).toMatchObject({ noteId: v.noteId })
    expect(write(h => h.deleted())).toEqual([])
    expect(write(h => h.live())).toHaveLength(1)
  })

  it('markDeleted repetido, ou de nota sem histórico, não faz nada', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    write(h => h.markDeleted(NOTE))
    write(h => h.markDeleted(NOTE))
    write(h => h.markDeleted('Nunca vista'))
    expect(all()).toHaveLength(2)
    expect(write(h => h.last('Nunca vista'))).toBeNull()
  })

  it('rename mantém a nota, e as versões antigas ficam com o caminho da época', () => {
    const v = write(h => h.record(NOTE, b('a'), EXT))!
    expect(write(h => h.rename(NOTE, 'Notes/Outro', 9000))).toBe(true)
    expect(all('Notes/Outro')).toEqual([v, { ...v, id: expect.any(Number), path: 'Notes/Outro', at: 9000 }])
    expect(write(h => h.last(NOTE))).toBeNull()
    // O caminho antigo ficou livre: uma nota nova nele tem histórico próprio.
    expect(write(h => h.record(NOTE, b('x'), EXT))!.noteId).not.toBe(v.noteId)
  })

  it('rename leva as intenções abertas: a confirmação e a varredura caem no caminho novo', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    const [confirmed] = write(h => [h.openIntent(NOTE, b('a'), b('b'), APP), h.openIntent(NOTE, b('a'), b('c'), APP)])
    write(h => h.rename(NOTE, 'Notes/Outro'))
    write(h => h.confirmIntent(confirmed))
    write(h => h.record('Notes/Outro', b('c'), EXT))
    expect(all('Notes/Outro').map(v => v.source)).toEqual(['external', 'external', 'app', 'app'])
    expect(write(h => h.last(NOTE))).toBeNull()
  })

  it('rename recusado não leva as intenções', () => {
    for (const p of ['A', 'B']) write(h => h.record(p, b(p), EXT))
    const id = write(h => h.openIntent('A', b('A'), b('x'), APP))
    expect(write(h => h.rename('A', 'B'))).toBe(false)
    write(h => h.confirmIntent(id))
    expect([texts('A'), texts('B')]).toEqual([['A', 'x'], ['B']])
  })

  it('rename só da caixa', () => {
    write(h => h.record('Nota', b('a'), EXT))
    expect(write(h => h.rename('Nota', 'nota'))).toBe(true)
    expect(all('nota').map(v => v.path)).toEqual(['Nota', 'nota'])
  })

  it('rename devolve false e não muda nada: destino com histórico (apagado inclusive), origem apagada ou sem histórico', () => {
    for (const p of ['A', 'B', 'C']) write(h => h.record(p, b(p), EXT))
    write(h => h.markDeleted('C'))
    for (const [from, to] of [['A', 'B'], ['A', 'C'], ['C', 'D'], ['Nada', 'D']]) {
      expect(write(h => h.rename(from, to))).toBe(false)
    }
    expect([all('A'), all('B'), all('C'), all('D')].map(v => v.length)).toEqual([1, 1, 2, 0])
  })
})

describe('leituras', () => {
  it('versions pagina da mais nova para a mais velha', () => {
    for (let i = 1; i <= 5; i++) write(h => h.record(NOTE, b(`${i}`), EXT, i))
    write(h => h.record('Outra', b('x'), EXT))
    const pages: number[][] = []
    let before: number | undefined
    for (;;) {
      const page = readHistory(vault, h => h.versions(NOTE, { limit: 2, before }))!
      pages.push(page.versions.map(v => v.at))
      if (page.next === null) break
      before = page.next
    }
    expect(pages).toEqual([[5, 4], [3, 2], [1]])
  })

  it('versions: a última página cheia já vem com next null; nota sem histórico é lista vazia', () => {
    for (const s of ['a', 'b']) write(h => h.record(NOTE, b(s), EXT))
    expect(write(h => h.versions(NOTE, { limit: 2 })).next).toBeNull()
    expect(write(h => h.versions('Nada', { limit: 2 }))).toEqual({ versions: [], next: null })
  })

  it('version e previous andam só dentro da nota', () => {
    const one = write(h => h.record(NOTE, b('1'), EXT))!
    write(h => h.record('Outra', b('x'), EXT))
    const two = write(h => h.record(NOTE, b('2'), EXT))!
    expect(write(h => h.version(two.id))).toEqual(two)
    expect(write(h => h.previous(two))).toEqual(one)
    expect(write(h => h.previous(one))).toBeNull()
    expect(write(h => h.version(9999))).toBeNull()
  })

  it('live traz o stat gravado por setStat, exato, e uma versão nova o apaga', () => {
    const v = write(h => h.record(NOTE, b('a'), EXT))!
    expect(write(h => h.live())).toEqual([{ noteId: v.noteId, path: NOTE, hash: v.hash, stat: null }])
    write(h => h.setStat(NOTE, STAT))
    expect(write(h => h.live())[0].stat).toEqual(STAT)
    write(h => h.record(NOTE, b('b'), EXT))
    expect(write(h => h.live())[0].stat).toBeNull()
  })
})

describe('arquivo', () => {
  it('readHistory sem banco devolve null e não cria nada', () => {
    const fn = vi.fn()
    expect(readHistory(vault, fn)).toBeNull()
    expect(readHistory(path.join(root, 'nao-existe'), fn)).toBeNull()
    fs.mkdirSync(dir())
    expect(readHistory(vault, fn)).toBeNull()
    expect(fn).not.toHaveBeenCalled()
    expect(fs.readdirSync(dir())).toEqual([])
    expect(fs.readdirSync(root)).toEqual(['vault'])
  })

  it('readHistory num banco ainda vazio (criação pela metade) devolve null; a escrita o completa', () => {
    fs.mkdirSync(dir())
    fs.writeFileSync(historyFile(vault), '')
    expect(readHistory(vault, h => h.live())).toBeNull()
    write(h => h.record(NOTE, b('a'), EXT))
    expect(readHistory(vault, h => h.live())).toHaveLength(1)
  })

  it('readHistory não grava', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    unavailable(() => readHistory(vault, h => h.record(NOTE, b('b'), EXT)))
    expect(all()).toHaveLength(1)
  })

  it('um vault cuja pasta não existe não é criado', () => {
    unavailable(() => withHistory(path.join(root, 'nao-existe'), h => h.live()))
    expect(fs.readdirSync(root)).toEqual(['vault'])
  })

  it.each([
    ['criado', null, 'history*.db*\n.gitignore\n'],
    ['ganha a linha que falta', 'outra\n', 'outra\nhistory*.db*\n'],
    ['sem quebra no fim', 'outra', 'outra\nhistory*.db*\n'],
    ['CRLF', 'outra\r\n', 'outra\r\nhistory*.db*\r\n'],
    ['linha parecida não conta', '#history*.db*\n', '#history*.db*\nhistory*.db*\n'],
    ['já tem a linha', 'history*.db*\r\noutra', 'history*.db*\r\noutra'],
    ['de antes, só com a linha antiga', 'history.db*\n.gitignore\n!minha\n', 'history.db*\n.gitignore\n!minha\nhistory*.db*\n'],
  ])('.gitignore: %s', (_name, before, after) => {
    const file = path.join(dir(), '.gitignore')
    if (before !== null) {
      fs.mkdirSync(dir())
      fs.writeFileSync(file, before)
    }
    write(h => h.live())
    expect(fs.readFileSync(file, 'utf8')).toBe(after)
  })

  it('.gitignore só para leitura, sem a linha nova: avisa uma vez, e o banco abre', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = path.join(dir(), '.gitignore')
    fs.mkdirSync(dir())
    fs.writeFileSync(file, 'history.db*\n')
    fs.chmodSync(file, 0o444)
    try {
      write(h => h.record(NOTE, b('a'), EXT))
      closeHistory()
      write(h => h.record(NOTE, b('b'), EXT))
      expect(all()).toHaveLength(2)
      expect(fs.readFileSync(file, 'utf8')).toBe('history.db*\n')
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/^\[history\] .*\.gitignore.*E(PERM|ACCES)$/)]])
    } finally {
      fs.chmodSync(file, 0o666)
      warn.mockRestore()
    }
  })

  it('.gitignore só para leitura, que nem o banco ignora: o banco não abre', () => {
    const file = path.join(dir(), '.gitignore')
    fs.mkdirSync(dir())
    fs.writeFileSync(file, 'outra coisa\n')
    fs.chmodSync(file, 0o444)
    try {
      unavailable(() => write(h => h.live()))
      expect(fs.existsSync(historyFile(vault))).toBe(false)
    } finally {
      fs.chmodSync(file, 0o666)
    }
  })

  it('.gitignore que não se cria: o banco não abre', () => {
    const create = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    })
    try {
      unavailable(() => write(h => h.live()))
    } finally {
      create.mockRestore()
    }
    expect(fs.existsSync(historyFile(vault))).toBe(false)
  })

  it('.gitignore: a linha volta também num banco que já existe', () => {
    write(h => h.live())
    closeHistory()
    const file = path.join(dir(), '.gitignore')
    fs.unlinkSync(file)
    write(h => h.live())
    expect(fs.readFileSync(file, 'utf8')).toBe('history*.db*\n.gitignore\n')
  })

  it('.gitignore como link para fora do vault: recusado, sem criar o banco', () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    fs.mkdirSync(dir())
    // Junction de pasta: um link de arquivo pede privilégio no Windows.
    fs.symlinkSync(outside, path.join(dir(), '.gitignore'), 'junction')
    expect(unavailable(() => write(h => h.live())).message).toContain('o caminho sai do vault')
    expect(fs.readdirSync(outside)).toEqual([])
    expect(fs.readdirSync(dir())).toEqual(['.gitignore'])
  })

  it('.vaultwright como link para fora do vault, ou para a raiz dele: recusado e nada criado', () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    for (const target of [outside, vault]) {
      fs.symlinkSync(target, dir(), 'junction')
      unavailable(() => write(h => h.live()))
      unavailable(() => readHistory(vault, h => h.live()))
      fs.unlinkSync(dir())
    }
    expect(fs.readdirSync(outside)).toEqual([])
    expect(fs.readdirSync(vault)).toEqual([])
  })

  it('history.db como link para fora: recusado', () => {
    const outside = path.join(root, 'fora')
    fs.mkdirSync(outside)
    fs.mkdirSync(dir())
    // Junction de pasta: um link de arquivo pede privilégio no Windows.
    fs.symlinkSync(outside, historyFile(vault), 'junction')
    unavailable(() => write(h => h.live()))
    unavailable(() => readHistory(vault, h => h.live()))
    // Link que não resolve: o SQLite criaria o arquivo no destino.
    fs.rmdirSync(outside)
    unavailable(() => write(h => h.live()))
    expect(fs.readdirSync(root)).toEqual(['vault'])
  })

  it.each(['oi', 'texto qualquer\n'.repeat(500)])('arquivo corrompido: HistoryUnavailable, e o arquivo fica como estava', text => {
    fs.mkdirSync(dir())
    fs.writeFileSync(historyFile(vault), text)
    expect(unavailable(() => write(h => h.live())).cause).toBeDefined()
    unavailable(() => readHistory(vault, h => h.live()))
    expect(fs.readFileSync(historyFile(vault), 'utf8')).toBe(text)
  })

  it('banco de versão desconhecida, ou de outro programa: HistoryUnavailable e nada muda', () => {
    fs.mkdirSync(dir())
    for (const setup of ['PRAGMA user_version = 99', 'PRAGMA user_version = 0; CREATE TABLE outra (x)']) {
      const db = new Database(historyFile(vault))
      db.exec(setup)
      db.close()
      const bytes = fs.readFileSync(historyFile(vault))
      unavailable(() => write(h => h.live()))
      unavailable(() => readHistory(vault, h => h.live()))
      expect(fs.readFileSync(historyFile(vault)).equals(bytes)).toBe(true)
    }
  })

  it('o erro de quem chama sai como veio e desfaz o que a chamada gravou', () => {
    const mine = new Error('meu')
    expect(() => write(h => {
      h.record(NOTE, b('a'), EXT)
      throw mine
    })).toThrow(mine)
    expect(all()).toEqual([])
  })

  it('um erro pego dentro da chamada não desfaz as outras gravações', () => {
    write(h => {
      h.record('A', b('a'), EXT)
      unavailable(() => h.record('B', undefined as unknown as Buffer, EXT))
      h.record('C', b('c'), EXT)
    })
    expect(write(h => h.live()).map(n => n.path)).toEqual(['A', 'C'])
  })

})

describe('conexão', () => {
  it('sem WAL, busy_timeout de 5 s', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    const [[, entry]] = connections()
    expect(entry.db.pragma('journal_mode', { simple: true })).toBe('delete')
    expect(entry.db.pragma('busy_timeout', { simple: true })).toBe(5000)
  })

  it.each(['aberta', 'fechada'])('leitura sem espera, com a conexão %s: não espera a trava, e as outras seguem esperando', how => {
    write(h => h.record(NOTE, b('a'), EXT))
    closeHistory()
    if (how === 'aberta') readHistory(vault, h => h.live())
    const other = new Database(historyFile(vault))
    other.exec('BEGIN EXCLUSIVE')
    const start = performance.now()
    unavailable(() => readHistory(vault, h => h.live(), { wait: false }))
    expect(performance.now() - start).toBeLessThan(1000)
    other.close()

    // Uma leitura comum dentro dela, na mesma conexão, também não espera; depois, tudo como antes.
    const timeout = () => connections().find(([k]) => String(k).startsWith('read:'))![1].db.pragma('busy_timeout', { simple: true })
    for (const inner of [undefined, { wait: false }]) {
      readHistory(vault, () => {
        readHistory(vault, () => expect(timeout()).toBe(0), inner)
        expect(timeout()).toBe(0)
      }, { wait: false })
    }
    expect(timeout()).toBe(5000)
    expect(() => readHistory(vault, () => { throw new Error('meu') }, { wait: false })).toThrow('meu')
    expect(timeout()).toBe(5000)
    expect(readHistory(vault, h => h.live().length, { wait: false })).toBe(1)
  })

  it('depois de closeHistory a pasta só tem o banco e o .gitignore', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    readHistory(vault, h => h.live())
    closeHistory(vault)
    expect(connections()).toEqual([])
    expect(fs.readdirSync(dir()).sort()).toEqual(['.gitignore', 'history.db'])
  })

  it('fecha 5 s depois do último uso, sem segurar o processo', () => {
    vi.useFakeTimers()
    write(h => h.live())
    const [[, { db, timer }]] = connections()
    expect((timer as NodeJS.Timeout).hasRef()).toBe(false)
    vi.advanceTimersByTime(4999)
    write(h => h.live())
    vi.advanceTimersByTime(4999)
    expect(db.open).toBe(true)
    vi.advanceTimersByTime(1)
    expect(db.open).toBe(false)
    expect(connections()).toEqual([])
  })

  it('closeHistory dentro de uma chamada só fecha quando ela termina, e nada se perde', () => {
    write(h => {
      h.record(NOTE, b('a'), EXT)
      closeHistory(vault)
      h.record(NOTE, b('b'), EXT)
    })
    expect(connections()).toEqual([])
    expect(texts()).toEqual(['a', 'b'])
  })

  it('o timer de ociosidade não fecha uma conexão que não é a dele, nem uma em uso', () => {
    vi.useFakeTimers()
    write(h => h.live())
    const cache = (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.history')] as Map<string, { db: Database.Database }>
    const [[key, old]] = [...cache]
    // Outra conexão toma o lugar com o timer da primeira ainda de pé.
    cache.delete(key)
    write(h => h.live())
    const current = cache.get(key)!
    write(h => {
      vi.advanceTimersByTime(6000)
      expect(current.db.open).toBe(true)
      expect(cache.get(key)).toBe(current)
      h.record(NOTE, b('a'), EXT)
    })
    expect(old.db.open).toBe(false)
    expect(texts()).toEqual(['a'])
  })

  it('o banco que desfaz a transação inteira: o resto da chamada é recusado, e nada fica pela metade', () => {
    write(h => h.record(NOTE, b('a'), EXT))
    const [[, { db }]] = connections()
    db.pragma(`max_page_count = ${db.pragma('page_count', { simple: true })}`)
    let after: unknown
    unavailable(() => write(h => {
      h.record('Antes', b('x'), EXT)
      expect(unavailable(() => h.record('Grande', randomBytes(200_000), EXT)).message).toContain('SQLITE_FULL')
      expect(db.inTransaction).toBe(false)
      after = unavailable(() => h.record('Depois', b('y'), EXT))
    }))
    expect(after).toBeInstanceOf(HistoryUnavailable)
    // A conexão com erro saiu do cache, e com ela o limite: a próxima chamada grava.
    expect(write(h => h.live()).map(n => n.path)).toEqual([NOTE])
    expect(write(h => h.record('Depois', b('y'), EXT))).not.toBeNull()
  })
})

const op = (operationId: string) => ({ source: 'operation', username: 'ana', operationId }) as const
const FILES: OperationFile[] = ['base', 'types', 'config']
const begin = (id: string, base = 'Bases/A.base') =>
  write(h => h.beginOperation({ id, base, op: { kind: 'delete', key: 'status' }, plan: { kind: 'delete', key: 'status' }, username: 'ana', startedAt: 1000 }))
const putFiles = (id: string, files = FILES) =>
  write(h => {
    for (const f of files) {
      h.putOperationFile(id, f, 'before', `${f}.x`, b(`${f} antes`))
      h.putOperationFile(id, f, 'after', `${f}.x`, b(`${f} depois`))
    }
  })
// Uma nota gravada pela operação, do anúncio à confirmação.
const run = (id: string, note: string, before: string, after: string) =>
  write(h => h.confirmIntent(h.openIntent(note, b(before), b(after), op(id))))
const pairs = (id: string) =>
  write(h => h.operationNotes(id).map(n => [n.path, h.content(n.before).toString(), h.content(n.after).toString()]))
const finish = (id: string, written: string[] = [], opts: { lost?: boolean; at?: number } = {}) =>
  write(h => h.finishOperation(id, 'done', { written, ...opts }))
const isComplete = (id: string) => write(h => h.operation(id))!.complete
const fileText = (id: string, file: OperationFile) =>
  write(h => {
    const f = h.operationFile(id, file)
    const text = (hash: string | null) => (hash === null ? null : h.content(hash).toString())
    return f && { ...f, before: text(f.before), after: text(f.after) }
  })

describe('operações: registro', () => {
  it('guarda o que foi pedido, e registrar de novo não muda nada', () => {
    const started = {
      id: 'op-1', base: 'Bases/A.base', username: 'ana', startedAt: 1000,
      op: JSON.parse('{"kind":"rename","key":"__proto__","__proto__":"x"}') as Record<string, unknown>,
      plan: { kind: 'rename', key: '__proto__', to: 'constructor' },
    }
    write(h => h.beginOperation(started))
    write(h => h.beginOperation({ ...started, base: 'Outra.base', username: 'bia', startedAt: 2000 }))
    const got = write(h => h.operation('op-1'))!
    expect(got).toMatchObject({ ...started, op: { kind: 'rename' }, finishedAt: null, state: 'running', complete: false })
    expect(JSON.stringify(got.op)).toBe(JSON.stringify(started.op))
    expect(write(h => h.operation('nada'))).toBeNull()
  })

  it('termina, e desfeita só muda de estado, para sempre', () => {
    begin('op-1')
    putFiles('op-1')
    run('op-1', NOTE, 'a', 'b')
    finish('op-1', [NOTE], { at: 5000 })
    const done = write(h => h.operation('op-1'))
    expect(done).toMatchObject({ state: 'done', finishedAt: 5000, complete: true })
    write(h => h.finishOperation('op-1', 'undone'))
    finish('op-1', ['Outra'], { at: 9500 })
    expect(write(h => h.operation('op-1'))).toEqual({ ...done, state: 'undone' })
    finish('nada')
    expect(write(h => h.operations())).toHaveLength(1)
  })

  it('operations: da mais nova para a mais velha pela ordem de registro, por base e com limite', () => {
    for (const [id, base] of [['1', 'A.base'], ['2', 'B.base'], ['3', 'A.base'], ['__proto__', 'a.base']]) begin(id, base)
    const ids = (opts?: { base?: string; limit?: number }) => write(h => h.operations(opts)).map(o => o.id)
    expect(ids()).toEqual(['__proto__', '3', '2', '1'])
    expect(ids({ base: 'A.base' })).toEqual(['3', '1'])
    expect(ids({ base: 'A.base', limit: 1 })).toEqual(['3'])
    expect(ids({ limit: 2 })).toEqual(['__proto__', '3'])
  })

  it('readHistory lê tudo e não registra nada', () => {
    begin('op-1')
    putFiles('op-1')
    run('op-1', NOTE, 'a', 'b')
    closeHistory()
    expect(readHistory(vault, h => [h.operations().length, h.operationNotes('op-1').length, h.operationFile('op-1', 'base')?.path]))
      .toEqual([1, 1, 'base.x'])
    unavailable(() => readHistory(vault, h => h.finishOperation('op-1', 'done', { written: [NOTE] })))
    expect(write(h => h.operation('op-1'))!.state).toBe('running')
  })
})

describe('operações: o par de cada nota', () => {
  it('entra pela confirmação, e só com ela', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    expect(pairs('op-1')).toEqual([])
    write(h => h.confirmIntent(id))
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'b']])
    expect(write(h => h.operationNotes('op-1'))[0]).toMatchObject({ noteId: all()[0].noteId, deleted: false })
  })

  it.each(['external', 'baseline'] as const)('entra pela varredura (%s), e a confirmação atrasada não o muda', source => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    write(h => h.record(NOTE, b('b'), { source }))
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'b']])
    write(h => h.record(NOTE, b('c'), EXT))
    write(h => h.confirmIntent(id))
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'b']])
  })

  it('confirmação atrasada, com edição externa no meio: o antes é o da operação', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    write(h => h.record(NOTE, b('c'), EXT))
    write(h => h.confirmIntent(id))
    expect(texts()).toEqual(['a', 'c', 'b'])
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'b']])
  })

  it('segunda gravação na mesma operação: o primeiro antes e o último depois', () => {
    run('op-1', NOTE, 'a', 'b')
    run('op-1', NOTE, 'por fora', 'c')
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'c']])
  })

  it('as duas gravações confirmadas fora de ordem dão o mesmo par', () => {
    const first = write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    write(h => h.record(NOTE, b('por fora'), EXT))
    run('op-1', NOTE, 'por fora', 'c')
    write(h => h.confirmIntent(first))
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'c']])
  })

  it('cancelada, de outra origem ou sem o arquivo de antes: nenhum par', () => {
    write(h => h.cancelIntent(h.openIntent(NOTE, b('a'), b('b'), op('op-1'))))
    write(h => h.confirmIntent(h.openIntent(NOTE, b('a'), b('c'), { ...op('op-1'), source: 'undo' })))
    write(h => h.confirmIntent(h.openIntent('Nova', null, b('d'), op('op-1'))))
    expect(pairs('op-1')).toEqual([])
  })

  it('cada operação tem os seus pares, e a nota __proto__ é uma nota comum', () => {
    run('op-1', '__proto__', 'a', 'b')
    run('op-2', '__proto__', 'b', 'c')
    expect(pairs('op-1')).toEqual([['__proto__', 'a', 'b']])
    expect(pairs('op-2')).toEqual([['__proto__', 'b', 'c']])
  })

  it('nota renomeada e depois apagada: o caminho de hoje e a marca', () => {
    run('op-1', NOTE, 'a', 'b')
    write(h => h.rename(NOTE, 'Notes/Outro'))
    expect(write(h => h.operationNotes('op-1'))).toMatchObject([{ path: 'Notes/Outro', deleted: false }])
    write(h => h.markDeleted('Notes/Outro'))
    expect(write(h => h.operationNotes('op-1'))).toMatchObject([{ path: 'Notes/Outro', deleted: true }])
    expect(pairs('op-1')).toEqual([['Notes/Outro', 'a', 'b']])
  })

  it('renomeada antes da confirmação: o par vai para a mesma nota', () => {
    const id = write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    write(h => h.rename(NOTE, 'Notes/Outro'))
    write(h => h.confirmIntent(id))
    expect(pairs('op-1')).toEqual([['Notes/Outro', 'a', 'b']])
  })

  const isMixed = () => write(h => h.operationNotes('op-1')).map(n => n.mixed)

  it('gravada de novo a partir do que a operação deixou: não é mixed', () => {
    run('op-1', NOTE, 'a', 'b')
    expect(isMixed()).toEqual([false])
    run('op-1', NOTE, 'b', 'c')
    expect(isMixed()).toEqual([false])
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'c']])
  })

  it.each(['confirmação', 'varredura'])('editada por fora entre duas gravações, a segunda pela %s: mixed, e continua assim', how => {
    run('op-1', NOTE, 'a', 'b')
    write(h => {
      const id = h.openIntent(NOTE, b('por fora'), b('c'), op('op-1'))
      if (how === 'confirmação') h.confirmIntent(id)
      else h.record(NOTE, b('c'), EXT)
    })
    expect(isMixed()).toEqual([true])
    run('op-1', NOTE, 'c', 'd')
    expect(isMixed()).toEqual([true])
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'd']])
  })

  it('a primeira gravação ficou sem decidir, e quem continuou gravou a partir de uma edição: vale o antes da primeira', () => {
    // a → b e o processo caiu; alguém editou para x; Continuar gravou x → c.
    write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    run('op-1', NOTE, 'x', 'c')
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'c']])
    expect(isMixed()).toEqual([true])
  })

  it('o mesmo, com a segunda fechada pela varredura e o mesmo depois', () => {
    write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    write(h => h.openIntent(NOTE, b('x'), b('b'), op('op-1')))
    write(h => h.record(NOTE, b('b'), EXT))
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'b']])
    expect(isMixed()).toEqual([true])
    expect(sql('SELECT id FROM intents')).toEqual([])
  })

  it('duas sem decidir antes da que gravou: vale a mais velha', () => {
    write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    write(h => h.openIntent(NOTE, b('x'), b('c'), op('op-1')))
    run('op-1', NOTE, 'x', 'd')
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'd']])
    expect(isMixed()).toEqual([true])
  })

  it('caiu antes de gravar, e quem continuou partiu do mesmo antes: não é mixed, e nada fica por decidir', () => {
    write(h => h.openIntent(NOTE, b('a'), b('b'), op('op-1')))
    run('op-1', NOTE, 'a', 'c')
    expect(pairs('op-1')).toEqual([[NOTE, 'a', 'c']])
    expect(isMixed()).toEqual([false])
    expect(sql('SELECT id FROM intents')).toEqual([])
  })
})

describe('operações: arquivos e complete', () => {
  it('guarda os dois lados, e null é o arquivo que não existe', () => {
    write(h => {
      h.putOperationFile('op-1', 'types', 'before', '.obsidian/types.json', null)
      h.putOperationFile('op-1', 'types', 'after', '.obsidian/types.json', Buffer.alloc(0))
    })
    expect(fileText('op-1', 'types')).toEqual({ path: '.obsidian/types.json', before: null, after: '' })
    expect(write(h => h.operationFile('op-1', 'base'))).toBeNull()
  })

  // As rodadas do arquivo de configuração de uma operação terminada, com o resto guardado.
  const config = (...steps: ['before' | 'after', Buffer | null][]) => {
    begin('op-1')
    putFiles('op-1', ['base', 'types'])
    write(h => {
      for (const [side, bytes] of steps) h.putOperationFile('op-1', 'config', side, 'c', bytes)
    })
    finish('op-1')
  }

  it('outra rodada: vale o primeiro antes e o último depois', () => {
    config(['before', b('a')], ['after', b('b')], ['before', b('b')], ['after', b('c')])
    expect(fileText('op-1', 'config')).toEqual({ path: 'c', before: 'a', after: 'c' })
    expect(isComplete('op-1')).toBe(true)
    // O depois trocado não fica no banco sem dono.
    expect(sql(`SELECT hash FROM blobs WHERE hash = '${sha('b')}'`)).toEqual([])
  })

  it.each([
    ['editado', b('por fora')],
    ['apagado', null],
    ['de volta ao antes', b('a')],
  ])('arquivo %s entre as rodadas: a operação nunca mais é complete', (_name, bytes) => {
    config(['before', b('a')], ['after', b('b')], ['before', bytes], ['after', b('d')], ['before', b('d')], ['after', b('d')])
    expect(fileText('op-1', 'config')).toEqual({ path: 'c', before: 'a', after: 'd' })
    expect(isComplete('op-1')).toBe(false)
  })

  it.each([['a', true], ['b', false]])('a rodada caiu sem guardar o depois, e a seguinte achou "%s": complete %s', (found, complete) => {
    config(['before', b('a')], ['before', b(found)], ['after', b('c')])
    expect(fileText('op-1', 'config')).toEqual({ path: 'c', before: 'a', after: 'c' })
    expect(isComplete('op-1')).toBe(complete)
  })

  it('a segunda rodada caiu entre o antes e o depois: o depois da primeira não vale mais como o final', () => {
    config(['before', b('a')], ['after', b('b')])
    expect(isComplete('op-1')).toBe(true)
    const again = (side: 'before' | 'after', text: string) => write(h => h.putOperationFile('op-1', 'config', side, 'c', b(text)))
    again('before', 'b')
    expect(isComplete('op-1')).toBe(false)
    // O hash antigo continua lá para a comparação da rodada seguinte.
    again('before', 'b')
    again('after', 'c')
    expect(fileText('op-1', 'config')).toEqual({ path: 'c', before: 'a', after: 'c' })
    expect(isComplete('op-1')).toBe(true)
  })

  it('um depois novo sem o antes da rodada dele: não é complete', () => {
    config(['before', b('a')], ['after', b('b')], ['after', b('c')])
    expect(isComplete('op-1')).toBe(false)
  })

  it('o antes que faltou não se completa com o da rodada seguinte', () => {
    config(['after', b('b')], ['before', b('b')], ['after', b('b')])
    expect(fileText('op-1', 'config')).toEqual({ path: 'c', before: null, after: 'b' })
    expect(isComplete('op-1')).toBe(false)
  })

  it('cancelar uma intenção não tira o conteúdo que um arquivo usa', () => {
    putFiles('op-1', ['base'])
    write(h => h.cancelIntent(h.openIntent(NOTE, null, b('base antes'), APP)))
    write(h => h.cancelIntent(h.openIntent(NOTE, null, b('base depois'), APP)))
    expect(fileText('op-1', 'base')).toMatchObject({ before: 'base antes', after: 'base depois' })
  })

  it('complete: só terminada, com um par por nota gravada e os três arquivos inteiros', () => {
    begin('op-1')
    run('op-1', 'A', 'a', 'b')
    run('op-1', 'A', 'b', 'c')
    putFiles('op-1', ['base', 'types'])
    write(h => h.putOperationFile('op-1', 'config', 'before', 'c', null))
    finish('op-1', ['A', 'A'])
    expect(isComplete('op-1')).toBe(false)
    write(h => h.putOperationFile('op-1', 'config', 'after', 'c', null))
    expect(isComplete('op-1')).toBe(true)
    finish('op-1', ['A', 'B'])
    expect(isComplete('op-1')).toBe(false)
    run('op-1', 'B', 'a', 'b')
    expect(isComplete('op-1')).toBe(true)
    expect(write(h => h.operations())[0].complete).toBe(true)
  })

  it('em andamento não é complete, e uma abandonada pode ser', () => {
    begin('op-1')
    putFiles('op-1')
    expect(isComplete('op-1')).toBe(false)
    write(h => h.finishOperation('op-1', 'abandoned', { written: [] }))
    expect(write(h => h.operation('op-1'))).toMatchObject({ state: 'abandoned', complete: true })
  })

  // Uma operação terminada, com os arquivos guardados e a nota A gravada.
  const finished = () => {
    begin('op-1')
    putFiles('op-1')
    run('op-1', 'A', 'a', 'b')
    finish('op-1', ['A'])
    expect(isComplete('op-1')).toBe(true)
  }
  const expire = () => write(h => h.dropStaleIntents(Date.now() + 1000))

  it('escrita anunciada e ainda não decidida: não é complete, nem numa nota que já tem par', () => {
    finished()
    write(h => h.openIntent('B', b('a'), b('b'), op('op-1')))
    expect(isComplete('op-1')).toBe(false)
    write(h => h.record('B', b('b'), EXT))
    expect(isComplete('op-1')).toBe(true)
    const again = write(h => h.openIntent('A', b('b'), b('c'), op('op-1')))
    expect(isComplete('op-1')).toBe(false)
    write(h => h.cancelIntent(again))
    expect(isComplete('op-1')).toBe(true)
  })

  it('intenção que expira sem nada gravado: continua complete, também com a nota renomeada', () => {
    finished()
    write(h => h.openIntent('B', b('a'), b('b2'), op('op-1')))
    write(h => h.rename('B', 'C'))
    expire()
    expect(sql('SELECT id FROM intents')).toEqual([])
    expect(isComplete('op-1')).toBe(true)
  })

  describe('escrita lenta: a intenção expira antes de a escrita terminar', () => {
    // A nota A já tem par, e a segunda gravação dela demora mais que o prazo da varredura.
    const slow = (before = 'b') => {
      begin('op-1')
      putFiles('op-1')
      run('op-1', 'A', 'a', 'b')
      const id = write(h => h.openIntent('A', b(before), b('c'), op('op-1')))
      expire()
      return id
    }
    const mixed = () => write(h => h.operationNotes('op-1')).map(n => n.mixed)

    it.each([['b', false], ['x', true]])('a confirmação ainda grava a versão e o par, a partir de "%s": mixed %s', (before, isMixed) => {
      const id = slow(before)
      write(h => h.confirmIntent(id))
      expect(write(h => h.last('A'))).toMatchObject({ hash: sha('c'), source: 'operation', operationId: 'op-1' })
      expect(pairs('op-1')).toEqual([['A', 'a', 'c']])
      expect(mixed()).toEqual([isMixed])
      expect(sql('SELECT id FROM intents')).toEqual([])
      finish('op-1', ['A'])
      expect(isComplete('op-1')).toBe(true)
    })

    it('a varredura seguinte vê o conteúdo antes da confirmação: o par entra do mesmo jeito', () => {
      const id = slow()
      expire()
      write(h => h.record('A', b('c'), EXT))
      write(h => h.confirmIntent(id))
      expect(pairs('op-1')).toEqual([['A', 'a', 'c']])
      expect(texts('A')).toEqual(['a', 'b', 'c'])
    })

    it('sem escrita, cancelada ou não, a linha sai e a operação é complete', () => {
      const id = slow()
      expect(sql('SELECT id FROM intents')).toHaveLength(1)
      write(h => h.cancelIntent(id))
      expect(sql('SELECT id FROM intents')).toEqual([])
      write(h => h.openIntent('A', b('b'), b('d'), op('op-1')))
      expire()
      finish('op-1', ['A'])
      // Quem diz que nada foi gravado é a varredura seguinte.
      expect(isComplete('op-1')).toBe(false)
      expire()
      expect(sql('SELECT id FROM intents')).toEqual([])
      expect(isComplete('op-1')).toBe(true)
      // Bem depois, o mesmo conteúdo escrito à mão é uma edição externa.
      expect(write(h => h.record('A', b('d'), EXT))).toMatchObject({ source: 'external', operationId: null })
      expect(pairs('op-1')).toEqual([['A', 'a', 'b']])
    })

    it.each([[true, 'antes'], [false, 'depois']])('a operação termina primeiro (expirou %s, %s do fim) e a varredura não vê a escrita: a confirmação tira o complete, e o cancelamento não', expiredFirst => {
      begin('op-1')
      putFiles('op-1')
      run('op-1', 'A', 'a', 'b')
      const open = () => write(h => h.openIntent('A', b('b'), b('c'), op('op-1')))
      const [written, cancelled] = [open(), open()]
      if (expiredFirst) expire()
      finish('op-1', ['A'])
      expect(isComplete('op-1')).toBe(false)
      expire()
      write(h => h.cancelIntent(cancelled))
      write(h => h.confirmIntent(cancelled))
      expect(isComplete('op-1')).toBe(true)
      write(h => h.confirmIntent(written))
      expect(isComplete('op-1')).toBe(false)
    })

    it('a nota mudou entre a expiração e o fim da operação: não é complete', () => {
      slow()
      write(h => h.record('A', b('x'), EXT))
      finish('op-1', ['A'])
      expire()
      expect(sql('SELECT id FROM intents')).toEqual([])
      expect(isComplete('op-1')).toBe(false)
    })

    it.each([['A', 'b', ['A', 'a', 'c']], ['B', 'a', ['B', 'a', 'c']]])('a escrita de %s termina e o processo cai: só é complete quando a varredura acha o par', (note, before, expected) => {
      begin('op-1')
      putFiles('op-1')
      run('op-1', 'A', 'a', 'b')
      write(h => h.openIntent(note, b(before), b('c'), op('op-1')))
      expire()
      // Quem continuou achou a nota pronta e terminou, antes de qualquer varredura.
      finish('op-1', ['A'])
      expect(isComplete('op-1')).toBe(false)
      write(h => h.record(note, b('c'), EXT))
      expire()
      expect(isComplete('op-1')).toBe(true)
      expect(pairs('op-1')).toContainEqual(expected)
    })
  })

  it.each<[string, (h: HistoryDb) => void]>([
    ['editada por fora', h => h.record('B', b('x'), EXT)],
    ['editada por fora e de volta', h => {
      h.record('B', b('x'), EXT)
      h.record('B', b('a'), EXT)
    }],
    ['apagada', h => h.markDeleted('B')],
    ['renomeada, vista como apagada mais nova', h => {
      h.markDeleted('B')
      h.record('C', b('b2'), EXT)
    }],
    ['renomeada, com outra igual à antiga no lugar', h => h.record('C', b('b2'), EXT)],
  ])('gravou B e caiu, e a nota foi %s: a intenção expira e a operação nunca mais é complete', (_name, edit) => {
    finished()
    write(h => h.openIntent('B', b('a'), b('b2'), op('op-1')))
    write(edit)
    expect(isComplete('op-1')).toBe(false)
    expire()
    expect(sql('SELECT id FROM intents')).toEqual([])
    expect(isComplete('op-1')).toBe(false)
    finish('op-1', ['A'])
    expect(isComplete('op-1')).toBe(false)
  })

  it.each([['x', false], ['a', true]])('outra operação, a partir de "%s", grava o mesmo depois e fecha a intenção: complete %s', (from, complete) => {
    finished()
    write(h => h.openIntent('B', b('a'), b('b2'), op('op-1')))
    write(h => h.openIntent('B', b(from), b('b2'), op('op-2')))
    write(h => h.record('B', b('b2'), EXT))
    expect(sql('SELECT id FROM intents')).toEqual([])
    expect(isComplete('op-1')).toBe(complete)
    expect(pairs('op-2')).toEqual([['B', from, 'b2']])
  })

  it.each([
    ['x', false, false],
    ['a', false, true],
    ['x', true, true],
  ])('primeira gravação sem decidir, e quem continuou partiu de "%s" (já com par: %s): complete %s', (from, paired, complete) => {
    begin('op-1')
    putFiles('op-1')
    if (paired) run('op-1', 'A', '0', 'a')
    write(h => h.openIntent('A', b('a'), b('b'), op('op-1')))
    run('op-1', 'A', from, 'c')
    finish('op-1', ['A'])
    expect(isComplete('op-1')).toBe(complete)
    expect(write(h => h.operationNotes('op-1'))[0].mixed).toBe(from === 'x')
  })

  it('cada nota gravada precisa do seu par, por mais pares que haja', () => {
    begin('op-1')
    putFiles('op-1')
    for (const n of ['A', 'B', 'C']) run('op-1', n, 'a', 'b')
    // Pares que a operação não contou não atrapalham, e não cobrem a que falta.
    finish('op-1', ['A'])
    expect(isComplete('op-1')).toBe(true)
    finish('op-1', ['A', '__proto__'])
    expect(isComplete('op-1')).toBe(false)
  })

  it('o caminho que conta é o da hora da gravação, também numa nota gravada duas vezes', () => {
    begin('op-1')
    putFiles('op-1')
    const id = write(h => h.openIntent('A', b('a'), b('b'), op('op-1')))
    write(h => h.rename('A', 'B'))
    write(h => h.confirmIntent(id))
    run('op-1', 'B', 'b', 'c')
    write(h => h.rename('B', 'C'))
    finish('op-1', ['A', 'B'])
    expect(isComplete('op-1')).toBe(true)
    finish('op-1', ['C'])
    expect(isComplete('op-1')).toBe(false)
  })

  it('lost não volta atrás, e vale mesmo sem a operação registrada', () => {
    finish('op-1', [], { lost: true })
    begin('op-1')
    putFiles('op-1')
    finish('op-1')
    expect(isComplete('op-1')).toBe(false)
  })

  it('gravada sem o antes: não é complete', () => {
    finished()
    write(h => h.confirmIntent(h.openIntent('Nova', null, b('d'), op('op-1'))))
    expect(isComplete('op-1')).toBe(false)
  })
})

describe('id da conta', () => {
  const APP_ANA = { ...APP, userUid: ANA }

  it('vai da gravação e da intenção para a versão; sem ele, null', () => {
    expect(write(h => h.record(NOTE, b('a'), APP_ANA))).toMatchObject({ username: 'ana', userUid: ANA })
    write(h => h.confirmIntent(h.openIntent(NOTE, b('a'), b('b'), { source: 'app', username: 'bia', userUid: BIA })))
    write(h => h.record(NOTE, b('c'), APP))
    write(h => h.record(NOTE, b('d'), EXT))
    expect(all().map(v => [v.username, v.userUid])).toEqual([['ana', ANA], ['bia', BIA], ['ana', null], [null, null]])
  })

  it('uma leitura do disco que fecha a intenção leva o id dela', () => {
    write(h => h.openIntent(NOTE, null, b('a'), APP_ANA))
    expect(write(h => h.record(NOTE, b('a'), EXT))).toMatchObject({ source: 'app', username: 'ana', userUid: ANA })
  })

  it('a operação guarda o de quem a começou', () => {
    const o = { base: 'A.base', op: {}, plan: {}, username: 'ana', startedAt: 1 }
    write(h => {
      h.beginOperation({ ...o, id: 'com', userUid: ANA })
      h.beginOperation({ ...o, id: 'sem' })
    })
    expect(write(h => h.operations()).map(x => [x.id, x.userUid])).toEqual([['sem', null], ['com', ANA]])
  })
})

// O banco como a versão 1 o criava, com uma nota de duas versões e uma intenção de operação aberta.
function createV1(at: string): void {
  fs.mkdirSync(path.join(at, '.vaultwright'), { recursive: true })
  const db = new Database(historyFile(at))
  // São 14 gravações por banco e 60 bancos no teste de dois processos: sem esperar o disco a cada uma.
  db.pragma('synchronous = OFF')
  db.exec(`
    CREATE TABLE blobs (hash TEXT PRIMARY KEY, data BLOB NOT NULL);
    CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL UNIQUE, mtime_ms REAL, ctime_ms REAL, size INTEGER);
    CREATE TABLE versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, note_id INTEGER NOT NULL REFERENCES notes(id), path TEXT NOT NULL,
      hash TEXT REFERENCES blobs(hash), at INTEGER NOT NULL, source TEXT NOT NULL, username TEXT, operation_id TEXT
    );
    CREATE INDEX versions_note ON versions (note_id, id);
    CREATE INDEX versions_hash ON versions (hash);
    CREATE TABLE intents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, hash TEXT NOT NULL REFERENCES blobs(hash),
      source TEXT NOT NULL, username TEXT, operation_id TEXT, opened_at INTEGER NOT NULL
    );
    PRAGMA user_version = 1;
  `)
  const hashes = ['um', 'dois', 'três'].map(text => {
    const hash = sha(text)
    db.prepare('INSERT INTO blobs VALUES (?, ?)').run(hash, deflateSync(b(text)))
    return hash
  })
  db.prepare('INSERT INTO notes VALUES (1, ?, ?, ?, ?)').run(NOTE, STAT.mtimeMs, STAT.ctimeMs, STAT.size)
  const add = db.prepare("INSERT INTO versions (note_id, path, hash, at, source) VALUES (1, ?, ?, ?, 'external')")
  add.run(NOTE, hashes[0], 1)
  add.run(NOTE, hashes[1], 2)
  db.prepare("INSERT INTO intents VALUES (7, ?, ?, 'operation', 'ana', 'velha', 3)").run(NOTE, hashes[2])
  db.close()
}

describe('banco da versão 1', () => {
  beforeEach(() => createV1(vault))

  it('a primeira gravação o migra, com tudo o que ele tinha', () => {
    expect(texts()).toEqual(['um', 'dois'])
    expect(write(h => h.live())[0].stat).toEqual(STAT)
    // A intenção antiga não sabe o antes: vira versão, sem par.
    write(h => h.confirmIntent(7))
    expect(all()[2]).toMatchObject({ source: 'operation', operationId: 'velha' })
    expect(pairs('velha')).toEqual([])
    begin('op-1')
    run('op-1', NOTE, 'três', 'quatro')
    run('op-1', NOTE, 'por fora', 'cinco')
    expect(pairs('op-1')).toEqual([[NOTE, 'três', 'cinco']])
    expect(write(h => h.operationNotes('op-1'))[0].mixed).toBe(true)
    expect(sql('PRAGMA user_version')).toEqual([{ user_version: 3 }])
    expect(sql('PRAGMA foreign_key_check')).toEqual([])
  })

  it('fica com o mesmo schema de um banco novo', () => {
    const schema = () => sql<{ name: string }>('SELECT name FROM sqlite_master ORDER BY name').map(({ name }) => [name, sql(`PRAGMA table_info("${name}")`)])
    write(h => h.live())
    const migrated = schema()
    fs.rmSync(historyFile(vault))
    write(h => h.live())
    expect(migrated).toEqual(schema())
  })

  it('readHistory o lê sem mudar o arquivo, e sem operações', () => {
    const bytes = fs.readFileSync(historyFile(vault))
    expect(readHistory(vault, h => h.versions(NOTE, { limit: 5 }).versions.map(v => h.content(v.hash!).toString()))).toEqual(['dois', 'um'])
    expect(readHistory(vault, h => [h.operations(), h.operation('velha'), h.operationNotes('velha'), h.operationFile('velha', 'base')]))
      .toEqual([[], null, [], null])
    unavailable(() => readHistory(vault, h => h.beginOperation({ id: 'x', base: '', op: {}, plan: {}, username: '', startedAt: 0 })))
    closeHistory()
    expect(fs.readFileSync(historyFile(vault)).equals(bytes)).toBe(true)
    expect(fs.readdirSync(dir())).toEqual(['history.db'])
  })

  it('uma leitura já aberta passa a ver as operações quando outro migra', () => {
    expect(readHistory(vault, h => h.operations())).toEqual([])
    const reader = connections()[0][1].db
    begin('op-1')
    write(h => h.record(NOTE, b('novo'), { ...APP, userUid: ANA }))
    expect(readHistory(vault, h => h.operations())).toHaveLength(1)
    expect(readHistory(vault, h => h.last(NOTE))).toMatchObject({ username: 'ana', userUid: ANA })
    expect(connections().some(([, c]) => c.db === reader)).toBe(true)
  })

  it('a migração que falha no meio não deixa nada, e a seguinte passa', () => {
    const outside = (statement: string) => {
      closeHistory()
      const db = new Database(historyFile(vault))
      db.exec(statement)
      db.close()
    }
    // A última tabela da migração já existe: as anteriores e a coluna nova chegam a ser criadas.
    outside('CREATE TABLE operation_files (x)')
    unavailable(() => write(h => h.live()))
    expect(sql('PRAGMA user_version')).toEqual([{ user_version: 1 }])
    expect(sql<{ name: string }>("SELECT name FROM sqlite_master WHERE name LIKE 'operation%'")).toEqual([{ name: 'operation_files' }])
    expect(sql<{ name: string }>('PRAGMA table_info(intents)').map(c => c.name)).not.toContain('before_hash')
    outside('DROP TABLE operation_files')
    expect(texts()).toEqual(['um', 'dois'])
  })
})

// O banco como a versão 2 o deixava: o da 1 migrado, com uma versão e uma operação da ana.
function createV2(at: string): void {
  createV1(at)
  const db = new Database(historyFile(at))
  db.exec(`
    ALTER TABLE intents ADD COLUMN before_hash TEXT REFERENCES blobs(hash);
    ALTER TABLE intents ADD COLUMN before_version INTEGER;
    ALTER TABLE intents ADD COLUMN opened_path TEXT;
    ALTER TABLE intents ADD COLUMN expired INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE operations (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, base TEXT NOT NULL, op TEXT NOT NULL, plan TEXT NOT NULL,
      username TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, state TEXT NOT NULL, written TEXT
    );
    CREATE TABLE operation_notes (
      operation_id TEXT NOT NULL, note_id INTEGER NOT NULL REFERENCES notes(id), before_hash TEXT NOT NULL REFERENCES blobs(hash),
      after_hash TEXT NOT NULL REFERENCES blobs(hash), mixed INTEGER NOT NULL, PRIMARY KEY (operation_id, note_id)
    );
    CREATE TABLE operation_paths (operation_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (operation_id, path));
    CREATE TABLE operation_lost (operation_id TEXT PRIMARY KEY);
    CREATE TABLE operation_intents_closed (intent_id INTEGER PRIMARY KEY, operation_id TEXT NOT NULL);
    CREATE TABLE operation_files (
      operation_id TEXT NOT NULL, file TEXT NOT NULL, path TEXT NOT NULL, before_hash TEXT REFERENCES blobs(hash),
      has_before INTEGER NOT NULL DEFAULT 0, after_hash TEXT REFERENCES blobs(hash), has_after INTEGER NOT NULL DEFAULT 0,
      reopened INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (operation_id, file)
    );
    UPDATE versions SET source = 'app', username = 'ana' WHERE id = 2;
    INSERT INTO operations (id, base, op, plan, username, started_at, state) VALUES ('op-2', 'A.base', '{"kind":"delete"}', '{}', 'ana', 5, 'running');
    PRAGMA user_version = 2;
  `)
  db.close()
}

describe('banco da versão 2', () => {
  beforeEach(() => createV2(vault))

  const versionsRead = () => readHistory(vault, h => h.versions(NOTE, { limit: 5 }).versions.map(v => [v.username, v.userUid]))
  const operationsRead = () => readHistory(vault, h => h.operations().map(o => [o.id, o.username, o.userUid]))

  it('a primeira gravação o migra, com tudo o que ele tinha', () => {
    expect(texts()).toEqual(['um', 'dois'])
    expect(sql('PRAGMA user_version')).toEqual([{ user_version: 3 }])
    expect(versionsRead()).toEqual([['ana', null], [null, null]])
    expect(operationsRead()).toEqual([['op-2', 'ana', null]])
    // A intenção que já estava aberta.
    write(h => h.confirmIntent(7))
    expect(all()[2]).toMatchObject({ source: 'operation', username: 'ana', userUid: null, operationId: 'velha' })
  })

  it('fica com o mesmo schema de um banco novo', () => {
    const schema = () => sql<{ name: string }>('SELECT name FROM sqlite_master ORDER BY name').map(({ name }) => [name, sql(`PRAGMA table_info("${name}")`)])
    write(h => h.live())
    const migrated = schema()
    fs.rmSync(historyFile(vault))
    write(h => h.live())
    expect(migrated).toEqual(schema())
  })

  it('readHistory o lê sem mudar o arquivo, com as operações e sem ids', () => {
    const bytes = fs.readFileSync(historyFile(vault))
    expect(versionsRead()).toEqual([['ana', null], [null, null]])
    expect(operationsRead()).toEqual([['op-2', 'ana', null]])
    expect(readHistory(vault, h => h.openIntents('velha'))).toEqual([NOTE])
    closeHistory()
    expect(fs.readFileSync(historyFile(vault)).equals(bytes)).toBe(true)
  })

  it('uma leitura já aberta passa a ver os ids quando outro migra', () => {
    expect([versionsRead(), operationsRead()]).toEqual([[['ana', null], [null, null]], [['op-2', 'ana', null]]])
    const reader = connections()[0][1].db
    write(h => {
      h.record(NOTE, b('novo'), { source: 'app', username: 'bia', userUid: BIA })
      h.beginOperation({ id: 'op-3', base: 'A.base', op: {}, plan: {}, username: 'bia', userUid: BIA, startedAt: 6 })
    })
    expect(versionsRead()).toEqual([['bia', BIA], ['ana', null], [null, null]])
    expect(operationsRead()).toEqual([['op-3', 'bia', BIA], ['op-2', 'ana', null]])
    expect(connections().some(([, c]) => c.db === reader)).toBe(true)
  })

  it('a migração que falha no meio não deixa nada', () => {
    const db = new Database(historyFile(vault))
    // A última das três colunas já existe.
    db.exec('ALTER TABLE operations ADD COLUMN user_uid TEXT')
    db.close()
    unavailable(() => write(h => h.live()))
    expect(sql('PRAGMA user_version')).toEqual([{ user_version: 2 }])
    expect(sql<{ name: string }>('PRAGMA table_info(versions)').map(c => c.name)).not.toContain('user_uid')
  })
})

describe('dois processos', () => {
  async function child(...args: string[]) {
    const p = spawn(process.execPath, ['--import', 'tsx', path.join('tests', 'lib', 'history-store-writer.ts'), ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let err = ''
    p.stderr.on('data', d => (err += d))
    const done = new Promise<{ code: number | null; err: string }>(ok => p.once('close', code => ok({ code, err })))
    await Promise.race([new Promise(ok => p.stdout.once('data', ok)), done])
    return { go: (line: string) => new Promise<void>(ok => p.stdin.write(`${line}\n`, () => ok())), done }
  }

  it('gravando na mesma nota: nenhuma versão se perde', async () => {
    const other = await child('gravar', vault, NOTE, '50')
    await other.go('vai')
    for (let i = 0; i < 50; i++) {
      patientHistory(vault, h => h.record(NOTE, b(`pai ${i}`), EXT))
      await tick()
    }
    expect(await other.done).toEqual({ code: 0, err: '' })
    const got = texts()
    expect(got).toHaveLength(100)
    expect(got.filter(t => t!.startsWith('pai'))).toEqual(Array.from({ length: 50 }, (_, i) => `pai ${i}`))
    expect(got.filter(t => t!.startsWith('filho'))).toEqual(Array.from({ length: 50 }, (_, i) => `filho ${i}`))
  }, 120_000)

  it.each([
    ['cria', 'criando'],
    ['cria', 'lendo'],
    ['migra', 'migrando'],
    ['migra', 'lendo'],
  ])('um %s o banco e o outro está %s na mesma hora: nenhum é recusado', async (action, mode) => {
    const ROUNDS = 60
    const STEP = 40
    for (let i = 0; i < ROUNDS; i++) {
      const v = path.join(vault, String(i))
      if (action === 'migra') createV1(v)
      else fs.mkdirSync(v)
    }
    const other = await child('criar', vault, String(ROUNDS), String(STEP))
    const start = Date.now() + 200
    await other.go(String(start))
    const errors: string[] = []
    for (let i = 0; i < ROUNDS; i++) {
      const v = path.join(vault, String(i))
      while (Date.now() < start + i * STEP);
      try {
        if (mode !== 'lendo') withHistory(v, h => h.live())
        // Lê até ver o que o outro fez: o banco criado, ou migrado.
        else while (Date.now() < start + (i + 1) * STEP) if (readHistory(v, h => h.live()) && userVersion(v) === 3) break
      } catch (e) {
        errors.push((e as Error).message)
      }
    }
    expect({ errors, other: await other.done }).toEqual({ errors: [], other: { code: 0, err: '' } })
  }, 60_000)
})

// Pela conexão de leitura que o store já tem aberta.
function userVersion(at: string): unknown {
  const c = connections().find(([key]) => key === `read:${path.resolve(at)}`)
  return c?.[1].db.pragma('user_version', { simple: true })
}

function connections(): [string, { db: Database.Database; timer: unknown }][] {
  const cache = (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.history')]
  return [...((cache as Map<string, { db: Database.Database; timer: unknown }> | undefined) ?? [])]
}
