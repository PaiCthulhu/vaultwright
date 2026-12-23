import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawn } from 'child_process'
import { randomBytes } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { setImmediate as tick } from 'timers/promises'
import Database from 'better-sqlite3'
import {
  HistoryUnavailable,
  closeHistory,
  historyFile,
  readHistory,
  withHistory,
  type HistoryDb,
  type HistoryVersion,
} from '@/lib/history-store'

const NOTE = 'Notes/My Note'
const EXT = { source: 'external' } as const
const APP = { source: 'app', username: 'ana' } as const
const STAT = { mtimeMs: 1700000000000.123, ctimeMs: 1700000000001.5, size: 7 }
const b = (s: string) => Buffer.from(s, 'utf8')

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
    ['criado', null, 'history.db*\n.gitignore\n'],
    ['ganha a linha que falta', 'outra\n', 'outra\nhistory.db*\n'],
    ['sem quebra no fim', 'outra', 'outra\nhistory.db*\n'],
    ['CRLF', 'outra\r\n', 'outra\r\nhistory.db*\r\n'],
    ['linha parecida não conta', '#history.db*\n', '#history.db*\nhistory.db*\n'],
    ['já tem a linha', 'history.db*\r\noutra', 'history.db*\r\noutra'],
  ])('.gitignore: %s', (_name, before, after) => {
    const file = path.join(dir(), '.gitignore')
    if (before !== null) {
      fs.mkdirSync(dir())
      fs.writeFileSync(file, before)
    }
    write(h => h.live())
    expect(fs.readFileSync(file, 'utf8')).toBe(after)
  })

  it('.gitignore: a linha volta também num banco que já existe', () => {
    write(h => h.live())
    closeHistory()
    const file = path.join(dir(), '.gitignore')
    fs.unlinkSync(file)
    write(h => h.live())
    expect(fs.readFileSync(file, 'utf8')).toBe('history.db*\n.gitignore\n')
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
      write(h => h.record(NOTE, b(`pai ${i}`), EXT))
      await tick()
    }
    expect(await other.done).toEqual({ code: 0, err: '' })
    const got = texts()
    expect(got).toHaveLength(100)
    expect(got.filter(t => t!.startsWith('pai'))).toEqual(Array.from({ length: 50 }, (_, i) => `pai ${i}`))
    expect(got.filter(t => t!.startsWith('filho'))).toEqual(Array.from({ length: 50 }, (_, i) => `filho ${i}`))
  }, 60_000)

  it.each(['criando', 'lendo'])('um cria o banco e o outro está %s na mesma hora: nenhum é recusado', async mode => {
    const ROUNDS = 60
    const STEP = 40
    for (let i = 0; i < ROUNDS; i++) fs.mkdirSync(path.join(vault, String(i)))
    const other = await child('criar', vault, String(ROUNDS), String(STEP))
    const start = Date.now() + 200
    await other.go(String(start))
    const errors: string[] = []
    for (let i = 0; i < ROUNDS; i++) {
      const v = path.join(vault, String(i))
      while (Date.now() < start + i * STEP);
      try {
        if (mode === 'criando') withHistory(v, h => h.live())
        else while (Date.now() < start + (i + 1) * STEP) if (readHistory(v, h => h.live())) break
      } catch (e) {
        errors.push((e as Error).message)
      }
    }
    expect({ errors, other: await other.done }).toEqual({ errors: [], other: { code: 0, err: '' } })
  }, 60_000)
})

function connections(): [string, { db: Database.Database; timer: unknown }][] {
  const cache = (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.history')]
  return [...((cache as Map<string, { db: Database.Database; timer: unknown }> | undefined) ?? [])]
}
