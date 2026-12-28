import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest'
import { randomBytes } from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import Database from 'better-sqlite3'
import type { VaultConfig } from '@/types'

const config = vi.hoisted(() => ({ vaults: [] as { slug: string; path: string }[] }))
vi.mock('@/lib/vault-config', () => ({
  getVaultBySlug: (slug: string) => config.vaults.find(v => v.slug === slug),
  getAllVaultSlugs: () => config.vaults.map(v => v.slug),
}))
// O store de verdade, com `withHistory` trocável para simular um lote que falha.
vi.mock('@/lib/history-store', async original => {
  const store = await original<typeof import('@/lib/history-store')>()
  return { ...store, withHistory: vi.fn(store.withHistory) }
})

import { HistoryUnavailable, closeHistory, historyFile, withHistory, type HistoryDb } from '@/lib/history-store'
import { RETRY_MS, SETTLE_MS, SWEEP_EVERY_MS, requestSweep, startHistorySweeps, sweepVault } from '@/lib/history-sweep'
import { runRebuild } from '@/lib/rebuild'
import { breakPages } from './history-corrupt'

let root: string
let vault: string
let warn: MockInstance<typeof console.warn>

// As notas dos testes acabaram de ser gravadas: para a varredura, já se passaram 10 s.
const later = () => Date.now() + 10_000
const NOTHING = { recorded: 0, deleted: 0, renamed: 0, unsettled: 0 }

const vaultOf = (slug: string, dir: string) => ({ slug, path: dir }) as VaultConfig
const sweep = (now: () => number = later) => sweepVault(vaultOf('test-vault', vault), now)
const file = (note: string) => path.join(vault, ...`${note}.md`.split('/'))
function put(note: string, text: string): void {
  fs.mkdirSync(path.dirname(file(note)), { recursive: true })
  fs.writeFileSync(file(note), text)
}
const db = <T>(fn: (h: HistoryDb) => T): T => withHistory(vault, fn)
// Do mais velho para o mais novo; `null` = a marca de apagada.
const story = (note: string) =>
  db(h =>
    h.versions(note, { limit: 100 }).versions.reverse()
      .map(v => [v.source, v.hash === null ? null : h.content(v.hash).toString('utf8')]),
  )
const live = () => db(h => h.live().map(n => n.path)).sort()

// Roda `act` no meio da varredura, logo antes de ela ler o n-ésimo arquivo, com os nomes já lidos.
function onRead(n: number, act: (read: string[]) => void): void {
  const original = fsp.readFile
  const read: string[] = []
  vi.spyOn(fsp, 'readFile').mockImplementation((async (p: string) => {
    if (read.length === n - 1) act([...read])
    read.push(path.basename(p, '.md'))
    return original(p)
  }) as never)
}

// Roda `act` entre a listagem do vault e o primeiro stat de uma nota.
function onFirstStat(act: () => void): void {
  const original = fsp.stat
  let done = false
  vi.spyOn(fsp, 'stat').mockImplementation((async (p: string) => {
    if (!done && p.endsWith('.md')) {
      done = true
      act()
    }
    return original(p)
  }) as never)
}

// Confirmar uma intenção descartada não faz nada; a tentativa é desfeita com a transação.
function isOpen(note: string, intent: number): boolean {
  let kept = false
  try {
    db(h => {
      h.confirmIntent(intent)
      kept = h.last(note)?.source === 'app'
      throw new Error('desfaz')
    })
  } catch { /* desfeito */ }
  return kept
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'history-sweep-')))
  vault = path.join(root, 'vault')
  fs.mkdirSync(vault)
  config.vaults = []
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  closeHistory()
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('sweepVault', () => {
  it('a primeira grava a linha de base; a segunda não lê nem grava nada', async () => {
    put('A', 'a')
    put('Notes/B', 'b')
    put('Notes/Ação', 'c')
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 3 })
    expect(story('Notes/Ação')).toEqual([['baseline', 'c']])
    const read = vi.spyOn(fsp, 'readFile')
    expect(await sweep()).toEqual(NOTHING)
    expect(read).not.toHaveBeenCalled()
  })

  it('edição e nota nova feitas por fora entram como external', async () => {
    put('A', 'a')
    await sweep()
    put('A', 'a2')
    put('B', 'b')
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 2 })
    expect(story('A')).toEqual([['baseline', 'a'], ['external', 'a2']])
    expect(story('B')).toEqual([['external', 'b']])
  })

  it('arquivo regravado com o mesmo conteúdo: relê uma vez só', async () => {
    put('A', 'a')
    await sweep()
    put('A', 'a')
    const read = vi.spyOn(fsp, 'readFile')
    expect(await sweep()).toEqual(NOTHING)
    expect(await sweep()).toEqual(NOTHING)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('arquivo com menos de 2 s não é lido e conta em unsettled', async () => {
    put('A', 'a')
    const read = vi.spyOn(fsp, 'readFile')
    expect(await sweep(Date.now)).toEqual({ ...NOTHING, unsettled: 1 })
    expect(read).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(vault, '.vaultwright'))).toBe(false)
    expect(await sweep()).toMatchObject({ recorded: 1, unsettled: 0 })
  })

  it('mtime no futuro não deixa a nota esperando para sempre', async () => {
    put('A', 'a')
    const future = new Date(Date.now() + 86_400_000)
    fs.utimesSync(file('A'), future, future)
    expect(await sweep()).toMatchObject({ recorded: 1, unsettled: 0 })
  })

  it('arquivo que muda durante a leitura não é guardado', async () => {
    put('A', 'a')
    const original = fsp.readFile
    vi.spyOn(fsp, 'readFile').mockImplementationOnce((async (p: string) => {
      const bytes = await original(p)
      put('A', 'outro texto')
      return bytes
    }) as never)
    expect(await sweep()).toEqual({ ...NOTHING, unsettled: 1 })
    expect(await sweep()).toMatchObject({ recorded: 1 })
    expect(story('A')).toEqual([['baseline', 'outro texto']])
  })

  it('o app grava uma nota já lida antes de o lote entrar: o conteúdo velho não volta por cima', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    put('A', 'a2')
    put('B', 'b2')
    let done = ''
    onRead(2, ([first]) => {
      done = first
      const old = fs.readFileSync(file(first))
      db(h => {
        const id = h.openIntent(first, old, Buffer.from('do app'), { source: 'app', username: 'ana' })
        put(first, 'do app')
        h.confirmIntent(id)
      })
    })
    expect(await sweep()).toMatchObject({ recorded: 1, unsettled: 1 })
    await sweep()
    expect(story(done).map(([source]) => source)).toEqual(['baseline', 'external', 'app'])
  })

  it('nota apagada ganha a marca, uma vez só, e volta quando o arquivo volta', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.unlinkSync(file('A'))
    expect(await sweep()).toEqual({ ...NOTHING, deleted: 1 })
    expect(await sweep()).toEqual(NOTHING)
    put('A', 'a')
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 1 })
    expect(story('A')).toEqual([['baseline', 'a'], ['external', null], ['external', 'a']])
  })

  it('nota que reaparece antes da marca não é dada como apagada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.unlinkSync(file('A'))
    put('B', 'b2')
    onRead(1, () => put('A', 'de volta'))
    expect(await sweep()).toMatchObject({ recorded: 1, deleted: 0 })
    expect(live()).toEqual(['A', 'B'])
  })

  it('vault que some do lugar no meio da varredura não marca nada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.unlinkSync(file('A'))
    put('B', 'b2')
    // Um disco desmontado deixa a pasta do ponto de montagem vazia.
    onRead(1, () => fs.unlinkSync(file('B')))
    expect(await sweep()).toMatchObject({ recorded: 0, deleted: 0 })
    expect(live()).toEqual(['A', 'B'])
  })

  it('renomear e mover mantêm o histórico', async () => {
    put('A', 'a')
    put('Notes/B', 'b')
    await sweep()
    fs.renameSync(file('A'), file('Notes/A2'))
    fs.renameSync(path.join(vault, 'Notes'), path.join(vault, 'Pasta'))
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 2 })
    expect(live()).toEqual(['Pasta/A2', 'Pasta/B'])
    expect(story('Pasta/A2')).toEqual([['baseline', 'a'], ['external', 'a']])
    expect(await sweep()).toEqual(NOTHING)
  })

  it('a antiga volta antes do rename: são duas notas, cada uma com o seu histórico', async () => {
    put('A', 'a')
    await sweep()
    fs.renameSync(file('A'), file('B'))
    onRead(1, () => put('A', 'a'))
    // A antiga não estava na listagem: conta para a varredura seguinte, que não acha nada a fazer.
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 1, unsettled: 1 })
    expect(await sweep()).toEqual(NOTHING)
    expect(live()).toEqual(['A', 'B'])
    expect(story('A')).toEqual([['baseline', 'a']])
  })

  it('a nova muda antes do rename: nada é decidido, e a antiga não é dada como apagada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.renameSync(file('A'), file('A2'))
    fs.renameSync(file('B'), file('B2'))
    let changed = ''
    onRead(2, ([first]) => {
      changed = first
      const st = fs.statSync(file(first))
      fs.utimesSync(file(first), st.atime, new Date(st.mtimeMs - 5000))
    })
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 1, unsettled: 1 })
    expect(live()).toContain(changed.slice(0, 1))
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 1 })
    expect(live()).toEqual(['A2', 'B2'])
  })

  it('renomeada há menos de 2 s: não marca a antiga como apagada e acerta na varredura seguinte', async () => {
    put('A', 'a')
    put('B', 'outra nota')
    await sweep()
    fs.renameSync(file('A'), file('A2'))
    const soon = new Date()
    fs.utimesSync(file('A2'), soon, soon)
    expect(await sweep(Date.now)).toEqual({ ...NOTHING, unsettled: 1 })
    expect(live()).toEqual(['A', 'B'])
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 1 })
  })

  it('nota nova de outro tamanho, ainda recente, não segura a marca de apagada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.unlinkSync(file('A'))
    put('C', 'nota de outro tamanho')
    expect(await sweep(Date.now)).toEqual({ ...NOTHING, deleted: 1, unsettled: 1 })
  })

  it.each([
    ['a caixa', 'My Note', 'my note'],
    ['a forma do acento', 'A\u00e7\u00e3o', 'Ac\u0327a\u0303o'],
  ])('mudar só %s do nome é renomear, mesmo com o texto mudado', async (_what, from, to) => {
    put(from, 'a')
    put('Same', 'a2')
    await sweep()
    fs.renameSync(file(from), file(to))
    put(to, 'a2')
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 1, recorded: 1 })
    expect(live()).toEqual(['Same', to].sort())
    expect(story(to)).toEqual([['baseline', 'a'], ['external', 'a'], ['external', 'a2']])
  })

  it('renomeada entre a listagem e o stat: a seguinte decide, e o histórico continua', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    onFirstStat(() => {
      fs.renameSync(file('A'), file('A2'))
      fs.renameSync(file('B'), file('B2'))
    })
    expect(await sweep()).toEqual({ ...NOTHING, unsettled: 2 })
    expect(live()).toEqual(['A', 'B'])
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 2 })
    expect(story('A2')).toEqual([['baseline', 'a'], ['external', 'a']])
  })

  it('link .md quebrado não segura a marca de apagada nem pede outra varredura', async () => {
    put('A', 'a')
    put('B', 'b')
    fs.symlinkSync(path.join(root, 'ausente'), file('Quebrado'), 'junction')
    await sweep()
    fs.unlinkSync(file('A'))
    expect(await sweep()).toEqual({ ...NOTHING, deleted: 1 })
    expect(await sweep()).toEqual(NOTHING)
  })

  it('nota escondida com o mesmo conteúdo não impede o rename de outra', async () => {
    put('A', 'igual')
    put('Oculta/B', 'igual')
    await sweep()
    fs.writeFileSync(path.join(vault, '.viewerignore'), 'Oculta/\n')
    fs.renameSync(file('A'), file('A2'))
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 1 })
    expect(live()).toEqual(['A2', 'Oculta/B'])
  })

  it('dois arquivos iguais que somem com dois iguais que aparecem não viram rename', async () => {
    for (const n of ['A', 'B']) put(n, 'igual')
    put('C', 'c')
    await sweep()
    fs.renameSync(file('A'), file('X'))
    fs.renameSync(file('B'), file('Y'))
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 2, deleted: 2 })
  })

  it('renomear para um caminho que já teve histórico: a nota segue lá e a antiga fica apagada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.unlinkSync(file('B'))
    await sweep()
    fs.renameSync(file('A'), file('B'))
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 1, deleted: 1 })
    expect(story('B')).toEqual([['baseline', 'b'], ['external', null], ['external', 'a']])
  })

  it('pasta esvaziada não marca nada', async () => {
    put('A', 'a')
    await sweep()
    fs.unlinkSync(file('A'))
    expect(await sweep()).toEqual(NOTHING)
    expect(live()).toEqual(['A'])
  })

  it('vault cuja pasta não existe, ou sem notas: nada é criado', async () => {
    expect(await sweep()).toEqual(NOTHING)
    expect(fs.readdirSync(vault)).toEqual([])
    fs.rmdirSync(vault)
    expect(await sweep()).toEqual(NOTHING)
    expect(fs.existsSync(vault)).toBe(false)
  })

  it('.viewerignore, _comments/ e comentário solto ficam fora', async () => {
    put('A', 'a')
    put('Oculta/B', 'b')
    put('_comments/c', 'c')
    put('Solto', '---\nnote_type: comment\nparent: "[[A]]"\n---\noi')
    fs.writeFileSync(path.join(vault, '.viewerignore'), 'Oculta/\n')
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 1 })
    expect(live()).toEqual(['A'])
    // O comentário já visto também não é relido.
    const read = vi.spyOn(fsp, 'readFile')
    await sweep()
    expect(read).not.toHaveBeenCalled()
  })

  it('nota escondida depois pelo .viewerignore não é dada como apagada', async () => {
    put('A', 'a')
    put('Oculta/B', 'b')
    await sweep()
    fs.writeFileSync(path.join(vault, '.viewerignore'), 'Oculta/\n')
    expect(await sweep()).toEqual(NOTHING)
    expect(live()).toEqual(['A', 'Oculta/B'])
  })

  it('nota ilegível é um aviso sem caminho absoluto; as outras entram e ela não é apagada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    put('A', 'a2')
    put('B', 'b2')
    const original = fsp.readFile
    vi.spyOn(fsp, 'readFile').mockImplementation((async (p: string) => {
      if (path.basename(p) === 'A.md') throw Object.assign(new Error(`EIO: ${p}`), { code: 'EIO' })
      return original(p)
    }) as never)
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 1 })
    expect(live()).toEqual(['A', 'B'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0].join(' ')).toMatch(/^\[history\].*EIO/)
    expect(warn.mock.calls[0].join(' ')).not.toContain(root)
  })

  it('lote que falha é um aviso, o seguinte entra, e a próxima varredura guarda o que faltou', async () => {
    for (let i = 0; i < 25; i++) put(`N${i}`, `n${i}`)
    vi.mocked(withHistory).mockImplementationOnce(() => {
      throw new HistoryUnavailable({ code: 'SQLITE_FULL' })
    })
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 5 })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0].join(' ')).toMatch(/^\[history\].*SQLITE_FULL/)
    expect(await sweep()).toEqual({ ...NOTHING, recorded: 20 })
  })

  it('rename cujo lote falha não vira nota apagada', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    fs.renameSync(file('A'), file('A2'))
    const { withHistory: real } = await vi.importActual<typeof import('@/lib/history-store')>('@/lib/history-store')
    vi.mocked(withHistory).mockImplementationOnce(real).mockImplementationOnce(() => {
      throw new HistoryUnavailable({ code: 'SQLITE_BUSY' })
    })
    expect(await sweep()).toEqual(NOTHING)
    expect(live()).toEqual(['A', 'B'])
    expect(await sweep()).toEqual({ ...NOTHING, renamed: 1 })
  })

  describe('um conteúdo guardado com a página corrompida', () => {
    const big = randomBytes(40_000)
    beforeEach(async () => {
      put('A', 'a')
      fs.writeFileSync(file('Big'), big)
      await sweep()
      breakPages(vault, big)
    })
    const bigStory = (note: string) => db(h => h.versions(note, { limit: 100 }).versions.map(v => v.hash !== null))
    const expectOneWarning = () => {
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toMatch(/^\[history\] "test-vault": .*"Big/)
      expect(warn.mock.calls[0][0]).not.toContain(root)
    }

    it('as outras notas do lote ganham as versões já na primeira varredura', async () => {
      put('A', 'a2')
      put('B', 'b')
      fs.writeFileSync(file('Big'), big) // regravada igual: passa pelo conteúdo corrompido
      expect(await sweep()).toEqual({ ...NOTHING, recorded: 2 })
      expect(story('A')).toEqual([['baseline', 'a'], ['external', 'a2']])
      expect(story('B')).toEqual([['external', 'b']])
      expect(live()).toEqual(['A', 'B', 'Big'])
      expectOneWarning()
      expect(await sweep()).toEqual(NOTHING)
    })

    it('intenção vencida com o conteúdo corrompido: ela e as outras se fecham, sem aviso', async () => {
      const lostContent = randomBytes(40_000)
      db(h => {
        h.openIntent('A', Buffer.from('a'), lostContent, { source: 'app' })
        h.openIntent('A', Buffer.from('a'), Buffer.from('z'), { source: 'app' })
      })
      breakPages(vault, lostContent)
      const old = () => Date.now() + 120_000
      expect(await sweep(old)).toEqual(NOTHING)
      expect(await sweep(old)).toEqual(NOTHING)
      expect(warn).not.toHaveBeenCalled()
      closeHistory()
      const raw = new Database(historyFile(vault), { readonly: true })
      expect(raw.prepare('SELECT id FROM intents').all()).toEqual([])
      raw.close()
    })

    it('mais de um lote afetado não encerra a varredura', async () => {
      for (let i = 0; i < 45; i++) fs.writeFileSync(file(`Big${String(i).padStart(2, '0')}`), big)
      put('Z', 'z')
      expect(await sweep()).toEqual({ ...NOTHING, recorded: 1 })
      expect(story('Z')).toEqual([['external', 'z']])
      expectOneWarning()
    })

    it('renomeada: o histórico vai junto, e as outras entram', async () => {
      fs.renameSync(file('Big'), file('Moved'))
      put('A', 'a2')
      expect(await sweep()).toEqual({ ...NOTHING, recorded: 1, renamed: 1 })
      expect(live()).toEqual(['A', 'Moved'])
      expect(bigStory('Moved')).toEqual([true, true])
      expect(await sweep()).toEqual(NOTHING)
    })

    it('duas cópias dela no lugar: nenhuma é a continuação, e outra nota renomeada segue', async () => {
      fs.writeFileSync(file('Big1'), big)
      fs.renameSync(file('Big'), file('Big2'))
      fs.renameSync(file('A'), file('A2'))
      expect(await sweep()).toEqual({ ...NOTHING, renamed: 1 })
      expect(live()).toEqual(['A2', 'Big'])
      expectOneWarning()
    })

    it('as cópias dela não adiam a marca de outra nota apagada', async () => {
      db(h => h.record('SemStat', Buffer.from('s'), { source: 'app' })) // escrita do app, apagada antes da varredura
      fs.writeFileSync(file('Big1'), big)
      fs.renameSync(file('Big'), file('Big2'))
      expect(await sweep()).toEqual({ ...NOTHING, deleted: 1 })
      expect(live()).toEqual(['A', 'Big'])
    })

    it('apagada: ganha a marca', async () => {
      fs.rmSync(file('Big'))
      expect(await sweep()).toEqual({ ...NOTHING, deleted: 1 })
      expect(bigStory('Big')).toEqual([false, true])
    })

    it('trava no meio das tentativas uma a uma: para ali, sem insistir nas outras', async () => {
      put('A', 'a2')
      put('B', 'b')
      fs.writeFileSync(file('Big'), big)
      const corrupt = () => { throw new HistoryUnavailable({ code: 'SQLITE_CORRUPT' }) }
      const busy = () => { throw new HistoryUnavailable({ code: 'SQLITE_BUSY' }) }
      const real = vi.mocked(withHistory).getMockImplementation()!
      vi.mocked(withHistory).mockClear()
      vi.mocked(withHistory).mockImplementationOnce(real).mockImplementationOnce(corrupt).mockImplementationOnce(busy)
      expect(await sweep()).toEqual(NOTHING)
      expect(withHistory).toHaveBeenCalledTimes(3)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('SQLITE_BUSY')
    })
  })

  it('nota com intenção aberta sai com a meta dela', async () => {
    put('A', 'a')
    await sweep()
    db(h => h.openIntent('A', Buffer.from('a'), Buffer.from('a2'), { source: 'operation', username: 'ana', userUid: 'uid-ana', operationId: 'op1' }))
    put('A', 'a2')
    await sweep()
    expect(db(h => h.last('A'))).toMatchObject({ source: 'operation', username: 'ana', userUid: 'uid-ana', operationId: 'op1' })
    // E o antes e o depois entram na operação.
    const [pair] = db(h => h.operationNotes('op1').map(n => [n.path, `${h.content(n.before)}`, `${h.content(n.after)}`]))
    expect(pair).toEqual(['A', 'a', 'a2'])
  })

  it('intenção sem escrita só é descartada depois de 60 s, e não enquanto houver nota por ler', async () => {
    put('A', 'a')
    await sweep()
    const id = db(h => h.openIntent('A', Buffer.from('a'), Buffer.from('nunca'), { source: 'app' }))
    const open = () => isOpen('A', id)
    await sweep()
    expect(open()).toBe(true)
    put('B', 'b')
    const minute = Date.now() + 61_000
    fs.utimesSync(file('B'), new Date(minute), new Date(minute))
    expect(await sweep(() => minute)).toMatchObject({ unsettled: 1 })
    expect(open()).toBe(true)
    await sweep(() => minute + 10_000)
    expect(open()).toBe(false)
  })

  it('segunda gravação de uma operação, parada por mais de 60 s: a varredura expira a intenção e a confirmação guarda o par', async () => {
    const op = { source: 'operation', username: 'ana', operationId: 'op1' } as const
    put('A', 'a')
    await sweep()
    db(h => h.beginOperation({ id: 'op1', base: 'A.base', op: {}, plan: {}, username: 'ana', startedAt: 1 }))
    db(h => h.confirmIntent(h.openIntent('A', Buffer.from('a'), Buffer.from('b'), op)))
    put('A', 'b')
    const id = db(h => h.openIntent('A', Buffer.from('b'), Buffer.from('c'), op))
    await sweep(() => Date.now() + 70_000)
    // Só agora a escrita termina.
    put('A', 'c')
    db(h => h.confirmIntent(id))
    const [note] = db(h => h.operationNotes('op1'))
    expect(db(h => [note.before, note.after].map(hash => `${h.content(hash)}`))).toEqual(['a', 'c'])
    expect(note.mixed).toBe(false)
  })

  it('nota que some entre a listagem e o stat: as intenções ficam para a varredura seguinte', async () => {
    put('A', 'a')
    put('B', 'b')
    await sweep()
    const id = db(h => h.openIntent('A', Buffer.from('a'), Buffer.from('nunca'), { source: 'app' }))
    const minute = () => Date.now() + 70_000
    onFirstStat(() => fs.unlinkSync(file('B')))
    expect(await sweep(minute)).toEqual({ ...NOTHING, deleted: 1 })
    expect(isOpen('A', id)).toBe(true)
    await sweep(minute)
    expect(isOpen('A', id)).toBe(false)
  })

  it('duas varreduras ao mesmo tempo não duplicam', async () => {
    for (let i = 0; i < 30; i++) put(`N${i}`, `n${i}`)
    const first = await Promise.all([sweep(), sweep()])
    expect(first[0].recorded + first[1].recorded).toBe(30)
    put('N0', 'mudou')
    fs.renameSync(file('N1'), file('M1'))
    fs.unlinkSync(file('N2'))
    const [a, b] = await Promise.all([sweep(), sweep()])
    expect([a.recorded + b.recorded, a.renamed + b.renamed, a.deleted + b.deleted]).toEqual([1, 1, 1])
    expect(story('N0')).toHaveLength(2)
    expect(story('M1')).toHaveLength(2)
  })
})

describe('requestSweep e startHistorySweeps', () => {
  let stop: (() => void) | undefined
  const spawnFn = (() => { throw new Error('sem build') }) as never
  const add = (slug: string) => {
    const dir = path.join(root, slug)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'A.md'), 'a')
    config.vaults.push({ slug, path: dir })
    return dir
  }
  const versionsOf = (dir: string) =>
    fs.existsSync(historyFile(dir)) ? withHistory(dir, h => h.versions('A', { limit: 100 }).versions.length) : 0
  // O ctime de um arquivo novo é de agora: adianta só o relógio.
  const aheadBy = (ms: number) => {
    const real = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => real() + ms)
  }

  afterEach(() => {
    stop?.()
    stop = undefined
  })

  it('ao subir varre todos, e o erro de um vault não impede o outro', async () => {
    aheadBy(10_000)
    const bad = add('bad')
    const good = add('good')
    fs.writeFileSync(path.join(bad, '.vaultwright'), 'não é pasta')
    stop = startHistorySweeps()
    await vi.waitFor(() => expect(versionsOf(good)).toBe(1))
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1))
    expect(warn.mock.calls[0].join(' ')).toMatch(/^\[history\] "bad"/)
    expect(warn.mock.calls[0].join(' ')).not.toContain(root)
  })

  it('chamada de novo não liga nada em dobro', () => {
    const every = vi.spyOn(globalThis, 'setInterval')
    stop = startHistorySweeps()
    expect(startHistorySweeps()).toBe(stop)
    expect(every).toHaveBeenCalledTimes(1)
    expect(every.mock.calls[0][1]).toBe(SWEEP_EVERY_MS)
  })

  it('o pedido de build pede a varredura; parada, não pede mais', async () => {
    aheadBy(10_000)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    stop = startHistorySweeps()
    const dir = add('one')
    await runRebuild('one', { spawnFn })
    await vi.waitFor(() => expect(versionsOf(dir)).toBe(1))
    stop()
    const other = add('two')
    await runRebuild('two', { spawnFn })
    await new Promise(r => setTimeout(r, 50))
    expect(versionsOf(other)).toBe(0)
  })

  it('nota recente: uma só varredura a mais, depois do prazo', async () => {
    const dir = add('one')
    const waits = vi.spyOn(globalThis, 'setTimeout')
    const settle = () => waits.mock.calls.filter(c => c[1] === SETTLE_MS + 500)
    for (let i = 0; i < 5; i++) requestSweep('one')
    await vi.waitFor(() => expect(settle()).toHaveLength(1))
    expect(versionsOf(dir)).toBe(0)
    await vi.waitFor(() => expect(versionsOf(dir)).toBe(1), { timeout: 6000, interval: 100 })
    expect(settle()).toHaveLength(1)
  }, 10_000)

  // A nova tentativa sai na hora, para não esperar o prazo dela. Devolve quantas foram marcadas.
  const retryNow = () => {
    const real = globalThis.setTimeout
    let retries = 0
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== RETRY_MS) return real(fn, ms)
      retries++
      return real(fn, 0)
    }) as never)
    return () => retries
  }

  it.each([
    ['um lote que falha', () => vi.mocked(withHistory).mockImplementationOnce(() => { throw new HistoryUnavailable({ code: 'SQLITE_BUSY' }) })],
    ['uma varredura que lança', () => vi.spyOn(fsp, 'stat').mockRejectedValueOnce(Object.assign(new Error(root), { code: 'EIO' }))],
  ])('%s ganha uma nova tentativa, mais tarde', async (_what, fail) => {
    aheadBy(10_000)
    expect(RETRY_MS).toBeGreaterThan(SETTLE_MS + 500)
    const dir = add('one')
    const retries = retryNow()
    fail()
    requestSweep('one')
    await vi.waitFor(() => expect(versionsOf(dir)).toBe(1))
    expect(retries()).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('banco que nunca abre: uma tentativa a mais e para, até o próximo pedido', async () => {
    aheadBy(10_000)
    fs.writeFileSync(path.join(add('one'), '.vaultwright'), 'não é pasta')
    const retries = retryNow()
    requestSweep('one')
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2))
    await new Promise(r => setTimeout(r, 50))
    expect(warn).toHaveBeenCalledTimes(2)
    expect(retries()).toBe(1)
    requestSweep('one')
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(4))
    expect(retries()).toBe(2)
  })

  it('vault desconhecido não lança nem avisa', async () => {
    expect(() => requestSweep('ninguem')).not.toThrow()
    await new Promise(r => setTimeout(r, 20))
    expect(warn).not.toHaveBeenCalled()
  })
})
