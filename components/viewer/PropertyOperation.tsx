'use client'

// Operações de estrutura no bloco Propriedades: o estado da operação do vault (acompanhado
// enquanto roda), a configuração da base aberta no menu, o fluxo prévia → confirmação → início,
// e a faixa que mostra o progresso, a operação parada e o resultado. Nomes de propriedade, de
// base e de nota entram sempre como texto.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import { useUnmountSignal } from '@/components/shared/useUnmountSignal'
import type { CreatableFormat, FailureCode, OpPreview, OpStatus, PropertyOp } from '@/lib/property-ops'
import type { BaseConfigState, ConfigChange } from '@/lib/property-config'
import {
  fetchBaseConfig, fetchOperation, patchBaseConfig, previewOp, previewResume, resumeOp, startOp, watchOperation,
  type OpsFailure, type OpsResult,
} from '@/lib/property-ops-client'
import type { BusyOptions } from '@/lib/retry-busy'
import { foldKey } from '@/lib/nfc'

type TFunc = (key: string, vars?: Record<string, string | number>) => string

/** Os formatos que o menu e o "+ Adicionar" oferecem, na ordem da tela. Relação não se escolhe. */
export const CREATABLE_FORMATS: readonly CreatableFormat[] = [
  'text', 'number', 'select', 'multi-select', 'date', 'datetime', 'checkbox', 'url', 'email', 'phone',
]

const REFUSALS = new Set([
  'name', 'reserved', 'exists', 'filter', 'protected', 'readonly', 'title-property', 'nested', 'other-base',
  'other-type', 'unsupported-base', 'orphan', 'pending', 'running', 'disabled', 'option',
  'not-undoable', 'not-latest',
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
  return detail ? `${text}: ${detail}` : text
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

// ─── Estado da operação e da configuração da base ────────────────────────────

export interface BaseOps {
  slug: string
  base: string
  /** A operação do vault, como se sabe agora (`null` = nenhuma). */
  status: OpStatus | null
  /** O que a faixa desta base mostra, ou null. */
  shown: OpStatus | null
  started(status: OpStatus): void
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

export function useBaseOps(slug: string, manage: { base: string; operation?: OpStatus } | undefined): BaseOps | null {
  const base = manage?.base ?? ''
  const initial = manage?.operation ?? null
  const [status, setStatus] = useState<OpStatus | null>(initial)
  // Esta montagem viu a operação rodar ou a iniciou: só então o resultado (`done`) aparece. O
  // servidor guarda o último resultado até reiniciar, e ele não é notícia para quem chega depois.
  const [follow, setFollow] = useState(false)
  const [dismissed, setDismissed] = useState(false)

  // Um refresh traz o estado do servidor; enquanto acompanha uma que roda, o acompanhamento manda.
  const initialKey = initial ? JSON.stringify(initial) : ''
  const [seenInitial, setSeenInitial] = useState(initialKey)
  if (seenInitial !== initialKey) {
    setSeenInitial(initialKey)
    if (status?.state !== 'running') setStatus(initial)
  }
  const running = status?.state === 'running'
  if (running && !follow) setFollow(true)

  const enabled = manage !== undefined
  useEffect(() => {
    if (!running || !enabled) return
    return watchOperation(slug, s => setStatus(s))
  }, [running, slug, enabled])

  const refresh = useCallback(() => {
    void fetchOperation(slug).then(r => {
      if (r.ok) setStatus(r.data.state === 'idle' ? null : r.data)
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
  const mine = status && sameBase(status.base, base) ? status : null
  let shown: OpStatus | null = null
  if (mine && (mine.state === 'running' || mine.state === 'incomplete')) shown = mine
  else if (mine?.state === 'done' && follow && !dismissed) shown = mine
  return {
    slug, base, status, shown, config, loadConfig, changeConfig, refresh, retry, waiting: waitCount > 0,
    started(s) {
      setStatus(s)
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
export interface FlowSpec {
  title: string
  /** Sem prévia (Abandonar): a confirmação mostra só `note`. */
  preview?: (busy: BusyOptions) => Promise<OpsResult<OpPreview>>
  note?: string
  /** Sem prévia, a nota vem de uma leitura (Abandonar: quantas notas ficam); enquanto lê, "Conferindo". */
  loadNote?: (busy: BusyOptions) => Promise<string>
  /** Operação de opção: `exists` e `name` falam da opção. */
  option?: boolean
  start: (confirmedLost: number, busy: BusyOptions) => Promise<OpsResult<OpStatus>>
}
/**
 * A prévia e o início de uma operação de estrutura da base, para `useOpFlow`: o menu da propriedade
 * (renomear, tipo, duplicar, excluir) e a edição de uma opção (renomear e excluir a opção, cujas
 * recusas falam da opção).
 */
export function opFlowSpec(ops: BaseOps, op: PropertyOp, title: string): FlowSpec {
  return {
    title,
    option: isOptionOp(op),
    preview: busy => previewOp(ops.slug, ops.base, op, busy),
    start: (lost, busy) => startOp(ops.slug, ops.base, op, lost, busy),
  }
}

export interface Flow {
  spec: FlowSpec
  phase: 'analyzing' | 'confirm' | 'starting'
  preview: OpPreview | null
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
export function useOpFlow(ops: BaseOps, after?: () => void) {
  const { t } = useI18n()
  const [flow, setFlowState] = useState<Flow | null>(null)
  const ref = useRef<Flow | null>(null)
  const unmounted = useUnmountSignal()
  const setFlow = (f: Flow | null) => {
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

  async function ask(spec: FlowSpec) {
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
    if (!r.ok && (r.status === 404 || r.status === 409)) ops.refresh()
    if (ref.current?.spec !== spec) return
    setFlow(r.ok
      ? { spec, phase: 'confirm', preview: r.data, error: null }
      : { spec, phase: 'confirm', preview: null, error: failureText(t, r, spec.option) })
  }

  async function confirm() {
    const f = ref.current
    if (!f || f.phase !== 'confirm' || f.preview?.refusal) return
    const before = ops.status
    const { busy, block } = request()
    setFlow({ ...f, phase: 'starting', error: null })
    const r = await f.spec.start(f.preview?.lost ?? 0, busy)
    if (block.aborted) return
    const begun = (s: OpStatus) => {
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
    if (r.status === 404 || (r.status === 409 && !r.preview)) ops.refresh()
    if (ref.current?.spec !== f.spec) return
    // Perda maior que a confirmada: a prévia nova entra no lugar, e confirmar de novo vale por ela.
    setFlow({ ...f, phase: 'confirm', preview: r.preview ?? f.preview, error: failureText(t, r, f.spec.option) })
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
      {p ? (
        <ul className="vault-prop-op-counts">
          <li>{t('propertyOps.confirm.changed', { changed: p.changed, total: p.total })}</li>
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

export function PropertyOperation({ ops }: { ops: BaseOps }) {
  const { t } = useI18n()
  const unmounted = useUnmountSignal()
  const stripRef = useRef<HTMLDivElement>(null)
  const resumeRef = useRef<HTMLButtonElement>(null)
  const abandonRef = useRef<HTMLButtonElement>(null)
  // Confirmou Continuar, Tentar de novo ou Abandonar: o foco vai para a faixa, que segue à mostra
  // (a confirmação sumiu com o botão que tinha o foco).
  const { flow, ask, confirm, cancel } = useOpFlow(ops, () => stripRef.current?.focus())
  // Cancelar devolve o foco ao botão que abriu a confirmação, que só volta à tela no render seguinte.
  const opener = useRef<'resume' | 'abandon' | null>(null)
  // A confirmação que fechou sozinha (abaixo) com o foco nela: ele vai para a faixa, ou para o título
  // do bloco quando a faixa sumiu junto.
  const refocus = useRef(false)
  const titleRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (flow) return
    if (refocus.current) {
      refocus.current = false
      const now = document.activeElement
      if (!now || now === document.body) (stripRef.current ?? titleRef.current)?.focus()
      return
    }
    if (!opener.current) return
    const target = opener.current === 'resume' ? resumeRef.current : abandonRef.current
    opener.current = null
    target?.focus()
  }, [flow])
  // Ao mostrar a confirmação (e a cada fase dela), o foco vai para o Cancelar, como no menu: o
  // botão que a abriu sumiu, e o Confirmar fica desabilitado enquanto começa.
  const phase = flow?.phase ?? null
  useEffect(() => {
    if (!phase) return
    // Só troca quando acha: a faixa pode ter sumido no mesmo render (a releitura e a volta da
    // confirmação juntas), e o título guardado antes é o destino do foco.
    titleRef.current = stripRef.current?.closest('details.vault-properties')?.querySelector<HTMLElement>('summary.vault-properties-summary') ?? titleRef.current
    stripRef.current?.querySelector<HTMLElement>('.vault-prop-op-actions .vault-prop-btn:not(.is-primary)')?.focus()
  }, [phase])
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
    const now = document.activeElement
    refocus.current = !now || now === document.body || (stripRef.current?.contains(now) ?? false)
    cancel()
  }, [flow, shownKey, cancel])
  const s = ops.shown
  const closeNotice = () => {
    closeTarget(stripRef.current, undefined)?.focus()
    setNotice(null)
    setNoticeFor(undefined)
  }
  if (!s) {
    if (!notice || flow) return null
    return (
      <div ref={stripRef} tabIndex={-1} className="vault-prop-op">
        <p className="vault-prop-error" role="alert">{t(notice)}</p>
        <div className="vault-prop-op-actions">
          <button type="button" className="vault-prop-btn" onClick={closeNotice}>{t('propertyOps.op.close')}</button>
        </div>
      </div>
    )
  }
  const failed = s.failures.length
  // `done` são as notas conferidas (o progresso); `written`, as gravadas (o resultado).
  const vars = { done: s.done, total: s.total, written: s.written, failed }
  // `done` com falhas só vem do Abandonar: as notas deixadas e os passos de configuração que não
  // se fizeram. Não há o que refazer ali (refazer a operação inteira duplicaria de novo).
  const text = s.state === 'running' ? t('propertyOps.op.running', vars)
    : failed > 0 && s.state === 'done' ? t('propertyOps.op.notCompleted', vars)
      : failed > 0 ? t('propertyOps.op.failed', vars)
      : s.state === 'incomplete' ? t('propertyOps.op.incomplete', vars)
        : t('propertyOps.op.done', vars)

  // O 409 `other-operation` e o 404 `no-pending` deixam o aviso; o `useOpFlow` já relê o estado (404,
  // e 409 sem prévia). Vale para o pedido e para a prévia do que falta, lida ao abrir a confirmação: a
  // operação que sumiu antes do clique já responde 404 `no-pending` ali.
  // Com a faixa fora da tela, nada vai para o estado.
  const withNotice = async <T,>(p: Promise<OpsResult<T>>) => {
    const r = await p
    if (unmounted().aborted) return r
    if (!r.ok && ((r.status === 409 && r.code === 'other-operation') || (r.status === 404 && r.code === 'no-pending'))) {
      setNotice(r.errorKey)
      setNoticeFor(undefined)
    }
    return r
  }
  const resume = () => void ask({
    title: t('propertyOps.confirm.continue'),
    // A recusa de um renomear opção (o nome novo virou opção enquanto parada) fala da opção.
    option: s.op !== undefined && isOptionOp(s.op),
    preview: busy => withNotice(previewResume(ops.slug, busy)),
    start: (lost, busy) => withNotice(resumeOp(ops.slug, 'continue', lost, s.id ?? null, busy)),
  })
  // Quantas notas ficam sem a operação vem da prévia do que falta (`left`: as que não estão no
  // estado final). Sem ela, um texto sem número.
  const abandon = () => void ask({
    title: t('propertyOps.confirm.abandon'),
    loadNote: async busy => {
      const r = await withNotice(previewResume(ops.slug, busy))
      if (!r.ok && (r.status === 404 || r.status === 409) && !unmounted().aborted) ops.refresh()
      return r.ok && typeof r.data.left === 'number'
        ? t('propertyOps.confirm.left', { n: r.data.left })
        : t('propertyOps.confirm.leftUnknown')
    },
    start: (_lost, busy) => withNotice(resumeOp(ops.slug, 'abandon', s.id ?? null, busy)),
  })
  const { op } = s
  const close = () => {
    closeTarget(stripRef.current, op)?.focus()
    setNotice(null)
    setNoticeFor(undefined)
    ops.dismiss()
  }

  return (
    <div ref={stripRef} tabIndex={-1} className={'vault-prop-op' + (flow ? ' is-confirming' : '')}>
      {op ? <p className="vault-prop-op-what">{kindText(t, op)}</p> : null}
      <p className="vault-prop-op-text" role="status">{text}</p>
      {failed > 0 ? (
        <ul
          className="vault-prop-op-failures"
          aria-label={t(s.state === 'done' ? 'propertyOps.op.notCompletedList' : 'propertyOps.op.failures')}
        >
          {s.failures.map((f, i) => <li key={i}>{`${f.path}: ${reasonText(t, f)}`}</li>)}
        </ul>
      ) : null}
      {notice && !flow ? <p className="vault-prop-error" role="alert">{t(notice)}</p> : null}
      {flow ? (
        <OpConfirm flow={flow} onConfirm={() => void confirm()} onCancel={cancel} />
      ) : (
        <div className="vault-prop-op-actions">
          {s.state === 'incomplete' ? (
            <>
              <button
                ref={resumeRef} type="button" className="vault-prop-btn is-primary"
                onClick={() => {
                  opener.current = 'resume'
                  setNotice(null)
                  setNoticeFor(undefined)
                  openedFor.current = shownKey
                  resume()
                }}
              >
                {t(failed > 0 ? 'propertyOps.op.retry' : 'propertyOps.op.continue')}
              </button>
              <button
                ref={abandonRef} type="button" className="vault-prop-btn"
                onClick={() => {
                  opener.current = 'abandon'
                  setNotice(null)
                  setNoticeFor(undefined)
                  openedFor.current = shownKey
                  abandon()
                }}
              >
                {t('propertyOps.op.abandon')}
              </button>
            </>
          ) : null}
          {s.state === 'done' ? (
            <button type="button" className="vault-prop-btn" onClick={close}>{t('propertyOps.op.close')}</button>
          ) : null}
        </div>
      )}
    </div>
  )
}
