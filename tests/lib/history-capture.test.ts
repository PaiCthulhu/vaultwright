import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomBytes } from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import path from 'path'
import Database from 'better-sqlite3'
import type { RebuildResult } from '@/lib/rebuild'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (): Promise<RebuildResult> => Promise.resolve({ ok: true, output: '' }),
}))

// O banco de verdade, contando as transações; `failing` faz todas falharem, e `stuck`, todo cancelamento
// cair numa página corrompida.
const db = vi.hoisted(() => ({ calls: 0, failing: false, stuck: false, code: 'SQLITE_BUSY' }))
vi.mock('@/lib/history-store', async importActual => {
  const actual = await importActual<typeof import('@/lib/history-store')>()
  const withHistory: typeof actual.withHistory = (vaultPath, fn) => {
    db.calls++
    if (db.failing) throw new actual.HistoryUnavailable({ code: db.code })
    if (!db.stuck) return actual.withHistory(vaultPath, fn)
    const cancelIntent = () => {
      throw new actual.HistoryUnavailable({ code: 'SQLITE_CORRUPT' })
    }
    return actual.withHistory(vaultPath, h => fn({ ...h, cancelIntent }))
  }
  return { ...actual, withHistory }
})

import { buildVault } from '@/builder/pipeline'
import { NotHistoryNote, PAUSE_MS, captured, capturedStrict, flushCaptures, isHistoryNote, strictHistory } from '@/lib/history-capture'
import { HistoryUnavailable, closeHistory, historyFile, readHistory, withHistory, type VersionMeta } from '@/lib/history-store'
import { continueOperation, opHooks, operationDone, startOperation } from '@/lib/property-ops'
import { editProperty, propertyHooks } from '@/lib/property-store'
import { breakPages } from './history-corrupt'
import { agePending, forgetOpsState, makeRoot, makeVault, note as noteText, removeRoot, type TestVault } from './property-ops-fixture'

const note = (text: string, path = 'Notes/My Note') => isHistoryNote(path, Buffer.from(text, 'utf8'))

describe('isHistoryNote', () => {
  it('nota comum, aba e nota vazia entram', () => {
    expect(note('texto')).toBe(true)
    expect(note('')).toBe(true)
    expect(note('---\nnote_type: tab\nparent: "[[Mother]]"\n---\ntexto')).toBe(true)
  })

  it('nada dentro de _comments/ da raiz entra; a mesma pasta noutro lugar é comum', () => {
    expect(note('texto', '_comments/a')).toBe(false)
    expect(note('texto', '_Comments/sub/a')).toBe(false)
    expect(note('texto', 'Notes/_comments/a')).toBe(true)
    expect(note('texto', '_comments')).toBe(true)
  })

  it('comentário em qualquer pasta fica fora, com a regra do build', () => {
    expect(note('---\nnote_type: comment\nparent: "[[Mother]]"\n---\noi')).toBe(false)
    expect(note('\uFEFF---\r\nnote_type: comment\r\nparent: Mother\r\n---\r\noi')).toBe(false)
    // `[[X]]` sem aspas é lista em YAML: ainda é comentário no build.
    expect(note('---\nnote_type: comment\nparent: [[Mother]]\n---\noi')).toBe(false)
  })

  it('note_type comment sem parent é nota comum', () => {
    expect(note('---\nnote_type: comment\n---\noi')).toBe(true)
    expect(note('---\nnote_type: comment\nparent: "  "\n---\noi')).toBe(true)
  })

  it('frontmatter ilegível entra, e nada dele roda', () => {
    expect(note('---\nnote_type: comment\nparent: "[[Mother\n---\noi')).toBe(true)
    expect(note('---js\n{ note_type: (globalThis.__ran = "comment"), parent: "x" }\n---\noi')).toBe(true)
    expect(Object.hasOwn(globalThis, '__ran')).toBe(false)
    expect(isHistoryNote('Notes/My Note', Buffer.from([0xff, 0xfe, 0x00]))).toBe(true)
  })

  it('frontmatter pesado demais é nota comum, e não chega ao parser', () => {
    const comment = (aliases: number) =>
      `---\nnote_type: comment\nparent: "[[Mother]]"\na: &a x\nb: [${Array(aliases).fill('*a').join(', ')}]\n---\ntexto`
    expect(note(comment(10))).toBe(false)
    expect(note(comment(101))).toBe(true)
  })
})

const NOTE = 'Notes/My Note'
const APP: VersionMeta = { source: 'app', username: 'ana' }
const b = (s: string) => Buffer.from(s, 'utf8')

let root: string
let v: TestVault
let warn: ReturnType<typeof vi.spyOn>
// Quanto o relógio da pausa andou além do de verdade.
let clock: number

beforeEach(() => {
  db.failing = false
  db.stuck = false
  db.code = 'SQLITE_BUSY'
  forgetOpsState()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  clock = 0
  const now = performance.now()
  vi.spyOn(performance, 'now').mockImplementation(() => now + clock)
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  v = makeVault(root, 'v')
})

afterEach(() => {
  propertyHooks.beforeCommit = () => {}
  opHooks.beforeNote = () => {}
  opHooks.afterNote = () => {}
  opHooks.beforeCommit = () => {}
  vi.restoreAllMocks()
  forgetOpsState()
  removeRoot(root)
})

// As versões de uma nota, da mais velha para a mais nova, com o texto guardado.
const history = (p = NOTE) =>
  withHistory(v.dir, h =>
    h.versions(p, { limit: 1000 }).versions.reverse().map(x => ({
      text: x.hash === null ? null : h.content(x.hash).toString('utf8'),
      source: x.source,
      username: x.username,
      operationId: x.operationId,
    })),
  )
const external = (text: string) => ({ text, source: 'external', username: null, operationId: null })
const app = (text: string, username = 'ana') => ({ text, source: 'app', username, operationId: null })
const historyWarnings = () => warn.mock.calls.map((c: unknown[]) => c.join(' ')).filter((m: string) => m.startsWith('[history]'))

// Troca o banco por lixo; a função devolvida põe o original de volta.
function corrupt(): () => void {
  closeHistory()
  const file = historyFile(v.dir)
  const old = fs.existsSync(file) ? fs.readFileSync(file) : null
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'isto não é um banco'.repeat(100))
  return () => {
    closeHistory()
    if (old) fs.writeFileSync(file, old)
    else fs.rmSync(file)
  }
}

describe.each([
  ['captured', captured],
  ['capturedStrict', capturedStrict],
])('%s: a troca envolvida', (_name, wrap) => {
  it('gravou: antes como external, depois com a origem de quem escreveu', async () => {
    expect(await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => true)).toBe(true)
    expect(history()).toEqual([external('a'), app('b')])
  })

  it('sem arquivo antes (nota apagada que volta): a marca de apagada e o conteúdo', async () => {
    withHistory(v.dir, h => h.record(NOTE, b('a'), { source: 'external' }))
    await wrap(v.dir, NOTE, null, b('a'), APP, async () => true)
    expect(history()).toEqual([external('a'), { ...external(''), text: null }, app('a')])
  })

  it('confirmação que falhou é refeita antes da captura seguinte, na ordem do que aconteceu', async () => {
    await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => (db.failing = true))
    db.failing = false
    clock += PAUSE_MS
    await wrap(v.dir, NOTE, b('c'), b('d'), APP, async () => true)
    expect(history()).toEqual([external('a'), app('b'), external('c'), app('d')])
  })

  it('cancelamento que falhou é refeito na captura seguinte', async () => {
    await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => !(db.failing = true))
    db.failing = false
    clock += PAUSE_MS
    await wrap(v.dir, 'Notes/Other', b('x'), b('y'), APP, async () => true)
    withHistory(v.dir, h => h.record(NOTE, b('b'), { source: 'external' }))
    expect(history()).toEqual([external('a'), external('b')])
  })

  it('a varredura já fechou a intenção: refazer a confirmação não muda nada', async () => {
    await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => (db.failing = true))
    db.failing = false
    clock += PAUSE_MS
    withHistory(v.dir, h => {
      h.record(NOTE, b('b'), { source: 'external' })
      h.record(NOTE, b('c'), { source: 'external' })
    })
    await wrap(v.dir, NOTE, b('c'), b('d'), APP, async () => true)
    expect(history()).toEqual([external('a'), app('b'), external('c'), app('d')])
  })

  it('não gravou: devolve false, e a intenção cancelada não dá origem a um conteúdo igual', async () => {
    expect(await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => false)).toBe(false)
    expect(history()).toEqual([external('a')])
    withHistory(v.dir, h => h.record(NOTE, b('b'), { source: 'external' }))
    expect(history()).toEqual([external('a'), external('b')])
  })

  it('lançou: o erro sai como veio e a intenção é cancelada', async () => {
    const error = new Error('disco')
    await expect(wrap(v.dir, NOTE, b('a'), b('b'), APP, () => Promise.reject(error))).rejects.toBe(error)
    withHistory(v.dir, h => h.record(NOTE, b('b'), { source: 'external' }))
    expect(history()).toEqual([external('a'), external('b')])
  })

  it('a varredura vê a nota antes da confirmação: uma versão só, com a origem certa', async () => {
    await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => {
      withHistory(v.dir, h => h.record(NOTE, b('b'), { source: 'external' }))
      return true
    })
    expect(history()).toEqual([external('a'), app('b')])
  })

  it('a confirmação falha: a escrita vale, sai aviso e a intenção fica para a varredura', async () => {
    let restore = () => {}
    expect(await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => {
      restore = corrupt()
      return true
    })).toBe(true)
    expect(historyWarnings()).toHaveLength(1)
    restore()
    expect(history()).toEqual([external('a')])
    withHistory(v.dir, h => h.record(NOTE, b('b'), { source: 'external' }))
    expect(history()).toEqual([external('a'), app('b')])
  })

  it('o cancelamento falha: o resultado da escrita não muda', async () => {
    expect(await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => {
      corrupt()
      return false
    })).toBe(false)
    expect(historyWarnings()).toHaveLength(1)
  })
})

// Numa pasta de rede ou sincronizada, a troca pode chegar ao disco e a resposta, não.
describe.each([
  ['captured', captured],
  ['capturedStrict', capturedStrict],
])('%s: a escrita que falha confere o disco', (_name, wrap) => {
  const intents = () => {
    closeHistory()
    const raw = new Database(historyFile(v.dir), { readonly: true })
    try {
      return raw.prepare('SELECT path FROM intents').all()
    } finally {
      raw.close()
    }
  }
  const broken = (code: string) => Object.assign(new Error('rede'), { code })
  /** `put` grava (ou não) e a escrita termina com `result`. */
  const attempt = (put: () => void, result: Error | false) =>
    wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => {
      put()
      if (result) throw result
      return false
    })

  beforeEach(() => v.write(`${NOTE}.md`, 'a'))

  it.each(['EIO', 'ENOENT', 'EBUSY'])('%s com o conteúdo novo no disco: o erro sai como veio, e a versão entra', async code => {
    const error = broken(code)
    await expect(attempt(() => v.write(`${NOTE}.md`, 'b'), error)).rejects.toBe(error)
    expect(history()).toEqual([external('a'), app('b')])
    expect(intents()).toEqual([])
  })

  it('false com o conteúdo novo no disco: devolve false, e a versão entra', async () => {
    expect(await attempt(() => v.write(`${NOTE}.md`, 'b'), false)).toBe(false)
    expect(history()).toEqual([external('a'), app('b')])
  })

  it.each([
    ['com o de antes', () => {}],
    ['com o de outro programa', () => v.write(`${NOTE}.md`, 'c')],
    ['que sumiu', () => fs.rmSync(path.join(v.dir, `${NOTE}.md`))],
  ])('disco %s: cancela', async (_disk, put) => {
    await expect(attempt(put, broken('EIO'))).rejects.toThrow('rede')
    expect(history()).toEqual([external('a')])
    expect(intents()).toEqual([])
  })

  it('o arquivo que está no lugar por um link não é a nota: cancela', async () => {
    const away = path.join(root, 'fora')
    await expect(attempt(() => {
      fs.renameSync(path.join(v.dir, 'Notes'), away)
      fs.symlinkSync(away, path.join(v.dir, 'Notes'), 'junction')
      fs.writeFileSync(path.join(away, 'My Note.md'), 'b')
    }, broken('EIO'))).rejects.toThrow('rede')
    expect(history()).toEqual([external('a')])
    expect(intents()).toEqual([])
  })

  it('nota que não se lê: nem confirma nem cancela, e quem a vê depois decide', async () => {
    const error = broken('EIO')
    const spy = vi.spyOn(fsp, 'readFile').mockRejectedValue(broken('EIO'))
    await expect(attempt(() => v.write(`${NOTE}.md`, 'b'), error)).rejects.toBe(error)
    spy.mockRestore()
    expect(history()).toEqual([external('a')])
    expect(intents()).toEqual([{ path: NOTE }])
    withHistory(v.dir, h => h.record(NOTE, b('b'), { source: 'external' }))
    expect(history()).toEqual([external('a'), app('b')])
  })

  it('escrita que deu certo não relê a nota', async () => {
    const spy = vi.spyOn(fsp, 'readFile')
    await wrap(v.dir, NOTE, b('a'), b('b'), APP, async () => true)
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('histórico que não abre', () => {
  it('captured escreve assim mesmo e avisa, sem caminho no aviso', async () => {
    corrupt()
    const write = vi.fn(async () => true)
    expect(await captured(v.dir, NOTE, b('a'), b('b'), APP, write)).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
    expect(historyWarnings()).toHaveLength(1)
    expect(historyWarnings()[0]).not.toContain(root)
  })

  it('capturedStrict lança antes de escrever', async () => {
    corrupt()
    const write = vi.fn(async () => true)
    await expect(capturedStrict(v.dir, NOTE, b('a'), b('b'), APP, write)).rejects.toBeInstanceOf(HistoryUnavailable)
    expect(write).not.toHaveBeenCalled()
  })
})

describe('pausa depois de uma falha', () => {
  const attempt = (wrap = captured, dir = v.dir) => wrap(dir, NOTE, b('a'), b('b'), APP, async () => true)

  it('captured não tenta de novo naquele vault por 30 s, e avisa uma vez por pausa', async () => {
    db.failing = true
    db.calls = 0
    for (let i = 0; i < 5; i++) expect(await attempt()).toBe(true)
    expect(db.calls).toBe(1)
    expect(historyWarnings()).toHaveLength(1)
    clock += PAUSE_MS - 1
    await attempt()
    expect(db.calls).toBe(1)
    clock += 1
    await attempt()
    expect(db.calls).toBe(2)
    expect(historyWarnings()).toHaveLength(2)
  })

  it('outro vault não pausa', async () => {
    db.failing = true
    await attempt()
    db.failing = false
    const other = makeVault(root, 'w')
    await attempt(captured, other.dir)
    expect(withHistory(other.dir, h => h.last(NOTE))?.source).toBe('app')
  })

  it('capturedStrict ignora a pausa; se deu certo, ela acaba', async () => {
    db.failing = true
    await attempt()
    db.calls = 0
    await expect(attempt(capturedStrict)).rejects.toBeInstanceOf(HistoryUnavailable)
    expect(db.calls).toBe(1)
    db.failing = false
    await attempt(capturedStrict)
    expect(history()).toEqual([external('a'), app('b')])
    await captured(v.dir, NOTE, b('b'), b('c'), APP, async () => true)
    expect(history()).toHaveLength(3)
  })

  it('strictHistory também: tenta na pausa, lança, e se deu certo ela acaba', async () => {
    db.failing = true
    await attempt()
    db.calls = 0
    expect(() => strictHistory(v.dir, h => h.last(NOTE))).toThrow(HistoryUnavailable)
    expect(db.calls).toBe(1)
    db.failing = false
    expect(strictHistory(v.dir, h => h.last(NOTE))).toBeNull()
    await attempt()
    expect(history()).toEqual([external('a'), app('b')])
  })

  it('onMissed recebe o erro da falha de agora; se lança, nada se escreve', async () => {
    db.failing = true
    const write = vi.fn(async () => true)
    const missed = vi.fn(async (e?: unknown) => {
      throw e
    })
    await expect(captured(v.dir, NOTE, b('a'), b('b'), APP, write, 'later', missed)).rejects.toBeInstanceOf(HistoryUnavailable)
    expect(write).not.toHaveBeenCalled()
  })
})

describe('página corrompida do banco', () => {
  it('a edição da nota afetada não pausa: a de outra, logo depois, sai com o usuário', async () => {
    const big = randomBytes(40_000)
    await captured(v.dir, 'Notes/Big', null, big, APP, async () => true)
    breakPages(v.dir, big)
    expect(await captured(v.dir, 'Notes/Big', big, b('x'), APP, async () => true)).toBe(true)
    expect(await captured(v.dir, NOTE, b('a'), b('b'), APP, async () => true)).toBe(true)
    expect(history()).toEqual([external('a'), app('b')])
    expect(historyWarnings()).toEqual([expect.stringContaining('SQLITE_CORRUPT')])
    expect(historyWarnings()[0]).not.toContain(root)
  })

  it.each(['now', 'later'] as const)('versão que não se fecha (%s): sai da lista com um aviso, e a edição seguinte entra', async close => {
    db.stuck = true
    expect(await captured(v.dir, 'Notes/Other', b('0'), b('1'), APP, async () => false, close)).toBe(false)
    expect(await captured(v.dir, NOTE, b('a'), b('b'), APP, async () => true)).toBe(true)
    expect(history()).toEqual([external('a'), app('b')])
    expect(historyWarnings()).toEqual([expect.stringContaining('SQLITE_CORRUPT')])
    // Não volta a ser tentada: a captura seguinte custa a abertura e o fecho.
    db.calls = 0
    await captured(v.dir, NOTE, b('b'), b('c'), APP, async () => true)
    expect(db.calls).toBe(2)
  })

  it('as outras da lista se fecham; uma trava no meio guarda as que faltam', async () => {
    const other = 'Notes/Other'
    // A trava do banco deixa as três por fechar.
    const blocked = (p: string, after: Buffer, wrote: boolean) =>
      captured(v.dir, p, b('a'), after, APP, async () => {
        db.failing = true
        return wrote
      })
    const reopen = () => {
      db.failing = false
      clock += PAUSE_MS
    }
    const actual = await vi.importActual<typeof import('@/lib/history-store')>('@/lib/history-store')
    const ids = actual.withHistory(v.dir, h => [
      h.openIntent('Notes/Stuck', b('0'), b('1'), APP), h.openIntent(NOTE, b('a'), b('b'), APP),
    ])
    db.stuck = true
    await blocked(other, b('c'), true)
    const state = (globalThis as unknown as Record<symbol, Map<string, { unclosed: { intent: number; wrote: boolean }[] }>>)[
      Symbol.for('vault-viewer.history-capture')
    ].get(path.resolve(v.dir))!
    state.unclosed.unshift({ intent: ids[0], wrote: false }, { intent: ids[1], wrote: true })
    reopen()
    // Falham a transação de todas e, já uma a uma, a terceira: a corrompida e a boa saíram da lista.
    let n = 0
    const at = db.calls
    vi.spyOn(db, 'failing', 'get').mockImplementation(() => db.calls - at === 4 && ++n > 0)
    flushCaptures(v.dir)
    expect(n).toBe(1)
    expect(state.unclosed).toHaveLength(1)
    expect(history()).toEqual([external('a'), app('b')])
    expect(history(other)).toEqual([external('a')])
    clock += PAUSE_MS + 1
    flushCaptures(v.dir)
    expect(state.unclosed).toEqual([])
    expect(history(other)).toEqual([external('a'), app('c')])
  })

  it('banco em que toda nota falha: tenta cada uma, com um aviso por vault a cada 30 s', async () => {
    const attempt = (dir = v.dir) => captured(dir, NOTE, b('a'), b('b'), APP, async () => true)
    db.failing = true
    db.code = 'SQLITE_CORRUPT'
    db.calls = 0
    for (let i = 0; i < 5; i++) expect(await attempt()).toBe(true)
    expect(db.calls).toBe(5)
    expect(historyWarnings()).toHaveLength(1)
    // Uma captura que dá certo no meio não libera outro aviso.
    db.failing = false
    await attempt()
    db.failing = true
    clock += PAUSE_MS - 1
    await attempt()
    expect(historyWarnings()).toHaveLength(1)
    clock += 1
    await attempt()
    expect(historyWarnings()).toHaveLength(2)
    await attempt(makeVault(root, 'w').dir)
    expect(historyWarnings()).toHaveLength(3)
  })

  it('uma trava depois dela ainda pausa, e avisa', async () => {
    const attempt = () => captured(v.dir, NOTE, b('a'), b('b'), APP, async () => true)
    db.failing = true
    db.code = 'SQLITE_CORRUPT'
    await attempt()
    db.code = 'SQLITE_BUSY'
    db.calls = 0
    for (let i = 0; i < 3; i++) await attempt()
    expect(db.calls).toBe(1)
    expect(historyWarnings()).toHaveLength(2)
  })
})

describe('fechar depois', () => {
  const later = (p: string, before: string, after: string, write: () => Promise<boolean>) =>
    captured(v.dir, p, b(before), b(after), APP, write, 'later')

  it('a captura seguinte fecha a anterior na mesma transação, e flushCaptures fecha a última', async () => {
    db.calls = 0
    await later('A', 'a', 'b', async () => true)
    await later('B', 'a', 'b', async () => false)
    await later('B', 'x', 'y', async () => true)
    expect(db.calls).toBe(3)
    flushCaptures(v.dir)
    flushCaptures(v.dir)
    expect(db.calls).toBe(4)
    expect(history('A')).toEqual([external('a'), app('b')])
    expect(history('B')).toEqual([external('a'), external('x'), app('y')])
  })

  it('a transação que falha não perde o que ia fechar', async () => {
    await later('A', 'a', 'b', async () => true)
    db.failing = true
    flushCaptures(v.dir)
    expect(historyWarnings()).toHaveLength(1)
    db.failing = false
    clock += PAUSE_MS
    flushCaptures(v.dir)
    expect(history('A')).toEqual([external('a'), app('b')])
  })
})

describe('nota que só mudou de grafia antes da escrita', () => {
  const NEW = 'Notes/my note'
  const seedOld = (...paths: string[]) => {
    for (const p of paths) withHistory(v.dir, h => h.record(p, b('a'), { source: 'baseline' }))
  }
  const write = (p: string) => captured(v.dir, p, b('a'), b('b'), APP, async () => true)

  it.each([
    ['caixa', NOTE, NEW],
    ['acento', 'Notes/A\u00e7\u00e3o', 'Notes/Ac\u0327a\u0303o'],
  ])('%s: o histórico segue com a nota', async (_name, from, to) => {
    seedOld(from)
    v.write(`${to}.md`, 'a')
    await write(to)
    expect(history(to).map(x => [x.text, x.source])).toEqual([['a', 'baseline'], ['a', 'external'], ['b', 'app']])
    expect(history(from)).toEqual([])
  })

  it('escrita anterior sem confirmação: a origem dela segue com a nota', async () => {
    await captured(v.dir, NOTE, b('0'), b('a'), APP, async () => true, 'later')
    // Outro processo: a intenção só existe no banco.
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('vault-viewer.history-capture')]
    v.write(`${NEW}.md`, 'a')
    await write(NEW)
    expect(history(NEW)).toEqual([external('0'), external('0'), app('a'), app('b')])
  })

  it('a grafia antiga ainda existe no disco: são duas notas', async () => {
    seedOld(NOTE)
    v.write(`${NOTE}.md`, 'a')
    // O disco com a grafia antiga: num que não diferencia caixa, `NEW` abre o mesmo arquivo.
    await write(NEW)
    expect(history(NOTE)).toHaveLength(1)
    expect(history(NEW)).toEqual([external('a'), app('b')])
  })

  it('duas grafias antigas sumidas: na dúvida, nenhuma continua', async () => {
    seedOld(NOTE, 'notes/My Note')
    v.write(`${NEW}.md`, 'a')
    await write(NEW)
    expect(history(NEW)).toHaveLength(2)
    expect(history(NOTE)).toHaveLength(1)
  })

  it('caminho que já tem histórico não recebe o de outra grafia', async () => {
    seedOld(NOTE, NEW)
    v.write(`${NEW}.md`, 'a')
    await write(NEW)
    expect(history(NEW).map(x => x.source)).toEqual(['baseline', 'app'])
    expect(history(NOTE)).toHaveLength(1)
  })
})

describe('comentário', () => {
  const COMMENT = b('---\nnote_type: comment\nparent: "[[Mother]]"\n---\noi')

  it.each([
    ['antes', COMMENT, b('b')],
    ['depois', b('a'), COMMENT],
  ])('%s: captured escreve e não guarda nada', async (_name, before, after) => {
    expect(await captured(v.dir, NOTE, before, after, APP, async () => true)).toBe(true)
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
    expect(historyWarnings()).toEqual([])
  })

  it.each([
    ['antes', COMMENT, b('b')],
    ['depois', b('a'), COMMENT],
    ['depois, sem arquivo antes', null, COMMENT],
  ])('%s: capturedStrict recusa com um erro próprio, que não é o de banco indisponível', async (_name, before, after) => {
    const write = vi.fn(async () => true)
    const refused = capturedStrict(v.dir, NOTE, before, after, APP, write)
    await expect(refused).rejects.toBeInstanceOf(NotHistoryNote)
    await expect(refused).rejects.not.toBeInstanceOf(HistoryUnavailable)
    expect(write).not.toHaveBeenCalled()
  })
})

const BASE = 'Notes/My Base.base'
const seeded = (i: number) => noteText(`status: todo\nrating: ${i}\n`)

// Uma base com 3 notas, já no build.
async function seed(): Promise<void> {
  v.write(BASE, 'filters:\n  and:\n    - file.inFolder("Games")\nviews:\n  - type: table\n    name: T\n')
  for (const i of [1, 2, 3]) v.write(`Games/N${i}.md`, seeded(i))
  await buildVault(v.vault)
}

describe('editProperty', () => {
  const N = 'Games/N1'
  const edit = (value: string, expected = 'todo', p = N) =>
    editProperty(v.vault, { path: p, key: 'status', value, expected, confirm: false, username: 'ana' })

  beforeEach(seed)

  it('guarda antes e depois, com os bytes exatos e quem editou; a segunda edição só o depois', async () => {
    await edit('done')
    const first = v.read(`${N}.md`)
    expect(history(N)).toEqual([external(seeded(1)), app(first)])
    await edit('late', 'done')
    expect(history(N)).toEqual([external(seeded(1)), app(first), app(v.read(`${N}.md`))])
  })

  it.each(['EIO', 'ENOENT'])('a troca chega ao disco com %s: a edição vale, e a versão entra com quem editou', async code => {
    const rename = fsp.rename
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to)
      if (String(to).endsWith('N1.md')) throw Object.assign(new Error('rede'), { code })
    })
    expect(await edit('done')).toMatchObject({ wrote: true, property: { value: 'done' } })
    expect(v.read(`${N}.md`)).toContain('status: "done"')
    expect(history(N)).toEqual([external(seeded(1)), app(v.read(`${N}.md`))])
  })

  it('valor igual não gera versão', async () => {
    expect((await edit('todo')).wrote).toBe(false)
    expect(fs.existsSync(historyFile(v.dir))).toBe(false)
  })

  it('troca que perde a corrida: só o que esteve no disco vira versão', async () => {
    const other = noteText('status: todo\nrating: 100\n')
    propertyHooks.beforeCommit = () => {
      propertyHooks.beforeCommit = () => {}
      v.write(`${N}.md`, other)
    }
    await edit('done')
    const final = v.read(`${N}.md`)
    expect(final).toContain('rating: 100')
    expect(history(N)).toEqual([external(seeded(1)), external(other), app(final)])
  })

  it.runIf(process.platform === 'win32')('o caminho guardado é o do disco, não o pedido', async () => {
    await edit('done', 'todo', 'games/n1')
    expect(history(N)).toHaveLength(2)
    expect(history('games/n1')).toEqual([])
  })

  it('histórico corrompido: a edição termina e sai aviso', async () => {
    corrupt()
    expect((await edit('done')).wrote).toBe(true)
    expect(v.read(`${N}.md`)).toContain('done')
    expect(historyWarnings()).toHaveLength(1)
  })
})

describe('operação em massa', () => {
  const NOTES = ['Games/N1', 'Games/N2', 'Games/N3']
  const pendingPath = () => path.join(root, 'data', 'v', 'pending-operation.json')
  const pending = () => JSON.parse(fs.readFileSync(pendingPath(), 'utf8'))
  const start = () =>
    startOperation(v.vault, BASE, { kind: 'delete', key: 'status' }, { confirmedLost: 1000, username: 'ana' })
  const operation = (p: string, operationId: string | null, username = 'ana') => ({
    text: v.read(`${p}.md`), source: 'operation', username, operationId,
  })

  // Para a operação com a primeira nota gravada e devolve o `id` dela.
  async function interrupted(): Promise<string> {
    opHooks.beforeNote = p => {
      if (p === NOTES[1]) throw new Error('caiu')
    }
    await start()
    await operationDone('v').catch(() => undefined)
    opHooks.beforeNote = () => {}
    agePending(root, 'v')
    forgetOpsState()
    return pending().id
  }

  beforeEach(seed)

  it('cada nota ganha o par antes/depois, todas com o mesmo operationId', async () => {
    let id = ''
    opHooks.beforeNote = () => {
      id = pending().id
    }
    await start()
    expect((await operationDone('v')).state).toBe('done')
    expect(id).not.toBe('')
    NOTES.forEach((p, i) => expect(history(p)).toEqual([external(seeded(i + 1)), operation(p, id)]))
  })

  it('retomada por outro processo: mantém o id, com quem pediu a rodada', async () => {
    const id = await interrupted()
    await continueOperation(v.vault, { confirmedLost: 1000, username: 'bia' })
    expect((await operationDone('v')).state).toBe('done')
    expect(NOTES.map(p => history(p)[1])).toEqual([
      operation(NOTES[0], id), operation(NOTES[1], id, 'bia'), operation(NOTES[2], id, 'bia'),
    ])
  })

  // O id é sempre o da pessoa do `username` da versão.
  it.each([
    ['por outra conta', { username: 'bia', userUid: 'uid-bia' }, ['bia', 'uid-bia']],
    ['por quem não informa o id (o script)', { username: 'script' }, ['script', null]],
    ['sem dizer quem', {}, ['ana', 'uid-ana']],
  ])('continuada %s: o id da conta acompanha o nome', async (_, by, want) => {
    opHooks.beforeNote = p => {
      if (p === NOTES[1]) throw new Error('caiu')
    }
    await startOperation(v.vault, BASE, { kind: 'delete', key: 'status' }, { confirmedLost: 1000, username: 'ana', userUid: 'uid-ana' })
    await operationDone('v').catch(() => undefined)
    opHooks.beforeNote = () => {}
    agePending(root, 'v')
    forgetOpsState()
    expect(pending()).toMatchObject({ username: 'ana', userUid: 'uid-ana' })
    await continueOperation(v.vault, { confirmedLost: 1000, ...by })
    expect((await operationDone('v')).state).toBe('done')
    expect(NOTES.map(p => readHistory(v.dir, h => h.last(p))).map(x => [x!.username, x!.userUid])).toEqual([['ana', 'uid-ana'], want, want])
    expect(readHistory(v.dir, h => h.operations())).toMatchObject([{ username: 'ana', userUid: 'uid-ana' }])
  })

  it('pendência antiga, sem id: guarda sem operationId, com quem começou', async () => {
    await interrupted()
    const p = pending()
    delete p.id
    fs.writeFileSync(pendingPath(), JSON.stringify(p))
    await continueOperation(v.vault, { confirmedLost: 1000 })
    expect((await operationDone('v')).state).toBe('done')
    expect(history(NOTES[1])).toEqual([external(seeded(2)), operation(NOTES[1], null)])
  })

  it('nota que muda na hora da troca: o antes do par é o que a operação substituiu', async () => {
    const other = noteText('status: other\nrating: 100\n')
    opHooks.beforeCommit = p => {
      if (p !== NOTES[0]) return
      opHooks.beforeCommit = () => {}
      v.write(`${p}.md`, other)
    }
    await start()
    await operationDone('v')
    expect(history(NOTES[0]).map(x => x.text)).toEqual([seeded(1), other, v.read(`${NOTES[0]}.md`)])
    expect(history(NOTES[0]).map(x => x.source)).toEqual(['external', 'external', 'operation'])
  })

  it.runIf(process.platform === 'win32')('nota que mudou de caixa no meio: vale o caminho do disco', async () => {
    opHooks.beforeNote = p => {
      if (p === NOTES[0]) fs.renameSync(path.join(v.dir, 'Games', 'N1.md'), path.join(v.dir, 'Games', 'n1.md'))
    }
    await start()
    await operationDone('v')
    expect(history('Games/n1')).toHaveLength(2)
    expect(history(NOTES[0])).toEqual([])
  })

  it('histórico corrompido: a operação termina e saem avisos', async () => {
    corrupt()
    await start()
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    for (const p of NOTES) expect(v.read(`${p}.md`)).not.toContain('status')
    // Um da varredura de antes, e um só da operação.
    expect(historyWarnings()).toHaveLength(2)
  })

  it('banco preso: uma tentativa para a operação inteira', async () => {
    db.failing = true
    db.calls = 0
    await start()
    expect(await operationDone('v')).toMatchObject({ state: 'done', failures: [] })
    expect(db.calls).toBe(1)
  })

  it('N notas gravadas custam N + 5 transações: o fecho da última e as 4 do registro da operação', async () => {
    db.calls = 0
    await start()
    await operationDone('v')
    expect(db.calls).toBe(NOTES.length + 5)
  })

  it('a rodada que lança também fecha a última nota gravada', async () => {
    await interrupted()
    expect(history(NOTES[0]).map(x => x.source)).toEqual(['external', 'operation'])
  })

  it('nota que não se grava não deixa a anterior aberta', async () => {
    v.write(`${NOTES[1]}.md`, noteText('rating: 2\n'))
    let seen: unknown[] = []
    opHooks.beforeNote = p => {
      if (p === NOTES[2]) seen = history(NOTES[0]).map(x => x.source)
    }
    await start()
    await operationDone('v')
    expect(seen).toEqual(['external', 'operation'])
  })
})
