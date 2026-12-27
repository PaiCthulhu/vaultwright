import { spawn as nodeSpawn } from 'child_process'

export const REBUILD_TIMEOUT_MS = 300_000
const TAIL_CHARS = 600

// Folga entre dois builds do mesmo vault: a duração do build que terminou, entre estes limites.
export const REST_MIN_MS = 2_000
export const REST_MAX_MS = 30_000

/** Folga depois de um build que levou `durationMs`. */
export function restFor(durationMs: number): number {
  return Math.min(REST_MAX_MS, Math.max(REST_MIN_MS, durationMs))
}

type RestRule = (durationMs: number) => number

// A regra fica em globalThis pelo mesmo motivo do estado (ver STATE_KEY): trocada num runtime,
// vale nos outros.
const REST_KEY = Symbol.for('vault-viewer.rebuild-rest')
type GlobalWithRest = typeof globalThis & { [REST_KEY]?: RestRule }

/** Troca a regra da folga para o processo inteiro; `null` volta à `restFor`. Existe para os testes. */
export function setRebuildRest(fn: RestRule | null): void {
  const g = globalThis as GlobalWithRest
  if (fn) g[REST_KEY] = fn
  else delete g[REST_KEY]
}

function restRule(): RestRule {
  return (globalThis as GlobalWithRest)[REST_KEY] ?? restFor
}

// A folga depois de um build. Regra trocada que lança erro, ou que não devolve um número finito
// >= 0, vale REST_MIN_MS: o fim de um build sempre solta a trava e agenda o extra, senão quem
// espera por ele ficaria pendurado.
function restAfter(durationMs: number): number {
  try {
    const ms = restRule()(durationMs)
    return Number.isFinite(ms) && ms >= 0 ? ms : REST_MIN_MS
  } catch {
    return REST_MIN_MS
  }
}

type RequestListener = (slug: string) => void

// Quem quer saber de cada pedido de build, em globalThis como a regra da folga: o servidor
// registra num runtime e as rotas pedem em outro.
const LISTENER_KEY = Symbol.for('vault-viewer.rebuild-requested')
type GlobalWithListener = typeof globalThis & { [LISTENER_KEY]?: RequestListener }

/** Registra quem é avisado de cada pedido de build do processo (um só); `null` tira. */
export function onRebuildRequested(fn: RequestListener | null): void {
  const g = globalThis as GlobalWithListener
  if (fn) g[LISTENER_KEY] = fn
  else delete g[LISTENER_KEY]
}

// Síncrono, e um aviso que lança não muda o pedido: um `await` aqui, antes de `running`,
// deixaria dois builds do mesmo vault começarem juntos.
function notifyRequest(slug: string): void {
  try {
    (globalThis as GlobalWithListener)[LISTENER_KEY]?.(slug)
  } catch {
    // o build não depende de quem escuta
  }
}

export interface RebuildResult {
  ok: boolean
  output: string
  coalesced?: boolean
  timedOut?: boolean
}

type SpawnFn = typeof nodeSpawn

export interface BuildState {
  /** Build em andamento (ms epoch, gravado logo antes do spawn); null na folga entre builds. */
  running: { startedAt: number } | null
  /** Há um build extra pedido para depois do atual ou para o fim da folga. */
  queued: boolean
  /** Caminhos da frente do build extra. */
  first: string[]
  /** startedAt do último build que terminou, com sucesso ou não. */
  lastAttemptStartedAt: number | null
}

interface VaultState extends BuildState {
  /** Resolves with the result of the extra build; created by the first coalesced `wait` request. */
  next?: { promise: Promise<RebuildResult>; resolve: (r: RebuildResult) => void }
  /** Folga do último build que terminou: até quando (ms epoch) e quanto ela dura. */
  rest?: { until: number; ms: number }
  /** Build extra agendado para o fim da folga. */
  timer?: ReturnType<typeof setTimeout>
}

// A nota editada mais o máximo de notas criadas com ela (`MAX_CREATE`, lib/note-create.ts), e o teto do
// builder (`FIRST_LIMIT`, builder/first-pages.ts). Um teste mantém os três juntos.
const MAX_FIRST = 21

// O estado fica em globalThis porque páginas e route handlers rodam em runtimes
// diferentes do Turbopack, cada um com seu próprio cache de módulos: uma variável
// de módulo seria uma cópia por runtime e os dois não veriam o mesmo build.
// O registro de um vault não sai do mapa ao fim do build, para guardar lastAttemptStartedAt e a folga.
const STATE_KEY = Symbol.for('vault-viewer.rebuild')
type GlobalWithState = typeof globalThis & { [STATE_KEY]?: Map<string, VaultState> }

function states(): Map<string, VaultState> {
  const g = globalThis as GlobalWithState
  return (g[STATE_KEY] ??= new Map<string, VaultState>())
}

function stateOf(slug: string): VaultState {
  const m = states()
  let st = m.get(slug)
  if (!st) {
    st = { running: null, queued: false, first: [], lastAttemptStartedAt: null }
    m.set(slug, st)
  }
  return st
}

/** Cópia do estado do build do vault; vault sem estado → tudo vazio/null. */
export function getBuildState(slug: string): BuildState {
  const st = states().get(slug)
  if (!st) return { running: null, queued: false, first: [], lastAttemptStartedAt: null }
  return {
    running: st.running ? { ...st.running } : null,
    queued: st.queued,
    first: [...st.first],
    lastAttemptStartedAt: st.lastAttemptStartedAt,
  }
}

function tail(s: string): string {
  return s.length > TAIL_CHARS ? s.slice(-TAIL_CHARS) : s
}

// Never throws: it runs inside catches that must not reject.
function errorText(err: unknown): string {
  try {
    return String(err instanceof Error ? err.message : err)
  } catch {
    return 'erro sem descrição'
  }
}

// Same Node binary as this server, with tsx as an import hook: no shell and no
// `npx` (spawn with shell:true is deprecated, DEP0190).
function buildOnce(slug: string, spawnFn: SpawnFn, first: string[] = []): Promise<RebuildResult> {
  return new Promise((resolve) => {
    let child: ReturnType<SpawnFn>
    try {
      child = spawnFn(process.execPath, [
        '--import', 'tsx', 'builder/index.ts',
        ...first.flatMap((p) => ['--first', p]),
        '--vault', slug,
      ], {
        cwd: process.cwd(),
      })
    } catch (err) {
      resolve({ ok: false, output: tail(errorText(err)) })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false

    // Only called from child events and the timer, all after `timer` exists.
    const finish = (r: RebuildResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(r)
    }

    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, timedOut: true, output: tail(stderr || stdout) })
    }, REBUILD_TIMEOUT_MS)

    child.stdout?.on('data', (d) => { stdout += d.toString() })
    child.stderr?.on('data', (d) => { stderr += d.toString() })
    child.on('error', (err) => finish({ ok: false, output: tail(err.message) }))
    child.on('close', (code) => {
      finish(code === 0 ? { ok: true, output: tail(stdout) } : { ok: false, output: tail(stderr || stdout) })
    })
  })
}

// The one log line of a failed build. Callers don't log the result: N requests waiting for
// the same build would repeat its output. Never throws, so it can't make runRebuild reject.
function logFailure(slug: string, r: RebuildResult): void {
  if (r.ok) return
  try {
    const why = r.timedOut ? ` (tempo esgotado, ${REBUILD_TIMEOUT_MS / 1000} s)` : ''
    // JSON.stringify quotes the slug and escapes what an invalid one could carry (a newline).
    console.error(`[rebuild] ${JSON.stringify(slug)} falhou${why}: ${r.output}`)
  } catch {
    // nothing left to report it to
  }
}

// buildOnce settles through the child's events or the timer, but a throw it doesn't foresee
// (a different spawnFn, an error inside the executor) would reject. That counts as a failed
// build, so the lock is released (and the vault rests before any extra build) and whoever waits gets
// ok:false instead of hanging. The timer, if it was set, still kills the child.
// Every build, first or extra, ends here, so this is where a failure is logged.
async function buildOrFail(slug: string, spawnFn: SpawnFn, first: string[]): Promise<RebuildResult> {
  let r: RebuildResult
  try {
    r = await buildOnce(slug, spawnFn, first)
  } catch (err) {
    r = { ok: false, output: tail(errorText(err)) }
  }
  logFailure(slug, r)
  return r
}

// How much of the vault's rest is left (0 or less: not resting). Never more than the rest the
// last build gave, so a system clock that goes back can't keep the vault idle beyond it.
function restLeft(st: VaultState): number {
  if (!st.rest) return 0
  return Math.min(st.rest.until - Date.now(), st.rest.ms)
}

// One build, holding the lock (`running`) only while the builder process exists. When it ends,
// however it ends, the vault rests; a request that arrived meanwhile gets its build at the end
// of the rest.
async function buildAndRest(slug: string, st: VaultState, spawnFn: SpawnFn, first: string[]): Promise<RebuildResult> {
  const startedAt = Date.now()
  st.running = { startedAt }
  const result = await buildOrFail(slug, spawnFn, first)
  const endedAt = Date.now()
  st.running = null
  st.lastAttemptStartedAt = startedAt
  const ms = restAfter(endedAt - startedAt)
  st.rest = { until: endedAt + ms, ms }
  if (st.queued) schedule(slug, st, spawnFn, restLeft(st))
  return result
}

// Starts the queued build after `delay` ms (at once when there is no rest left). No unref() on
// the timer: a process that asked for a build without waiting for it must stay alive until it runs.
function schedule(slug: string, st: VaultState, spawnFn: SpawnFn, delay: number): void {
  if (delay > 0) {
    st.timer = setTimeout(() => {
      st.timer = undefined
      startQueued(slug, st, spawnFn)
    }, delay)
    return
  }
  startQueued(slug, st, spawnFn)
}

// The extra build takes every request queued so far: their `first` and their waiters.
function startQueued(slug: string, st: VaultState, spawnFn: SpawnFn): void {
  st.queued = false
  const waiters = st.next
  st.next = undefined
  const first = st.first
  st.first = []
  void buildAndRest(slug, st, spawnFn, first).then((r) => waiters?.resolve(r))
}

/**
 * Rebuilds one vault, never two builds of the same vault at once, and with a rest
 * between two builds of it (`restFor`: the length of the build that ended, from 2 s
 * to 30 s). A request that arrives while that vault is building, resting or
 * waiting for a scheduled build returns `{ok:true, coalesced:true}` at once and
 * makes ONE more build run (however many arrive), when the build ends and its rest
 * is over. A vault idle for longer than its rest builds at once. Different vaults
 * do not block each other. `first` lists notes the builder should write before
 * the others; those of coalesced requests are merged (arrival order, no repeats, at
 * most 20) into the extra build. With `wait`, a coalesced request gets the result
 * of that extra build. A failed build is logged here, once; callers must not log
 * the result again.
 */
export async function runRebuild(
  slug: string,
  opts: { spawnFn?: SpawnFn; wait?: boolean; first?: string[] } = {},
): Promise<RebuildResult> {
  if (!/^[a-zA-Z0-9_-]+$/.test(slug)) {
    // No build runs, but the refusal is logged too: callers don't log results.
    const refused = { ok: false, output: 'Slug inválido' }
    logFailure(slug, refused)
    return refused
  }
  notifyRequest(slug)
  const spawnFn = opts.spawnFn ?? nodeSpawn
  const st = stateOf(slug)
  const left = st.running || st.timer ? 0 : restLeft(st)

  if (st.running || st.timer || left > 0) {
    st.queued = true
    for (const p of opts.first ?? []) {
      if (st.first.length >= MAX_FIRST) break
      if (!st.first.includes(p)) st.first.push(p)
    }
    if (!st.next) {
      let resolve!: (r: RebuildResult) => void
      const promise = new Promise<RebuildResult>((res) => { resolve = res })
      st.next = { promise, resolve }
    }
    // Resting with nothing scheduled yet: this request schedules the build for the end of the rest.
    if (!st.running && !st.timer) schedule(slug, st, spawnFn, left)
    // With `wait`, the caller gets the result of the build that covers its request.
    if (opts.wait) return st.next.promise
    return { ok: true, output: '', coalesced: true }
  }

  return buildAndRest(slug, st, spawnFn, (opts.first ?? []).slice(0, MAX_FIRST))
}
