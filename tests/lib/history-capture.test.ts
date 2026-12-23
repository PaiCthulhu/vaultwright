import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import type { RebuildResult } from '@/lib/rebuild'

vi.mock('@/lib/rebuild', async importActual => ({
  ...(await importActual<typeof import('@/lib/rebuild')>()),
  runRebuild: (): Promise<RebuildResult> => Promise.resolve({ ok: true, output: '' }),
}))

import { buildVault } from '@/builder/pipeline'
import { captured, capturedStrict, isHistoryNote } from '@/lib/history-capture'
import { HistoryUnavailable, closeHistory, historyFile, withHistory, type VersionMeta } from '@/lib/history-store'
import { continueOperation, opHooks, operationDone, startOperation } from '@/lib/property-ops'
import { editProperty, propertyHooks } from '@/lib/property-store'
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
})

const NOTE = 'Notes/My Note'
const APP: VersionMeta = { source: 'app', username: 'ana' }
const b = (s: string) => Buffer.from(s, 'utf8')

let root: string
let v: TestVault
let warn: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  forgetOpsState()
  root = makeRoot()
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  vi.spyOn(console, 'log').mockImplementation(() => {})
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

  it('capturedStrict recusa: o estado atual não ficaria guardado', async () => {
    const write = vi.fn(async () => true)
    await expect(capturedStrict(v.dir, NOTE, COMMENT, b('b'), APP, write)).rejects.toBeInstanceOf(HistoryUnavailable)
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
    expect(historyWarnings()).toHaveLength(3)
  })
})
