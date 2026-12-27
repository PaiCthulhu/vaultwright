import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import { selectFirstPages } from '@/builder/first-pages'
import { MAX_CREATE } from '@/lib/note-create'
import { EventEmitter } from 'events'
import {
  runRebuild, getBuildState, onRebuildRequested, setRebuildRest, restFor, REBUILD_TIMEOUT_MS, REST_MIN_MS, type RebuildResult,
} from '@/lib/rebuild'

type FakeChild = EventEmitter & {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: () => void
}

// Fake spawn: every call is recorded and stays "running" until finish() is called.
// `throwOn[i]`: call i returns a child whose stdout.on throws that value. The throw happens
// inside buildOnce's Promise executor, after the spawn try, so that build rejects.
// `onSpawn(i)` runs during call i, before it returns: a request arriving while that build runs.
function makeSpawn(opts: { throwOn?: Record<number, unknown>; onSpawn?: (i: number) => void } = {}) {
  const calls: { slug: string; args: string[]; child: FakeChild }[] = []
  let running = 0
  let maxRunning = 0
  const spawnFn = ((_cmd: string, args: string[]) => {
    const i = calls.length
    const child = new EventEmitter() as FakeChild
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    const slug = args[args.length - 1]
    calls.push({ slug, args, child })
    opts.onSpawn?.(i)
    if (opts.throwOn && i in opts.throwOn) {
      const thrown = opts.throwOn[i]
      child.stdout.on = () => { throw thrown }
      return child
    }
    running++
    maxRunning = Math.max(maxRunning, running)
    return child
  }) as never
  const finish = (i: number, code = 0) => {
    running--
    calls[i].child.emit('close', code)
  }
  return { spawnFn, calls, finish, maxRunning: () => maxRunning }
}

const tick = () => new Promise((r) => setTimeout(r, 0))

describe('runRebuild', () => {
  // A falha de build vai para o log: o spy deixa a saída limpa e é o que os testes de log contam.
  let consoleError: MockInstance<typeof console.error>
  // Sem folga: estes testes tratam da fila e do log, e esperam o build extra colado no anterior.
  // A folga tem os testes dela, em 'folga entre builds'.
  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    setRebuildRest(() => 0)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    setRebuildRest(null)
  })

  // Linhas de log que citam o vault. Os testes de log usam cada um o seu slug, então um build
  // de outro teste que termine depois não entra na conta.
  const logLines = (slug: string) =>
    consoleError.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes(`"${slug}"`))

  it('dois pedidos simultâneos → 2 spawns em sequência, nunca em paralelo', async () => {
    const s = makeSpawn()
    const a = runRebuild('notes', { spawnFn: s.spawnFn })
    const b = runRebuild('notes', { spawnFn: s.spawnFn })
    expect(await b).toMatchObject({ ok: true, coalesced: true })
    expect(s.calls).toHaveLength(1)
    s.finish(0)
    expect(await a).toMatchObject({ ok: true })
    await tick()
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await tick()
    expect(s.maxRunning()).toBe(1)
  })

  it('cinco pedidos durante um build → só 1 build extra', async () => {
    const s = makeSpawn()
    const first = runRebuild('notes', { spawnFn: s.spawnFn })
    for (let i = 0; i < 5; i++) {
      expect(await runRebuild('notes', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    }
    s.finish(0)
    await first
    await tick()
    s.finish(1)
    await tick()
    expect(s.calls).toHaveLength(2)
  })

  it('vaults diferentes não se travam', async () => {
    const s = makeSpawn()
    const a = runRebuild('um', { spawnFn: s.spawnFn })
    const b = runRebuild('dois', { spawnFn: s.spawnFn })
    expect(s.calls.map((c) => c.slug)).toEqual(['um', 'dois'])
    s.finish(0)
    s.finish(1)
    expect(await a).toMatchObject({ ok: true })
    expect(await b).toMatchObject({ ok: true })
  })

  it('pedido coalescido com wait resolve com o resultado do build extra (sucesso)', async () => {
    const s = makeSpawn()
    const first = runRebuild('w', { spawnFn: s.spawnFn })
    const waiter = runRebuild('w', { spawnFn: s.spawnFn, wait: true })
    const waiter2 = runRebuild('w', { spawnFn: s.spawnFn, wait: true })
    let done = false
    void waiter.then(() => { done = true })
    s.finish(0)
    await first
    await tick()
    expect(done).toBe(false) // o primeiro build não cobre o pedido dele
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    const r = await waiter
    expect(r).toMatchObject({ ok: true })
    expect(r.coalesced).toBeUndefined()
    expect(await waiter2).toMatchObject({ ok: true })
  })

  it('pedido coalescido com wait resolve com o resultado do build extra (falha)', async () => {
    const s = makeSpawn()
    const first = runRebuild('wf', { spawnFn: s.spawnFn })
    const waiter = runRebuild('wf', { spawnFn: s.spawnFn, wait: true })
    s.finish(0)
    expect(await first).toMatchObject({ ok: true })
    await tick()
    s.finish(1, 1)
    expect(await waiter).toMatchObject({ ok: false })
  })

  it('falha do build volta ok:false e libera a trava', async () => {
    const s = makeSpawn()
    const a = runRebuild('x', { spawnFn: s.spawnFn })
    s.finish(0, 1)
    expect(await a).toMatchObject({ ok: false })
    const b = runRebuild('x', { spawnFn: s.spawnFn })
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    expect(await b).toMatchObject({ ok: true })
  })

  it('passa cada caminho de first como argumento próprio do spawn', async () => {
    const s = makeSpawn()
    const a = runRebuild('f1', { spawnFn: s.spawnFn, first: ['Pasta/A b', 'X'] })
    expect(s.calls[0].args.slice(-6)).toEqual(['--first', 'Pasta/A b', '--first', 'X', '--vault', 'f1'])
    s.finish(0)
    await a
  })

  it('a nota editada e o máximo de notas criadas com ela cabem na frente, até o builder', async () => {
    const first = Array.from({ length: MAX_CREATE + 1 }, (_, i) => `N${i}`)
    const s = makeSpawn()
    const a = runRebuild('f3', { spawnFn: s.spawnFn, first })
    expect(s.calls[0].args.filter((_, i, args) => args[i - 1] === '--first')).toEqual(first)
    // Juntados num build extra também.
    await runRebuild('f3', { spawnFn: s.spawnFn, first: [...first, 'Outra'] })
    expect(getBuildState('f3').first).toEqual(first)
    expect(selectFirstPages(first, first.map(path => ({ path, t: 0 })), null)).toEqual(first)
    s.finish(0)
    await a
    await tick()
    s.finish(1)
    await tick()
  })

  it('first dos pedidos juntados vai para o build extra, sem repetir', async () => {
    const s = makeSpawn()
    const a = runRebuild('f2', { spawnFn: s.spawnFn })
    await runRebuild('f2', { spawnFn: s.spawnFn, first: ['A'] })
    await runRebuild('f2', { spawnFn: s.spawnFn, first: ['B', 'A'] })
    expect(getBuildState('f2')).toMatchObject({ queued: true, first: ['A', 'B'] })
    s.finish(0)
    await a
    await tick()
    const args = s.calls[1].args
    expect(args.join('|')).toContain('--first|A|--first|B')
    expect(getBuildState('f2').first).toEqual([])
    s.finish(1)
    await tick()
  })

  it('getBuildState: running durante o build e lastAttemptStartedAt depois, mesmo com falha', async () => {
    const s = makeSpawn()
    expect(getBuildState('st')).toEqual({ running: null, queued: false, first: [], lastAttemptStartedAt: null })
    const before = Date.now()
    const a = runRebuild('st', { spawnFn: s.spawnFn })
    const during = getBuildState('st').running
    expect(during).not.toBeNull()
    expect(during!.startedAt).toBeGreaterThanOrEqual(before)
    s.finish(0, 1)
    await a
    await tick()
    const after = getBuildState('st')
    expect(after.running).toBeNull()
    expect(after.lastAttemptStartedAt).toBe(during!.startedAt)
  })

  it('duas cópias isoladas do módulo veem o mesmo estado', async () => {
    const s = makeSpawn()
    vi.resetModules()
    const m1 = await import('@/lib/rebuild')
    vi.resetModules()
    const m2 = await import('@/lib/rebuild')
    expect(m1).not.toBe(m2)
    const a = m1.runRebuild('g', { spawnFn: s.spawnFn })
    expect(m2.getBuildState('g').running).not.toBeNull()
    expect(await m2.runRebuild('g', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    expect(s.calls).toHaveLength(1)
    s.finish(0)
    await a
    await tick()
    s.finish(1)
    await tick()
  })

  describe('build que lança erro conta como build que falhou', () => {
    it('no primeiro build: resolve ok:false, solta a trava e o pedido seguinte builda na hora', async () => {
      const s = makeSpawn({ throwOn: { 0: new Error('stdout quebrado') } })
      const before = Date.now()
      expect(await runRebuild('rj1', { spawnFn: s.spawnFn })).toEqual({ ok: false, output: 'stdout quebrado' })
      const st = getBuildState('rj1')
      expect(st.running).toBeNull()
      expect(st.lastAttemptStartedAt).toBeGreaterThanOrEqual(before)
      const b = runRebuild('rj1', { spawnFn: s.spawnFn })
      expect(s.calls).toHaveLength(2)
      s.finish(1)
      expect(await b).toEqual({ ok: true, output: '' })
    })

    it('no primeiro build: o pedido que chegou durante ele ganha o build extra, com o first dele', async () => {
      let late: Promise<RebuildResult> | undefined
      const s = makeSpawn({
        throwOn: { 0: new Error('stdout quebrado') },
        onSpawn: (i) => {
          if (i === 0) late = runRebuild('rj4', { spawnFn: s.spawnFn, wait: true, first: ['Nova'] })
        },
      })
      expect(await runRebuild('rj4', { spawnFn: s.spawnFn })).toEqual({ ok: false, output: 'stdout quebrado' })
      await tick()
      expect(s.calls).toHaveLength(2)
      expect(s.calls[1].args.join('|')).toContain('--first|Nova')
      s.finish(1)
      expect(await late).toEqual({ ok: true, output: '' })
    })

    it('num build extra: quem esperava recebe ok:false e o pedido que chegou durante ele ganha o build dele', async () => {
      // Relógio que anda 1 s por leitura: sem ele os builds 0 e 1 começam no mesmo ms.
      let clock = 1_000_000
      vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1000))
      let late: Promise<RebuildResult> | undefined
      let extraStartedAt: number | undefined
      const s = makeSpawn({
        throwOn: { 1: new Error('stdout quebrado') },
        onSpawn: (i) => {
          if (i !== 1) return
          extraStartedAt = getBuildState('rj2').running!.startedAt
          late = runRebuild('rj2', { spawnFn: s.spawnFn, wait: true, first: ['Nova'] })
        },
      })
      const a = runRebuild('rj2', { spawnFn: s.spawnFn })
      const waiter = runRebuild('rj2', { spawnFn: s.spawnFn, wait: true })
      s.finish(0)
      expect(await a).toEqual({ ok: true, output: '' })
      expect(await waiter).toEqual({ ok: false, output: 'stdout quebrado' })
      // O build 2 já começou mas não terminou: o último que terminou é o que lançou erro.
      expect(getBuildState('rj2').lastAttemptStartedAt).toBe(extraStartedAt)
      await tick()
      expect(s.calls).toHaveLength(3)
      expect(s.calls[2].args.join('|')).toContain('--first|Nova')
      s.finish(2)
      expect(await late).toEqual({ ok: true, output: '' })
      await tick()
      const st = getBuildState('rj2')
      expect(st.running).toBeNull()
      expect(st.queued).toBe(false)
    })

    it('erro longo guarda só o fim no output, como o spawn que falha', async () => {
      const s = makeSpawn({ throwOn: { 0: new Error('a'.repeat(700) + 'FIM') } })
      expect(await runRebuild('rj5', { spawnFn: s.spawnFn })).toEqual({ ok: false, output: 'a'.repeat(597) + 'FIM' })
    })

    it('valor lançado que não é Error vira texto, e um que nem vira texto ainda dá ok:false', async () => {
      const s = makeSpawn({ throwOn: { 0: 'texto solto', 1: Object.create(null) } })
      expect(await runRebuild('rj3', { spawnFn: s.spawnFn })).toEqual({ ok: false, output: 'texto solto' })
      const r = await runRebuild('rj3', { spawnFn: s.spawnFn })
      expect(r.ok).toBe(false)
      expect(typeof r.output).toBe('string')
      expect(getBuildState('rj3').running).toBeNull()
    })
  })

  describe('falha de build sai no log uma vez, por build', () => {
    const stderr = (s: ReturnType<typeof makeSpawn>, i: number, text: string) =>
      s.calls[i].child.stderr.emit('data', Buffer.from(text))

    it('primeiro build que falha: 1 linha, com o output', async () => {
      const s = makeSpawn()
      const a = runRebuild('log1', { spawnFn: s.spawnFn })
      stderr(s, 0, 'quebrou no primeiro')
      s.finish(0, 1)
      expect(await a).toMatchObject({ ok: false })
      const lines = logLines('log1')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('quebrou no primeiro')
    })

    it('build extra que falha com 3 pedidos wait esperando: 1 linha', async () => {
      const s = makeSpawn()
      const a = runRebuild('log2', { spawnFn: s.spawnFn })
      const waiters = [0, 1, 2].map(() => runRebuild('log2', { spawnFn: s.spawnFn, wait: true }))
      s.finish(0)
      expect(await a).toMatchObject({ ok: true })
      await tick()
      expect(s.calls).toHaveLength(2)
      stderr(s, 1, 'quebrou no extra')
      s.finish(1, 1)
      for (const w of waiters) expect(await w).toMatchObject({ ok: false })
      await tick()
      const lines = logLines('log2')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('quebrou no extra')
    })

    it('build que estoura o prazo: 1 linha, dizendo que foi tempo esgotado', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const s = makeSpawn()
        const a = runRebuild('log3', { spawnFn: s.spawnFn })
        stderr(s, 0, 'preso no meio')
        await vi.advanceTimersByTimeAsync(REBUILD_TIMEOUT_MS)
        expect(await a).toMatchObject({ ok: false, timedOut: true })
        const lines = logLines('log3')
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('tempo esgotado')
        expect(lines[0]).toContain('preso no meio')
      } finally {
        vi.useRealTimers()
      }
    })

    it('build que lança erro: 1 linha, com a mensagem do erro', async () => {
      const s = makeSpawn({ throwOn: { 0: new Error('stdout quebrado') } })
      expect(await runRebuild('log4', { spawnFn: s.spawnFn })).toMatchObject({ ok: false })
      const lines = logLines('log4')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('stdout quebrado')
    })

    it('log que lança erro não faz o runRebuild rejeitar nem prende a trava', async () => {
      consoleError.mockImplementation(() => { throw new Error('stderr fechado') })
      const s = makeSpawn()
      const a = runRebuild('log6', { spawnFn: s.spawnFn })
      const waiter = runRebuild('log6', { spawnFn: s.spawnFn, wait: true })
      s.finish(0, 1)
      expect(await a).toMatchObject({ ok: false })
      await tick()
      s.finish(1, 1)
      expect(await waiter).toMatchObject({ ok: false })
      await tick()
      expect(getBuildState('log6').running).toBeNull()
    })

    it('build que dá certo, com um pedido juntado a ele: nenhuma linha', async () => {
      const s = makeSpawn()
      const a = runRebuild('log5', { spawnFn: s.spawnFn })
      expect(await runRebuild('log5', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
      s.finish(0)
      expect(await a).toMatchObject({ ok: true })
      await tick()
      s.finish(1)
      await tick()
      expect(s.calls).toHaveLength(2)
      expect(logLines('log5')).toEqual([])
    })

    it('spawn que lança na hora: 1 linha, com a mensagem do erro', async () => {
      const spawnFn = (() => { throw new Error('spawn EPERM') }) as never
      expect(await runRebuild('log7', { spawnFn })).toMatchObject({ ok: false })
      const lines = logLines('log7')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('spawn EPERM')
    })

    it('slug inválido: nenhum build roda, mas a recusa sai numa linha', async () => {
      const s = makeSpawn()
      expect(await runRebuild('com espaço', { spawnFn: s.spawnFn })).toEqual({ ok: false, output: 'Slug inválido' })
      expect(s.calls).toHaveLength(0)
      const lines = logLines('com espaço')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('Slug inválido')
    })
  })
})

describe('aviso de pedido de build', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    setRebuildRest(() => 0)
  })
  afterEach(() => {
    onRebuildRequested(null)
    setRebuildRest(null)
    vi.restoreAllMocks()
  })

  it('sai de forma síncrona em cada pedido, mesmo no que se junta a outro, e não com slug inválido', async () => {
    const s = makeSpawn()
    const asked: string[] = []
    onRebuildRequested((slug) => { asked.push(slug) })
    const a = runRebuild('aviso1', { spawnFn: s.spawnFn })
    expect(asked).toEqual(['aviso1'])
    expect(s.calls).toHaveLength(1)
    void runRebuild('aviso1', { spawnFn: s.spawnFn })
    expect(asked).toEqual(['aviso1', 'aviso1'])
    await runRebuild('../x', { spawnFn: s.spawnFn })
    expect(asked).toHaveLength(2)
    s.finish(0)
    await a
    await tick()
    s.finish(1)
    await tick()
  })

  it('aviso que lança: o build segue, e dois pedidos no mesmo tick não abrem dois builds', async () => {
    const s = makeSpawn()
    onRebuildRequested(() => { throw new Error('quebrou') })
    const a = runRebuild('aviso2', { spawnFn: s.spawnFn })
    const b = runRebuild('aviso2', { spawnFn: s.spawnFn })
    expect(s.calls).toHaveLength(1)
    expect(await b).toMatchObject({ ok: true, coalesced: true })
    s.finish(0)
    expect(await a).toMatchObject({ ok: true })
    await tick()
    s.finish(1)
    await tick()
    expect(s.maxRunning()).toBe(1)
  })

  it('registrado numa cópia do módulo, vale na outra', async () => {
    const s = makeSpawn()
    const asked: string[] = []
    vi.resetModules()
    const other = await import('@/lib/rebuild')
    other.onRebuildRequested((slug) => { asked.push(slug) })
    const a = runRebuild('aviso3', { spawnFn: s.spawnFn })
    expect(asked).toEqual(['aviso3'])
    s.finish(0)
    await a
  })
})

describe('folga entre builds', () => {
  // Relógio falso: Date.now e setTimeout andam só com advanceTimersByTime. A regra é a de verdade
  // (restFor); cada teste usa o seu slug, porque o estado dos vaults fica em globalThis.
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    setRebuildRest(null)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    setRebuildRest(null)
  })

  // Com o relógio falso não há setTimeout de verdade para esperar: só as microtarefas andam.
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }

  // Um build de `ms` que termina com `code`; volta o resultado dele.
  async function buildFor(s: ReturnType<typeof makeSpawn>, slug: string, ms: number, code = 0) {
    const i = s.calls.length
    const r = runRebuild(slug, { spawnFn: s.spawnFn })
    expect(s.calls).toHaveLength(i + 1)
    vi.advanceTimersByTime(ms)
    s.finish(i, code)
    return r
  }

  it('restFor: a duração do build, entre 2 s e 30 s', () => {
    expect(restFor(500)).toBe(2000)
    expect(restFor(6000)).toBe(6000)
    expect(restFor(300_000)).toBe(30_000)
  })

  it('pedido dentro da folga espera o fim dela', async () => {
    const s = makeSpawn()
    expect(await buildFor(s, 'folga1', 6000)).toEqual({ ok: true, output: '' })
    expect(await runRebuild('folga1', { spawnFn: s.spawnFn })).toEqual({ ok: true, output: '', coalesced: true })
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(5_999)
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await settle()
  })

  it('com wait, recebe o resultado do build que o cobre', async () => {
    const s = makeSpawn()
    await buildFor(s, 'folga2', 6000)
    const waiter = runRebuild('folga2', { spawnFn: s.spawnFn, wait: true })
    let done = false
    void waiter.then(() => { done = true })
    vi.advanceTimersByTime(6000)
    expect(s.calls).toHaveLength(2)
    await settle()
    expect(done).toBe(false) // o build que o cobre começou, mas não terminou
    s.finish(1)
    const r = await waiter
    expect(r).toEqual({ ok: true, output: '' })
    expect(r.coalesced).toBeUndefined()
  })

  it('durante a folga com pedido, getBuildState mostra queued e running null', async () => {
    const s = makeSpawn()
    const t0 = Date.now()
    await buildFor(s, 'folga3', 3000)
    // Folga sem pedido: nada esperando.
    expect(getBuildState('folga3')).toEqual({ running: null, queued: false, first: [], lastAttemptStartedAt: t0 })
    await runRebuild('folga3', { spawnFn: s.spawnFn, first: ['A'] })
    expect(getBuildState('folga3')).toEqual({ running: null, queued: true, first: ['A'], lastAttemptStartedAt: t0 })
    vi.advanceTimersByTime(3000)
    // Acabou a folga: o build agendado começou e é ele que está em running.
    expect(getBuildState('folga3')).toEqual({
      running: { startedAt: t0 + 6000 }, queued: false, first: [], lastAttemptStartedAt: t0,
    })
    s.finish(1)
    await settle()
    expect(getBuildState('folga3')).toMatchObject({ running: null, queued: false, lastAttemptStartedAt: t0 + 6000 })
  })

  it('pedidos na folga se juntam num build só e somam first', async () => {
    const s = makeSpawn()
    await buildFor(s, 'folga4', 2000)
    for (const first of [['C'], ['A', 'C'], ['B']]) {
      expect(await runRebuild('folga4', { spawnFn: s.spawnFn, first })).toMatchObject({ coalesced: true })
    }
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(2000)
    expect(s.calls).toHaveLength(2)
    expect(s.calls[1].args.slice(-8)).toEqual(['--first', 'C', '--first', 'A', '--first', 'B', '--vault', 'folga4'])
    vi.advanceTimersByTime(60_000)
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await settle()
  })

  it('vault parado além da folga builda na hora', async () => {
    const s = makeSpawn()
    await buildFor(s, 'folga5', 500) // folga mínima: 2 s
    vi.advanceTimersByTime(2000)
    const b = runRebuild('folga5', { spawnFn: s.spawnFn })
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    expect(await b).toEqual({ ok: true, output: '' })
  })

  it('o build extra espera a folga', async () => {
    const s = makeSpawn()
    const a = runRebuild('folga6', { spawnFn: s.spawnFn })
    expect(await runRebuild('folga6', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    vi.advanceTimersByTime(4000)
    s.finish(0)
    expect(await a).toEqual({ ok: true, output: '' })
    await settle()
    expect(s.calls).toHaveLength(1)
    expect(getBuildState('folga6')).toMatchObject({ running: null, queued: true })
    vi.advanceTimersByTime(3_999)
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await settle()
  })

  it('build que falha ou estoura o tempo também dá folga', async () => {
    const s = makeSpawn()
    expect(await buildFor(s, 'folga7', 1000, 1)).toMatchObject({ ok: false })
    expect(await runRebuild('folga7', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    vi.advanceTimersByTime(1_999)
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await settle()

    const t = makeSpawn()
    const a = runRebuild('folga8', { spawnFn: t.spawnFn })
    await vi.advanceTimersByTimeAsync(REBUILD_TIMEOUT_MS)
    expect(await a).toMatchObject({ ok: false, timedOut: true })
    expect(await runRebuild('folga8', { spawnFn: t.spawnFn })).toMatchObject({ coalesced: true })
    vi.advanceTimersByTime(29_999)
    expect(t.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(t.calls).toHaveLength(2)
    t.finish(1)
    await settle()
  })

  it('pedido com wait que se junta a um build rodando só resolve depois da folga e do build extra', async () => {
    const s = makeSpawn()
    const a = runRebuild('folga12', { spawnFn: s.spawnFn })
    const waiter = runRebuild('folga12', { spawnFn: s.spawnFn, wait: true })
    let done = false
    void waiter.then(() => { done = true })
    vi.advanceTimersByTime(4000)
    s.finish(0)
    expect(await a).toEqual({ ok: true, output: '' })
    await settle()
    expect(done).toBe(false) // o build que rodava não cobre o pedido
    vi.advanceTimersByTime(3_999)
    await settle()
    expect(s.calls).toHaveLength(1)
    expect(done).toBe(false)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    await settle()
    expect(done).toBe(false) // o build extra começou, mas não terminou
    s.finish(1)
    const r = await waiter
    expect(r).toEqual({ ok: true, output: '' })
    expect(r.coalesced).toBeUndefined()
  })

  it('build que lança erro também dá folga: o pedido seguinte espera', async () => {
    const s = makeSpawn({ throwOn: { 0: new Error('stdout quebrado') } })
    expect(await runRebuild('folga13', { spawnFn: s.spawnFn })).toEqual({ ok: false, output: 'stdout quebrado' })
    expect(await runRebuild('folga13', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    expect(getBuildState('folga13')).toMatchObject({ running: null, queued: true })
    vi.advanceTimersByTime(REST_MIN_MS - 1)
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await settle()
  })

  let ruleCase = 0
  it.each([
    ['lança erro', () => { throw new Error('regra quebrada') }],
    ['devolve NaN', () => NaN],
    ['devolve número negativo', () => -1],
    ['devolve Infinity', () => Infinity],
  ])('regra da folga que %s: ninguém fica pendurado e o vault descansa REST_MIN_MS', async (_, rule) => {
    setRebuildRest(rule as (ms: number) => number)
    const slug = `folga-regra-${++ruleCase}`
    const s = makeSpawn()
    const a = runRebuild(slug, { spawnFn: s.spawnFn })
    const waiter = runRebuild(slug, { spawnFn: s.spawnFn, wait: true })
    vi.advanceTimersByTime(10_000)
    s.finish(0)
    expect(await a).toEqual({ ok: true, output: '' })
    expect(getBuildState(slug)).toMatchObject({ running: null, queued: true })
    vi.advanceTimersByTime(REST_MIN_MS - 1)
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    s.finish(1) // a regra falha de novo no fim do build extra: quem espera recebe o resultado mesmo assim
    expect(await waiter).toEqual({ ok: true, output: '' })
    expect(getBuildState(slug)).toMatchObject({ running: null, queued: false })
  })

  it('relógio do sistema que volta não estica a folga além da que o build deu', async () => {
    const s = makeSpawn()
    await buildFor(s, 'folga11', 6000)
    vi.setSystemTime(Date.now() - 3_600_000) // o relógio volta uma hora; os timers não andam
    expect(await runRebuild('folga11', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    vi.advanceTimersByTime(5_999)
    expect(s.calls).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    await settle()
  })

  it('vaults diferentes não compartilham folga', async () => {
    const s = makeSpawn()
    await buildFor(s, 'folga9', 3000)
    const other = runRebuild('folga10', { spawnFn: s.spawnFn })
    expect(s.calls.map((c) => c.slug)).toEqual(['folga9', 'folga10'])
    expect(await runRebuild('folga9', { spawnFn: s.spawnFn })).toMatchObject({ coalesced: true })
    expect(s.calls).toHaveLength(2)
    s.finish(1)
    expect(await other).toEqual({ ok: true, output: '' })
    vi.advanceTimersByTime(3000)
    expect(s.calls.map((c) => c.slug)).toEqual(['folga9', 'folga10', 'folga9'])
    s.finish(2)
    await settle()
  })
})
