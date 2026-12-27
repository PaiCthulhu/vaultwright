'use client'

// Operações de estrutura no bloco Propriedades: o estado da operação do vault (acompanhado
// enquanto roda), a configuração da base aberta no menu, o fluxo prévia → confirmação → início,
// e a faixa que mostra o progresso, a operação parada e o resultado. Nomes de propriedade, de
// base e de nota entram sempre como texto.

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import { useUnmountSignal } from '@/components/shared/useUnmountSignal'
import {
  MAX_LISTED, MAX_PATH, UndoConfirm, UndoResult, abandonText, clip, dropsText, remainingLines, undoSpec, undoStatusText, undoWhat, undoableId,
} from '@/components/viewer/UndoOperation'
import { expectPageChange } from '@/components/viewer/page-change'
import { onUndoRequest } from '@/components/viewer/undo-request'
import type { CreatableFormat, FailureCode, OpPreview, OpStatus, PropertyOp } from '@/lib/property-ops'
import type { OpStatusReply } from '@/lib/property-ops-api'
import type { BaseConfigState, ConfigChange } from '@/lib/property-config'
import {
  POLL_SLOW_MS, fetchBaseConfig, fetchOperation, patchBaseConfig, previewOp, previewResume, resumeOp, startOp, statusOf, watchOperation,
  type OpsFailure, type OpsResult, type UndoPreviewReply,
} from '@/lib/property-ops-client'
import type { BusyOptions } from '@/lib/retry-busy'
import { foldKey } from '@/lib/nfc'

type TFunc = (key: string, vars?: Record<string, string | number>) => string

/** Os formatos que o menu e o "+ Adicionar" oferecem, na ordem da tela. Relação pede o alvo antes. */
export const CREATABLE_FORMATS: readonly CreatableFormat[] = [
  'text', 'number', 'select', 'multi-select', 'date', 'datetime', 'checkbox', 'url', 'email', 'phone', 'relation',
]

const REFUSALS = new Set([
  'name', 'reserved', 'exists', 'filter', 'protected', 'readonly', 'title-property', 'nested', 'other-base',
  'other-type', 'unsupported-base', 'orphan', 'pending', 'running', 'disabled', 'option',
  'not-undoable', 'not-latest', 'target',
])
// Os códigos de `FailureCode` que a faixa traduz (`propertyOps.failure.<código>`); um dicionário
// completo é provado por teste contra `FAILURE_MESSAGES`.
const FAILURES: ReadonlySet<string> = new Set<FailureCode>([
  'no-frontmatter', 'too-heavy', 'unreadable', 'duplicate-key', 'not-a-map', 'missing-key', 'anchor', 'unsupported',
  'verify-failed', 'two-spellings', 'new-name-taken', 'nested-value', 'image-value', 'list-not-rewritable',
  'not-text', 'text-line-break', 'text-too-long', 'not-number', 'not-boolean', 'not-date', 'not-datetime',
  'not-list', 'item-line-break', 'item-empty', 'item-too-long', 'item-repeated', 'note-missing',
  'note-not-utf8', 'note-unreadable', 'note-changed', 'pending-not-saved', 'write-error', 'recheck-failed',
  'unsupported-base', 'base-not-found', 'plan-unreadable', 'unchecked', 'untreated', 'base-missing',
  'base-not-utf8', 'base-unsafe', 'base-changed', 'config-unreadable', 'types-changed', 'config-changed',
  'option-exists', 'color-invalid', 'history-unavailable', 'history-damaged',
])
const SKIPPED = new Set(['conflict', 'hidden', 'unreadable'])
const WARNINGS = new Set(['formula', 'view-filter', 'base-file'])
const KINDS = new Set(['create', 'rename', 'duplicate', 'retype', 'delete', 'rename-option', 'delete-option'])

// Numa mudança de opção (criar, renomear, excluir), `exists` e `name` falam da opção.
const OPTION_REFUSALS: Record<string, string> = {
  exists: 'propertyOps.refusal.optionExists',
  name: 'propertyOps.refusal.optionName',
}

export function refusalText(t: TFunc, code: string, detail?: string, option = false): string {
  const text = option && Object.hasOwn(OPTION_REFUSALS, code) ? t(OPTION_REFUSALS[code])
    : REFUSALS.has(code) ? t('propertyOps.refusal.' + code) : t('propertyOps.error.refused')
  // O detalhe de `target` vem do servidor em pt-BR e só repete o que o texto já diz.
  return detail && code !== 'target' ? `${text}: ${detail}` : text
}

/**
 * O motivo de uma falha de nota: o código traduzido na língua da tela; um motivo que não é código
 * (pendência gravada antes, em texto) aparece como está. O `detail` é o código de erro do sistema,
 * sem tradução.
 */
export function reasonText(t: TFunc, f: { reason: string; detail?: string }): string {
  const text = FAILURES.has(f.reason) ? t('propertyOps.failure.' + f.reason) : f.reason
  return f.detail ? `${text} (${f.detail})` : text
}

/** `option`: a falha é de uma mudança de opção (o 400 é o nome de opção inválido). */
export function failureText(t: TFunc, f: OpsFailure, option = false): string {
  if (f.status === 422 && f.code !== undefined) return refusalText(t, f.code, f.detail, option)
  if (option && f.status === 400) return t('propertyOps.refusal.optionName')
  return t(f.errorKey)
}

export const isOptionOp = (op: Pick<PropertyOp, 'kind'>): boolean =>
  op.kind === 'rename-option' || op.kind === 'delete-option'

export const kindText = (t: TFunc, op: PropertyOp): string =>
  t(KINDS.has(op.kind) ? 'propertyOps.kind.' + op.kind : 'propertyOps.kind.other', {
    key: op.key, option: 'option' in op ? op.option : '',
  })

export const sameBase = (a: string | undefined, b: string): boolean =>
  a === undefined || a === b || foldKey(a) === foldKey(b)

/** O valor de `rec` para a chave, exata ou na mesma dobra (NFC, sem caixa). */
export function keyEntry<V>(rec: Record<string, V>, key: string): V | undefined {
  if (Object.hasOwn(rec, key)) return rec[key]
  const folded = foldKey(key)
  for (const [k, v] of Object.entries(rec)) if (foldKey(k) === folded) return v
  return undefined
}

/** Por que uma operação não pode começar agora (a do vault rodando ou parada), ou null. */
export function operationBlock(status: OpStatus | null): string | null {
  if (status?.state === 'running') return 'propertyOps.refusal.running'
  if (status?.state === 'incomplete') return 'propertyOps.refusal.pending'
  return null
}

const countText = (t: TFunc, key: string, n: number): string => t('propertyOps.confirm.' + key + (n === 1 ? 'One' : 'Many'), { n })

/** O que a troca para relação faz com os itens de agora: já são links, viram link, ficam texto solto. */
const relationText = (t: TFunc, r: NonNullable<OpPreview['relation']>): string => t('propertyOps.confirm.relation', {
  links: countText(t, 'links', r.links), linked: countText(t, 'linked', r.linked), loose: countText(t, 'loose', r.loose),
})

// ─── Estado da operação e da configuração da base ────────────────────────────

export interface BaseOps {
  slug: string
  base: string
  /** A operação do vault, como se sabe agora (`null` = nenhuma). */
  status: OpStatusReply | null
  /** O que a faixa desta base mostra, ou null. */
  shown: OpStatusReply | null
  /** Por que o andamento da que rodava deixou de chegar (sessão, permissão): a chave do erro, ou null. */
  watchError: string | null
  started(status: OpStatusReply): void
  /** Relê o estado da operação no servidor (outra aba ou o script pode tê-la mudado). */
  refresh(): void
  dismiss(): void
  config: BaseConfigState | null
  loadConfig(): Promise<OpsFailure | null>
  /** A falha a mostrar, ou null (gravou, ou o bloco saiu da tela enquanto esperava para reenviar). */
  changeConfig(change: ConfigChange): Promise<OpsFailure | null>
  /** Uma mudança da configuração ou um pedido de operação espera para reenviar (o servidor respondeu 429). */
  waiting: boolean
  /**
   * As opções do reenvio para um pedido que escreve: liga `waiting` durante a espera, e a espera acaba
   * quando o bloco sai da tela (`signal`). Uma por pedido.
   */
  retry(): Required<BusyOptions>
}

const IDLE_FAILURE: OpsFailure = { ok: false, status: 0, errorKey: 'propertyOps.error.generic' }

export function useBaseOps(slug: string, manage: { base: string; operation?: OpStatusReply } | undefined): BaseOps | null {
  const base = manage?.base ?? ''
  const operation = manage?.operation
  const initial = useMemo(() => (operation ? statusOf(operation) : null), [operation])
  const [status, setStatus] = useState<OpStatusReply | null>(initial)
  // Esta montagem viu a operação rodar ou a iniciou: só então o resultado (`done`) aparece. O
  // servidor guarda o último resultado até reiniciar, e ele não é notícia para quem chega depois.
  const [follow, setFollow] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  // A que começou aqui aparece mesmo quando é de outra base: a operação a desfazer antes pode ser.
  const [startedId, setStartedId] = useState<string | null>(null)

  // Um refresh traz o estado do servidor; enquanto acompanha uma que roda, o acompanhamento manda.
  const initialKey = initial ? JSON.stringify(initial) : ''
  const [seenInitial, setSeenInitial] = useState(initialKey)
  if (seenInitial !== initialKey) {
    setSeenInitial(initialKey)
    if (status?.state !== 'running') setStatus(initial)
  }
  const running = status?.state === 'running'
  if (running && !follow) setFollow(true)

  // A operação que esta aba acompanha terminou ou parou: o build que mostra o resultado vem aí.
  const ended = follow && status && !running ? JSON.stringify([status.id ?? null, status.state]) : null
  useEffect(() => {
    if (ended !== null) expectPageChange()
  }, [ended])

  const enabled = manage !== undefined
  const [watchError, setWatchError] = useState<string | null>(null)
  useEffect(() => {
    if (!running || !enabled || watchError !== null) return
    return watchOperation(slug, s => setStatus(s), setWatchError)
  }, [running, slug, enabled, watchError])

  const refresh = useCallback(() => {
    void fetchOperation(slug).then(r => {
      if (!r.ok) return
      setStatus(r.data.state === 'idle' ? null : r.data)
      setWatchError(null)
    })
  }, [slug])

  // Quantos pedidos esperam para reenviar agora (uma visibilidade e uma ordem podem esperar juntas).
  const [waitCount, setWaitCount] = useState(0)
  const busyOptions = useBusyOptions()
  const retry = useCallback(
    () => busyOptions(w => setWaitCount(n => (w ? n + 1 : Math.max(0, n - 1)))),
    [busyOptions],
  )

  const [config, setConfig] = useState<BaseConfigState | null>(null)
  const configRef = useRef<BaseConfigState | null>(null)

  const loadConfig = useCallback(async (): Promise<OpsFailure | null> => {
    const r = await fetchBaseConfig(slug, base)
    if (!r.ok) return r
    configRef.current = r.data
    setConfig(r.data)
    return null
  }, [slug, base])

  const changeConfig = useCallback(async (change: ConfigChange): Promise<OpsFailure | null> => {
    const current = configRef.current
    if (!current) return IDLE_FAILURE
    const opts = retry()
    const r = await patchBaseConfig(slug, base, current.version, change, opts)
    // Gravou, ou ficou sem resposta e pode ter gravado: o build que a mudança pediu vem aí.
    if (r.ok || r.status === 0) expectPageChange()
    // O bloco saiu da tela durante a espera: nada vai para o estado, e quem pediu não tem o que
    // desfazer numa tela que já sumiu.
    if (opts.signal.aborted) return null
    if (r.ok) {
      configRef.current = r.data
      setConfig(r.data)
      return null
    }
    // 409 de versão (ou da lista de opções): a próxima mudança parte da versão, da base e das
    // opções atuais.
    if (r.version !== undefined && r.base !== undefined) {
      const next = { ...current, version: r.version, base: r.base, ...(r.options ? { options: r.options } : {}) }
      configRef.current = next
      setConfig(next)
    }
    return r
  }, [slug, base, retry])

  if (!manage) return null
  const mine = status && (sameBase(status.base, base) || (status.id !== undefined && status.id === startedId)) ? status : null
  let shown: OpStatusReply | null = null
  if (mine && (mine.state === 'running' || mine.state === 'incomplete')) shown = mine
  else if (mine?.state === 'done' && follow && !dismissed) shown = mine
  return {
    slug, base, status, shown, watchError: running ? watchError : null, config, loadConfig, changeConfig, refresh, retry, waiting: waitCount > 0,
    started(s) {
      setStatus(s)
      setWatchError(null)
      setStartedId(s.id ?? null)
      setFollow(true)
      setDismissed(false)
    },
    dismiss() {
      setDismissed(true)
    },
  }
}

// ─── Prévia → confirmação → início ────────────────────────────────────────────

// Cada pedido recebe as opções do reenvio no 429 (`BaseOps.retry`), e as passa ao cliente.
// `P` é a prévia: a de uma operação ou a de um desfazer (`undoSpec`).
type AnyPreview = { refusal?: { code: string }; lost?: number; dropsSettings?: boolean; files?: readonly { dropsSettings?: boolean }[] }

// A prévia avisou que saem também ajustes feitos depois da operação? (Só a de um desfazer.)
const warnsOfDrops = (p: AnyPreview | null): boolean =>
  p !== null && (p.dropsSettings === true || (p.files ?? []).some(f => f.dropsSettings))

export interface FlowSpec<P extends AnyPreview = OpPreview> {
  title: string
  /** Só no desfazer: a operação que se quer desfazer. */
  undoId?: string
  /** Sem prévia (Abandonar): a confirmação mostra só `note`. */
  preview?: (busy: BusyOptions) => Promise<OpsResult<P>>
  /** As linhas de contas da confirmação, no lugar das de uma operação. */
  lines?: (preview: OpPreview) => string[]
  /** Ao continuar um desfazer: a operação que ele desfaz (o aviso dos ajustes que saem depende dela). */
  undoneOp?: PropertyOp
  note?: string
  /** Sem prévia, a nota vem de uma leitura (Abandonar: quantas notas ficam); enquanto lê, "Conferindo". */
  loadNote?: (busy: BusyOptions) => Promise<string>
  /** Operação de opção: `exists` e `name` falam da opção. */
  option?: boolean
  /** `confirmedDrops`: a prévia à mostra avisou dos ajustes que saem junto com um desfazer. */
  start: (confirmedLost: number, busy: BusyOptions, confirmedDrops: boolean) => Promise<OpsResult<OpStatusReply>>
  /** O estado relido depois de um início sem resposta é o deste início? Sem isto, vale a regra das operações. */
  accepted?: (now: OpStatusReply, before: OpStatusReply | null) => boolean
  /** A falha do início que vira a recusa da prévia (sem Confirmar), em vez de um erro. */
  refusal?: (f: OpsFailure) => P['refusal'] | undefined
  /** O texto próprio de uma falha, no lugar do de sempre. */
  failure?: (f: OpsFailure) => string | undefined
}

/**
 * A prévia e o início de uma operação de estrutura da base, para `useOpFlow`: o menu da propriedade
 * (renomear, tipo, duplicar, excluir) e a edição de uma opção (renomear e excluir a opção, cujas
 * recusas falam da opção). `note`: uma linha a mais na confirmação (o alvo de uma relação).
 */
export function opFlowSpec(ops: BaseOps, op: PropertyOp, title: string, note?: string): FlowSpec {
  return {
    title,
    note,
    option: isOptionOp(op),
    preview: busy => previewOp(ops.slug, ops.base, op, busy),
    start: (lost, busy) => startOp(ops.slug, ops.base, op, lost, busy),
  }
}

export interface Flow<P extends AnyPreview = OpPreview> {
  spec: FlowSpec<P>
  phase: 'analyzing' | 'confirm' | 'starting'
  preview: P | null
  error: string | null
  /** A nota que `loadNote` leu. */
  note?: string
  /** Não se sabe se o início valeu (sem resposta nem releitura): sem Confirmar. */
  noConfirm?: boolean
}

// `after` só roda quando a confirmação ainda está à mostra; o início que o servidor aceitou entra
// em `ops` mesmo que a tela tenha desistido de esperar (Cancelar, Esc), senão a operação rodaria
// sem faixa. Um início recusado por estado relê o estado da operação; um sem resposta o relê antes
// de reabrir a confirmação, porque o primeiro pode já ter começado ou até terminado.
//
// Cada pedido leva as opções do reenvio de `ops` (o aviso de aguarde do bloco) com uma espera
// própria: desistir (Cancelar, Esc, o menu ou o formulário que fecha, outro pedido no lugar) ou o
// componente sair da tela a interrompe, e nenhuma tentativa nova começa. Uma tentativa que já está no
// servidor corre até o fim e vale como sempre valeu. Com o bloco fora da tela, a resposta não vai para
// o estado nem pede mais nada.
//
// A confirmação que sai da tela sem `cancel` (a edição de uma opção fechada com Esc) continua em
// `ref`: um início aceito depois disso ainda chama `after`, que é de quem a abriu (a edição avisa o
// menu, que fecha). O estado deste componente, esse sim, não muda mais depois de ele sair da tela.
export function useOpFlow<P extends AnyPreview = OpPreview>(ops: BaseOps, after?: () => void) {
  const { t } = useI18n()
  const [flow, setFlowState] = useState<Flow<P> | null>(null)
  const ref = useRef<Flow<P> | null>(null)
  const unmounted = useUnmountSignal()
  const textOf = (spec: FlowSpec<P>, f: OpsFailure) => spec.failure?.(f) ?? failureText(t, f, spec.option)
  const setFlow = (f: Flow<P> | null) => {
    ref.current = f
    if (!unmounted().aborted) setFlowState(f)
  }

  // A espera do pedido em curso: abortada ao desistir, num pedido novo e quando o componente sai da tela.
  const waitRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const signal = unmounted()
    const stop = () => waitRef.current?.abort()
    signal.addEventListener('abort', stop, { once: true })
    return () => signal.removeEventListener('abort', stop)
  }, [unmounted])

  // As opções de um pedido novo: o aviso do bloco e o `signal` desta espera. `block` diz se o bloco
  // saiu da tela (aí o componente saiu junto, e esta espera também acabou).
  function request(): { busy: Required<BusyOptions>; block: AbortSignal } {
    waitRef.current?.abort()
    const ctrl = new AbortController()
    waitRef.current = ctrl
    const { signal: block, onWait } = ops.retry()
    if (block.aborted || unmounted().aborted) ctrl.abort()
    return { busy: { signal: ctrl.signal, onWait }, block }
  }

  async function ask(spec: FlowSpec<P>) {
    const { busy, block } = request()
    if (!spec.preview) {
      if (!spec.loadNote) {
        setFlow({ spec, phase: 'confirm', preview: null, error: null })
        return
      }
      setFlow({ spec, phase: 'analyzing', preview: null, error: null })
      const note = await spec.loadNote(busy)
      // Desistiu ou saiu da tela: a nota não tem mais onde aparecer.
      if (busy.signal.aborted) return
      if (ref.current?.spec === spec) setFlow({ spec, phase: 'confirm', preview: null, error: null, note })
      return
    }
    setFlow({ spec, phase: 'analyzing', preview: null, error: null })
    const r = await spec.preview(busy)
    // Desistiu durante a espera de um 429: nenhuma tentativa nova começou, e não há o que mostrar.
    if (block.aborted || (busy.signal.aborted && !r.ok && r.status === 0)) return
    // Um desfazer recusado: a faixa pode estar mostrando um estado que outra aba ou o script já mudou.
    if (r.ok ? spec.undoId !== undefined && r.data.refusal : r.status === 404 || r.status === 409) ops.refresh()
    if (ref.current?.spec !== spec) return
    setFlow(r.ok
      ? { spec, phase: 'confirm', preview: r.data, error: null }
      : { spec, phase: 'confirm', preview: null, error: textOf(spec, r) })
  }

  async function confirm() {
    const f = ref.current
    if (!f || f.phase !== 'confirm' || f.preview?.refusal) return
    const before = ops.status
    const { busy, block } = request()
    setFlow({ ...f, phase: 'starting', error: null })
    const r = await f.spec.start(f.preview?.lost ?? 0, busy, warnsOfDrops(f.preview))
    if (block.aborted) return
    const begun = (s: OpStatusReply) => {
      ops.started(s)
      if (ref.current?.spec !== f.spec) return
      setFlow(null)
      after?.()
    }
    if (r.ok) return begun(r.data)
    // Sem resposta. Depois de desistir, o cliente devolve o mesmo `status: 0` para a espera de um 429
    // interrompida (nada foi aceito) e para uma tentativa que estava no servidor e ficou sem resposta
    // (prazo, rede), que pode ter valido. Nos dois casos o estado é relido: é uma leitura, não uma
    // tentativa nova. Com a confirmação já fechada, só `begun` age, e só se o início valeu.
    if (r.status === 0) {
      const unknown = () => {
        if (ref.current?.spec === f.spec) {
          setFlow({ ...f, phase: 'confirm', error: t('propertyOps.error.unknownStart'), noConfirm: true })
        }
      }
      const s = await fetchOperation(ops.slug)
      if (f.spec.accepted) {
        if (s.ok && f.spec.accepted(s.data, before)) return begun(s.data)
      } else {
        if (!s.ok) return unknown()
        // Em andamento ou parada, ou um resultado que não é o de antes: o primeiro início valeu.
        const now = s.data
        if (now.state === 'running' || now.state === 'incomplete' ||
          (now.state === 'done' && JSON.stringify(now) !== JSON.stringify(before))) return begun(now)
        // O mesmo resultado de antes, com o mesmo `id` (ou sem `id` nos dois), da mesma operação na mesma
        // base: é a mesma rodada, ou uma de um servidor que não a identifica; não dá para saber se a
        // nova começou, e confirmar de novo a repetiria. Um `done` com outro `id` já saiu acima, como
        // outra rodada.
        if (now.state === 'done' && before?.state === 'done' && now.base === before.base &&
          JSON.stringify(now.op) === JSON.stringify(before.op)) return unknown()
      }
    }
    const renewed = (f.spec.undoId === undefined ? r.preview : r.undoPreview) as P | undefined
    if (r.status === 404 || (r.status === 409 && !renewed)) ops.refresh()
    if (ref.current?.spec !== f.spec) return
    const refusal = f.spec.refusal?.(r)
    if (refusal && f.preview) return setFlow({ ...f, phase: 'confirm', preview: { ...f.preview, refusal }, error: null })
    // Perda maior que a confirmada, ou ajustes que a prévia de um desfazer não mostrou: a prévia nova entra
    // no lugar, e confirmar de novo vale por ela.
    setFlow({ ...f, phase: 'confirm', preview: renewed ?? f.preview, error: textOf(f.spec, r) })
  }

  // Desistir fecha a confirmação e interrompe a espera de um 429.
  const cancel = () => {
    waitRef.current?.abort()
    setFlow(null)
  }

  return { flow, ask, confirm, cancel }
}

/** A confirmação, com as contagens da prévia. Sem prévia (falhou), não oferece Confirmar. */
export function OpConfirm({ flow, onConfirm, onCancel }: { flow: Flow; onConfirm: () => void; onCancel: () => void }) {
  const { t } = useI18n()
  const p = flow.preview
  const canConfirm = flow.phase !== 'analyzing' && !p?.refusal && (p !== null || !flow.spec.preview) && !flow.noConfirm
  return (
    <div className="vault-prop-op-confirm" aria-busy={flow.phase === 'confirm' ? undefined : 'true'}>
      <p className="vault-prop-op-title">{flow.spec.title}</p>
      {flow.phase === 'analyzing' ? <p role="status">{t('propertyOps.confirm.analyzing')}</p> : null}
      {(flow.note ?? flow.spec.note) ? <p>{flow.note ?? flow.spec.note}</p> : null}
      {p && flow.spec.lines ? (
        <ul className="vault-prop-op-counts">
          {flow.spec.lines(p).map(line => <li key={line}>{line}</li>)}
          {p.dropsSettings ? <li className="vault-prop-op-lost">{dropsText(t, 'drops', flow.spec.undoneOp)}</li> : null}
        </ul>
      ) : p ? (
        <ul className="vault-prop-op-counts">
          <li>{t('propertyOps.confirm.changed', { changed: p.changed, total: p.total })}</li>
          {p.relation ? <li>{relationText(t, p.relation)}</li> : null}
          {p.lost > 0 ? <li className="vault-prop-op-lost">{t('propertyOps.confirm.lost', { n: p.lost })}</li> : null}
          {p.failing > 0 ? <li>{t('propertyOps.confirm.failing', { n: p.failing })}</li> : null}
          {p.skipped.filter(s => s.count > 0 && SKIPPED.has(s.reason)).map(s => (
            <li key={s.reason}>{t('propertyOps.confirm.skipped.' + s.reason, { n: s.count })}</li>
          ))}
          {p.outside > 0 ? <li>{t('propertyOps.confirm.outside', { n: p.outside })}</li> : null}
          {p.warnings.filter(w => WARNINGS.has(w)).map(w => (
            <li key={w} className="vault-prop-op-warning">{t('propertyOps.confirm.warning.' + w)}</li>
          ))}
        </ul>
      ) : null}
      {p?.refusal ? (
        <p className="vault-prop-error" role="alert">{refusalText(t, p.refusal.code, p.refusal.detail, flow.spec.option)}</p>
      ) : null}
      {flow.error ? <p className="vault-prop-error" role="alert">{flow.error}</p> : null}
      <div className="vault-prop-op-actions">
        {canConfirm ? (
          <button type="button" className="vault-prop-btn is-primary" disabled={flow.phase !== 'confirm'} onClick={onConfirm}>
            {t('propertyOps.confirm.ok')}
          </button>
        ) : null}
        <button type="button" className="vault-prop-btn" onClick={onCancel}>{t('propertyOps.confirm.cancel')}</button>
      </div>
    </div>
  )
}

// ─── Faixa da operação ─────────────────────────────────────────────────────────

// O nome (botão do menu) da propriedade da operação, quando a linha dela está no bloco: o nome
// novo de um renomear, senão a chave (exata, depois na mesma dobra). Sem a linha, o título do bloco.
function closeTarget(from: HTMLElement | null, op: PropertyOp | undefined): HTMLElement | null {
  const block = from?.closest('details.vault-properties')
  if (!block) return null
  const buttons = Array.from(block.querySelectorAll<HTMLElement>('.vault-prop-keybtn'))
  const names = op ? [...(op.kind === 'rename' ? [op.to] : []), op.key] : []
  for (const name of names) {
    const found = buttons.find(b => b.textContent === name) ??
      buttons.find(b => foldKey(b.textContent ?? '') === foldKey(name))
    if (found) return found
  }
  return block.querySelector<HTMLElement>('summary.vault-properties-summary')
}

// O foco está na faixa, ou em lugar nenhum: pode ser posto nela sem tirar ninguém de onde está.
function strayFocus(strip: HTMLElement | null): boolean {
  const now = document.activeElement
  return !now || now === document.body || (strip?.contains(now) ?? false)
}

// A confirmação aberta é a prévia de um desfazer, e não a de Continuar ou Abandonar.
const isUndoFlow = (f: Flow<OpPreview | UndoPreviewReply>): f is Flow<UndoPreviewReply> => f.spec.undoId !== undefined

export function PropertyOperation({ ops }: { ops: BaseOps }) {
  const { t } = useI18n()
  const unmounted = useUnmountSignal()
  const stripRef = useRef<HTMLDivElement>(null)
  const resumeRef = useRef<HTMLButtonElement>(null)
  const abandonRef = useRef<HTMLButtonElement>(null)
  const undoRef = useRef<HTMLButtonElement>(null)
  // Confirmou Continuar, Tentar de novo ou Abandonar: o foco vai para a faixa, que segue à mostra
  // (a confirmação sumiu com o botão que tinha o foco).
  const { flow, ask, confirm, cancel } = useOpFlow<OpPreview | UndoPreviewReply>(ops, () => stripRef.current?.focus())
  // Cancelar devolve o foco ao botão que abriu a confirmação, que só volta à tela no render seguinte. A
  // prévia que a janela do histórico abriu não tem botão na faixa (`request`).
  const opener = useRef<'resume' | 'abandon' | 'undo' | 'request' | null>(null)
  // A confirmação que fechou sozinha (abaixo) com o foco nela: ele vai para a faixa, ou para o título
  // do bloco quando a faixa sumiu junto.
  const refocus = useRef(false)
  // A âncora existe sempre: a faixa pode não estar à mostra, e é por ela que se acha o bloco.
  const anchorRef = useRef<HTMLSpanElement>(null)
  // Para onde vai o foco que ficou sem lugar: a faixa, ou o título do bloco sem ela.
  const home = () => stripRef.current ??
    anchorRef.current?.closest('details.vault-properties')?.querySelector<HTMLElement>('summary.vault-properties-summary')
  useEffect(() => {
    if (flow) return
    if (refocus.current) {
      refocus.current = false
      const now = document.activeElement
      if (!now || now === document.body) home()?.focus()
      return
    }
    if (!opener.current) return
    const target = opener.current === 'resume' ? resumeRef.current
      : opener.current === 'abandon' ? abandonRef.current : opener.current === 'undo' ? undoRef.current : null
    opener.current = null
    if (target) return target.focus()
    // Sem o botão (a operação mudou, ou a prévia veio de fora): a faixa, ou o título do bloco.
    const now = document.activeElement
    if (!now || now === document.body) home()?.focus()
  }, [flow])
  // Ao mostrar a confirmação (e a cada fase dela), o foco vai para o Cancelar, como no menu: o
  // botão que a abriu sumiu, e o Confirmar fica desabilitado enquanto começa.
  const phase = flow?.phase ?? null
  const undoId = flow?.spec.undoId
  // A prévia que se refez sozinha não tira o foco de quem está noutro lugar da página.
  const quiet = useRef(false)
  useEffect(() => {
    if (!phase || (quiet.current && !strayFocus(stripRef.current))) return
    stripRef.current?.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')?.focus()
  }, [phase, undoId])
  // O aviso de que a operação parada mudou (409 `other-operation`) ou sumiu (404 `no-pending`): a chave
  // do texto, ou null. Fica até abrir outra confirmação ou Fechar. Sem a faixa, aparece sozinho, com o Fechar.
  const [notice, setNotice] = useState<string | null>(null)
  // A identidade da operação que a faixa mostrava quando a confirmação fechou depois do aviso
  // (`undefined`: ainda não fechou; `null`: nenhuma operação à mostra). O aviso é dessa operação: com
  // outra à mostra, ele sai. Ajuste durante o render, como em `useBaseOps`.
  const [noticeFor, setNoticeFor] = useState<string | null | undefined>(undefined)
  const shownId = ops.shown ? JSON.stringify([ops.shown.id ?? null, ops.shown.base ?? null, ops.shown.op ?? null]) : null
  if (notice && !flow && noticeFor === undefined) setNoticeFor(shownId)
  if (notice && noticeFor !== undefined && noticeFor !== shownId) {
    setNotice(null)
    setNoticeFor(undefined)
  }
  // A confirmação de Continuar ou Abandonar vale para a operação parada que a faixa mostrava ao
  // abrir: o pedido leva o `id` dela (o servidor recusa se a pendente for outra), e a confirmação
  // fecha quando a identidade muda. Quando ela deixa de estar parada (outro processo a assumiu, ou
  // terminou) ou outra toma o lugar, mesmo na mesma base e com a mesma operação, a confirmação
  // fecha; confirmá-la agiria sobre outra coisa.
  const shownKey = ops.shown?.state === 'incomplete'
    ? JSON.stringify([ops.shown.id ?? null, ops.shown.base ?? null, ops.shown.op ?? null]) : null
  const openedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!flow || flow.phase === 'starting' || openedFor.current === null || openedFor.current === shownKey) return
    openedFor.current = null
    opener.current = null
    refocus.current = strayFocus(stripRef.current)
    cancel()
  }, [flow, shownKey, cancel])
  // Outra operação começou com a prévia de um desfazer aberta (o menu, ou outra aba): as contas não
  // valem mais. Não vale para a que já se sabia rodando ao abrir: a prévia diz se ela terminou.
  const runningKey = ops.status?.state === 'running' ? ops.status.id ?? '' : null
  const undoOpenedIn = useRef<string | null>(null)
  useEffect(() => {
    if (!flow || !isUndoFlow(flow) || flow.phase !== 'confirm' || !flow.preview || flow.preview.refusal) return
    if (runningKey === null || runningKey === undoOpenedIn.current) return
    opener.current = null
    refocus.current = strayFocus(stripRef.current)
    cancel()
  }, [flow, runningKey, cancel])
  // A operação do vault que se conhecia ao pedir a prévia, e o estado que segura a recusa e que já se viu.
  const known = ops.status?.id ?? null
  const vaultState = ops.status?.state
  const askedWith = useRef<{ id: string | null; seen?: string }>({ id: null })
  const openUndo = (id: string, from: 'undo' | 'request' | null) => {
    if (from) opener.current = from
    setNotice(null)
    setNoticeFor(undefined)
    openedFor.current = null
    undoOpenedIn.current = runningKey
    askedWith.current = { id: known, seen: vaultState }
    quiet.current = false
    void ask(undoSpec(ops.slug, id) as FlowSpec<OpPreview | UndoPreviewReply>)
  }
  // A recusa porque outra operação roda ou está parada vale só enquanto isso dura: depois, a prévia é
  // pedida de novo. Se a releitura já não a mostra assim, pede uma vez só: outra recusa igual seria um laço.
  const refusal = flow && isUndoFlow(flow) && flow.phase === 'confirm' ? flow.preview?.refusal?.code : undefined
  const holds = refusal === 'running' ? 'running' : refusal === 'pending' ? 'incomplete' : null
  const askedAgain = useRef<string | null>(null)
  useEffect(() => {
    if (!flow) askedAgain.current = null
    if (!holds) return
    const id = flow!.spec.undoId!
    if (vaultState === holds) {
      askedWith.current.seen = holds
      return
    }
    const { id: before, seen } = askedWith.current
    if (seen !== holds && (known === before || askedAgain.current === id)) return
    askedAgain.current = seen === holds ? null : id
    openUndo(id, null)
    quiet.current = true
  })
  // Só a que roda é acompanhada; a parada pode ser encerrada noutra aba ou pelo script.
  const { refresh } = ops
  useEffect(() => {
    if (holds !== 'incomplete') return
    const timer = setInterval(refresh, POLL_SLOW_MS)
    return () => clearInterval(timer)
  }, [holds, refresh])
  // A janela do histórico pede a prévia de uma operação (`openUndoPreview`), num bloco que vem fechado.
  const requestRef = useRef<(id: string) => void>(() => {})
  useEffect(() => {
    requestRef.current = id => {
      const block = anchorRef.current?.closest('details')
      if (block) block.open = true
      openUndo(id, 'request')
    }
  })
  useEffect(() => onUndoRequest(id => requestRef.current(id)), [])
  // O controle da faixa que tinha o foco sumiu com o que ela mostrava (a operação mudou): o foco não fica
  // no `body`. Quem saiu dele por conta própria não é trazido de volta.
  const focused = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (!focused.current || focused.current.isConnected) return
    // A confirmação vai fechar por si (a operação dela sumiu), e quem a fecha põe o foco.
    if (flow && !stripRef.current) return
    focused.current = null
    const now = document.activeElement
    if (!now || now === document.body) home()?.focus()
  })

  const s = ops.shown
  const closeNotice = () => {
    closeTarget(stripRef.current, undefined)?.focus()
    setNotice(null)
    setNoticeFor(undefined)
  }
  // Esc fecha a confirmação, como nos menus.
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !flow) return
    e.stopPropagation()
    cancel()
  }
  const undoConfirm = flow && isUndoFlow(flow) ? (
    <UndoConfirm flow={flow} onConfirm={() => void confirm()} onCancel={cancel} onOpen={id => openUndo(id, null)} />
  ) : null
  const undoing = s?.undoOf !== undefined
  // O 409 `other-operation`, o 409 `not-started` (a pendência sai) e o 404 `no-pending` deixam o aviso; o `useOpFlow` já relê o estado (404,
  // e 409 sem prévia). Vale para o pedido e para a prévia do que falta, lida ao abrir a confirmação: a
  // operação que sumiu antes do clique já responde 404 `no-pending` ali.
  // Com a faixa fora da tela, nada vai para o estado.
  const withNotice = async <T,>(p: Promise<OpsResult<T>>) => {
    const r = await p
    if (unmounted().aborted) return r
    if (!r.ok && ((r.status === 409 && (r.code === 'other-operation' || r.code === 'not-started')) || (r.status === 404 && r.code === 'no-pending'))) {
      setNotice(r.errorKey)
      setNoticeFor(undefined)
    }
    return r
  }
  const resume = (s: OpStatusReply) => void ask({
    title: t(undoing ? 'propertyOps.undo.continue' : 'propertyOps.confirm.continue'),
    ...(undoing && {
      lines: p => remainingLines(t, p),
      undoneOp: s.op,
      failure: f => (f.code === 'not-undoable' ? t('propertyOps.undo.noRecord') : undefined),
    }),
    // A recusa de um renomear opção (o nome novo virou opção enquanto parada) fala da opção.
    option: s.op !== undefined && isOptionOp(s.op),
    preview: busy => withNotice(previewResume(ops.slug, busy)),
    start: (lost, busy, drops) => withNotice(resumeOp(ops.slug, 'continue', lost, s.id ?? null, busy, drops)),
  })
  // Quantas notas ficam sem a operação vem da prévia do que falta (`left`: as que não estão no
  // estado final). Sem ela, um texto sem número.
  const abandon = (s: OpStatusReply) => void ask({
    title: t(undoing ? 'propertyOps.undo.abandon' : 'propertyOps.confirm.abandon'),
    // Parado antes de decidir as notas: não há o que contar.
    ...(s.preparing && { note: t('propertyOps.undo.leftNothing') }),
    loadNote: s.preparing ? undefined : async busy => {
      const r = await withNotice(previewResume(ops.slug, busy))
      if (!r.ok && (r.status === 404 || r.status === 409) && !unmounted().aborted) ops.refresh()
      if (undoing) return abandonText(t, r.ok ? r.data.left : undefined)
      return r.ok && typeof r.data.left === 'number'
        ? t('propertyOps.confirm.left', { n: r.data.left })
        : t('propertyOps.confirm.leftUnknown')
    },
    start: (_lost, busy) => withNotice(resumeOp(ops.slug, 'abandon', s.id ?? null, busy)),
  })
  const undoable = s ? undoableId(s) : null
  const close = () => {
    closeTarget(stripRef.current, s?.op)?.focus()
    setNotice(null)
    setNoticeFor(undefined)
    ops.dismiss()
  }

  // Uma árvore só, com ou sem operação à mostra: a prévia aberta fica no mesmo lugar quando a operação
  // embaixo dela aparece, termina ou some, e não perde o foco. Com a prévia, um resultado sai da frente.
  const full = s !== null && !(undoConfirm && s.state === 'done') ? s : null
  const alone = !full && notice !== null && !flow
  return (
    <>
      <span ref={anchorRef} hidden />
      {full || undoConfirm || alone ? (
        <div
          ref={stripRef} tabIndex={-1} className={'vault-prop-op' + (flow ? ' is-confirming' : '')} onKeyDown={onKeyDown}
          onFocus={e => {
            focused.current = e.target
          }}
          onBlur={e => {
            // Trocar de janela também dispara isto, com o foco ainda no controle.
            if (document.activeElement !== e.target) focused.current = null
          }}
        >
          {full ? <OperationText s={full} base={ops.base} watchError={ops.watchError} /> : null}
          {notice && !flow ? <p className="vault-prop-error" role="alert">{t(notice)}</p> : null}
          {undoConfirm}
          {full && flow && !undoConfirm ? (
            <OpConfirm flow={flow as Flow} onConfirm={() => void confirm()} onCancel={cancel} />
          ) : null}
          {alone ? (
            <div className="vault-prop-op-actions">
              <button type="button" className="vault-prop-btn" onClick={closeNotice}>{t('propertyOps.op.close')}</button>
            </div>
          ) : null}
          {full && !flow ? (
            <div className="vault-prop-op-actions">
              {full.state === 'incomplete' && !full.preparing ? (
                <button
                  ref={resumeRef} type="button" className="vault-prop-btn is-primary"
                  onClick={() => {
                    opener.current = 'resume'
                    setNotice(null)
                    setNoticeFor(undefined)
                    openedFor.current = shownKey
                    resume(full)
                  }}
                >
                  {t(full.failures.length > 0 ? 'propertyOps.op.retry' : 'propertyOps.op.continue')}
                </button>
              ) : null}
              {full.state === 'incomplete' ? (
                <button
                  ref={abandonRef} type="button" className="vault-prop-btn"
                  onClick={() => {
                    opener.current = 'abandon'
                    setNotice(null)
                    setNoticeFor(undefined)
                    openedFor.current = shownKey
                    abandon(full)
                  }}
                >
                  {t('propertyOps.op.abandon')}
                </button>
              ) : null}
              {undoable !== null ? (
                <button ref={undoRef} type="button" className="vault-prop-btn" onClick={() => openUndo(undoable, 'undo')}>
                  {t('propertyOps.undo.button')}
                </button>
              ) : null}
              {full.state === 'done' ? (
                <button type="button" className="vault-prop-btn" onClick={close}>{t('propertyOps.op.close')}</button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

/** O que a operação é, como está e o que falhou. */
function OperationText({ s, base, watchError }: { s: OpStatusReply; base: string; watchError: string | null }) {
  const { t } = useI18n()
  // Um desfazer nunca fala com o texto da operação que ele desfaz.
  const undoing = s.undoOf !== undefined
  const failed = s.failures.length
  // `done` são as notas conferidas (o progresso); `written`, as gravadas (o resultado).
  const vars = { done: s.done, total: s.total, written: s.written, failed }
  // `done` com falhas só vem do Abandonar: as notas deixadas e os passos de configuração que não
  // se fizeram. Não há o que refazer ali (refazer a operação inteira duplicaria de novo).
  const text = watchError ? t('propertyOps.op.unwatched')
    : undoing ? undoStatusText(t, s) : s.state === 'running' ? t('propertyOps.op.running', vars)
      : failed > 0 && s.state === 'done' ? t('propertyOps.op.notCompleted', vars)
        : failed > 0 ? t('propertyOps.op.failed', vars)
          : s.state === 'incomplete' ? t('propertyOps.op.incomplete', vars)
            : t('propertyOps.op.done', vars)
  return (
    <>
      {undoing ? <p className="vault-prop-op-what">{undoWhat(t, s, !sameBase(s.base, base))}</p>
        : s.op ? <p className="vault-prop-op-what">{kindText(t, s.op)}</p> : null}
      <p className="vault-prop-op-text" role="status">{text}</p>
      {watchError ? <p className="vault-prop-error" role="alert">{t(watchError)}</p> : null}
      {undoing ? <UndoResult s={s} /> : null}
      {failed > 0 ? (
        <ul
          className="vault-prop-op-failures"
          aria-label={t(s.state !== 'done' ? 'propertyOps.op.failures'
            : undoing ? 'propertyOps.undo.notBack' : 'propertyOps.op.notCompletedList')}
        >
          {s.failures.slice(0, MAX_LISTED).map((f, i) => (
            <li key={i}>{`${clip(f.path, MAX_PATH)}: ${clip(reasonText(t, f), MAX_PATH)}`}</li>
          ))}
          {failed > MAX_LISTED ? <li>{t('propertyOps.undo.more', { n: failed - MAX_LISTED })}</li> : null}
        </ul>
      ) : null}
    </>
  )
}
