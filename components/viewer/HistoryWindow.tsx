'use client'

// A janela do histórico, por cima do viewer: as versões de uma nota ao lado da atual, ou as notas
// apagadas do vault. Só é montada depois de um clique, no navegador: as datas locais e o DOM podem ser
// usados no render. Nada dela entra no `PageMeta`, e a classe `vault-history` segura a atualização
// automática da página (`isUserBusy`).
//
// Toda largura mostra a mesma árvore; o CSS (app/history.css) decide pelo tamanho da janela se cabem
// as duas metades, uma com o seletor, ou a lista e a versão uma por vez. Os `data-*` do corpo dizem o
// lado e a vista escolhidos.

import {
  useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject,
} from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import { useUnmountSignal } from '@/components/shared/useUnmountSignal'
import { HistoryFrame } from '@/components/viewer/HistoryFrame'
import { HistoryNote } from '@/components/viewer/HistoryNote'
import type { DeletedNote, VersionItem, VersionView } from '@/lib/history-api'
import { fetchDeleted, fetchHistory, fetchVersion, restoreNote, type HistoryResult } from '@/lib/history-client'
import {
  dayLabel, differingKeys, groupByDay, originText, pickVersion, summaryText, timeLabel,
} from '@/lib/history-text'

const NO_KEYS: ReadonlySet<string> = new Set()

// ─── Pedidos ──────────────────────────────────────────────────────────────────

/**
 * Lê uma vez por `key` (null = nada a pedir). O resultado só vale para a chave que o pediu, então uma
 * resposta atrasada nunca aparece no lugar de outra; trocar de chave ou desmontar cancela a que está
 * em voo.
 */
function useRequest<T>(key: string | null, run: (signal: AbortSignal) => Promise<HistoryResult<T>>) {
  const [attempt, setAttempt] = useState(0)
  const [got, setGot] = useState<{ id: string; result: HistoryResult<T> } | null>(null)
  const id = key === null ? null : `${attempt}:${key}`
  const runRef = useRef(run)
  useEffect(() => {
    runRef.current = run
  })
  useEffect(() => {
    if (id === null) return
    const ctrl = new AbortController()
    void runRef.current(ctrl.signal).then(result => {
      if (!ctrl.signal.aborted) setGot({ id, result })
    })
    return () => ctrl.abort()
  }, [id])
  return { result: got?.id === id ? got.result : null, reload: useCallback(() => setAttempt(a => a + 1), []) }
}

// `confirm` só existe ao restaurar uma versão: recuperar uma apagada não põe nada por cima.
function useRestore(slug: string, onRestored: (path: string) => void) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'busy'>('idle')
  const [waiting, setWaiting] = useState(false)
  const [errorKey, setErrorKey] = useState<string | null>(null)
  const busyOptions = useBusyOptions()
  const to = (next: 'idle' | 'confirm') => {
    setPhase(next)
    setErrorKey(null)
  }
  async function run(path: string, version: number) {
    setPhase('busy')
    setErrorKey(null)
    const busy = busyOptions(setWaiting)
    const res = await restoreNote(slug, path, version, busy)
    // A janela fechou: se a gravação chegou ao servidor, ela vale, e o vigia da página traz o resultado.
    if (busy.signal.aborted) return
    if (res.ok) return onRestored(res.data)
    setPhase('idle')
    setErrorKey(res.errorKey)
  }
  return { phase, waiting, errorKey, ask: () => to('confirm'), cancel: () => to('idle'), run }
}

// ─── A moldura: foco e teclado ────────────────────────────────────────────────

const FOCUSABLE = 'button, iframe'

// O navegador sabe se o elemento está escondido pelo CSS; onde não sabe, conta como à mostra.
const isShown = (el: Element) => el.checkVisibility?.() !== false

// Num quadro o foco vai para o corpo do documento dele, que é o que rola.
function focusStop(el: HTMLElement | undefined): void {
  el?.focus()
  if (el instanceof HTMLIFrameElement) el.contentDocument?.body.focus()
}

function giveBack(opener: HTMLElement | null, leaving?: RefObject<boolean>): void {
  if (!leaving?.current) opener?.focus()
}

function Shell({ opener, leaving, title, controls, strip, body, onEscape, restoreRef }: {
  opener: HTMLElement | null
  /** Vira true quando a janela fecha para dar lugar a outra coisa: o foco não volta a quem a abriu. */
  leaving?: RefObject<boolean>
  title: string
  controls: ReactNode
  strip: ReactNode
  body: ReactNode
  onEscape: () => void
  restoreRef: RefObject<HTMLButtonElement | null>
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const titleId = useId()

  // Entra na janela ao abrir e volta a quem a abriu ao fechar.
  useEffect(() => {
    rootRef.current?.focus()
    return () => giveBack(opener, leaving)
  }, [opener, leaving])

  // O que tinha o foco saiu da tela (a confirmação, a versão trocada, a lista no celular): o foco,
  // que cairia no body, vai para o Restaurar, senão para o item escolhido, senão para a janela.
  const keepFocus = useCallback(() => {
    const root = rootRef.current
    if (!root) return
    const inside = () => root.contains(document.activeElement) && isShown(document.activeElement!)
    const targets = [restoreRef.current, root.querySelector<HTMLElement>('.vault-history-item[aria-current]'), root]
    for (const el of targets) {
      if (inside()) return
      el?.focus()
    }
  }, [restoreRef])
  useEffect(keepFocus)
  // Sem render: a janela mudou de tamanho e o CSS escondeu uma metade ou a lista.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !rootRef.current) return
    const observer = new ResizeObserver(keepFocus)
    observer.observe(rootRef.current)
    return () => observer.disconnect()
  }, [keepFocus])

  const escapeRef = useRef(onEscape)
  useEffect(() => {
    escapeRef.current = onEscape
  })
  // Na captura da window: vale onde quer que o foco esteja, e o Esc não chega ao que está por baixo
  // (o grafo geral também fecha com ele).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      escapeRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  // O Tab anda sozinho, também para dentro e para fora dos quadros, de onde a página não ouve as
  // teclas. Nas duas pontas um guarda recebe o foco e o passa à outra.
  const wrap = (to: 'first' | 'last') => {
    const stops = Array.from(rootRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])
      .filter(el => el.tabIndex >= 0 && isShown(el) && !(el as HTMLIFrameElement).hidden)
    focusStop(to === 'first' ? stops[0] : stops.at(-1))
  }

  return (
    <div className="vault-history">
      <div ref={rootRef} className="vault-history-window" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        {/* Quem chega de fora da janela entra pelo começo. */}
        <span
          className="vault-history-guard" tabIndex={0} aria-hidden="true"
          onFocus={e => wrap(rootRef.current?.contains(e.relatedTarget) ? 'last' : 'first')}
        />
        <div className="vault-history-head">
          <h2 id={titleId} className="vault-history-title">{title}</h2>
          {controls}
        </div>
        {strip}
        {body}
        <span className="vault-history-guard" tabIndex={0} aria-hidden="true" onFocus={() => wrap('first')} />
      </div>
    </div>
  )
}

// ─── A lista, por dia ─────────────────────────────────────────────────────────

function DayList<T extends { at: number }>({ label, items, idOf, selected, onChoose, renderItem, renderAction }: {
  label: string
  items: T[]
  idOf: (item: T) => string
  selected: string | null
  onChoose: (item: T) => void
  renderItem: (item: T) => ReactNode
  /** O que age sobre a versão além de escolhê-la, abaixo dela. */
  renderAction?: (item: T) => ReactNode
}) {
  const { t, locale } = useI18n()
  const [now] = useState(() => Date.now())
  const baseId = useId()
  const ref = useRef<HTMLDivElement>(null)
  const buttons = () => Array.from(ref.current?.querySelectorAll<HTMLElement>('.vault-history-item') ?? [])

  // A lista chegou, e o foco ainda está na janela, onde entrou: vai para o item escolhido.
  useEffect(() => {
    const list = ref.current
    if (document.activeElement !== list?.closest('[role="dialog"]')) return
    list?.querySelector<HTMLElement>('.vault-history-item[tabindex="0"]')?.focus()
  }, [])

  // Uma página nova: o foco, que estava no "Carregar mais", vai para o primeiro item dela.
  const shown = useRef(items.length)
  useEffect(() => {
    const before = shown.current
    shown.current = items.length
    if (items.length > before) buttons()[before]?.focus()
  }, [items.length])

  function onKeyDown(e: ReactKeyboardEvent) {
    const all = buttons()
    const at = all.indexOf(document.activeElement as HTMLElement)
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: all.length - 1 }[e.key]
    if (at === -1 || to === undefined) return
    e.preventDefault()
    all[to]?.focus()
  }

  const tabStop = selected ?? (items[0] && idOf(items[0]))
  return (
    <div ref={ref} role="group" aria-label={label} onKeyDown={onKeyDown}>
      {groupByDay(items).map((group, i) => (
        <div key={idOf(group.items[0])}>
          <p id={`${baseId}-${i}`} className="vault-history-day">{dayLabel(t, locale, group.at, now)}</p>
          <ul className="vault-history-items" aria-labelledby={`${baseId}-${i}`}>
            {group.items.map(item => {
              const id = idOf(item)
              return (
                <li key={id}>
                  <button
                    type="button" className="vault-history-item" aria-current={id === selected || undefined}
                    tabIndex={id === tabStop ? 0 : -1} onClick={() => onChoose(item)}
                  >
                    {renderItem(item)}
                  </button>
                  {renderAction?.(item)}
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

function VersionLine({ version, oldest, isCurrent }: { version: VersionItem; oldest: boolean; isCurrent: boolean }) {
  const { t, locale } = useI18n()
  const { text, more, full } = summaryText(t, version, oldest)
  return (
    <>
      <span className="vault-history-when">
        <span>{timeLabel(locale, version.at)} · {originText(t, version)}</span>
        {isCurrent ? <span className="vault-history-tag">{t('history.current')}</span> : null}
      </span>
      {/* O que uma operação fez termina no número de notas: não se corta. */}
      <span className={`vault-history-summary${version.operation ? ' is-whole' : ''}`} title={full}>
        <span>{text}</span>
        {more > 0 ? <>{' '}<span className="vault-history-count">{t('history.more', { n: more })}</span></> : null}
      </span>
    </>
  )
}

// ─── Uma metade ───────────────────────────────────────────────────────────────

// Uma versão sem conteúdo, ou com ele danificado: pedir de novo dá o mesmo.
const FINAL_ERRORS = new Set(['history.error.no-content', 'history.error.damaged'])

function Half({ side, label, note, contentKey, single = false, result, differs, errorKey, onRetry }: {
  side: 'version' | 'current'
  label: string
  /** Um recado curto ao lado do rótulo. */
  note?: string
  contentKey: string
  single?: boolean
  /** null = carregando. */
  result: HistoryResult<VersionView> | null
  differs: ReadonlySet<string>
  /** Um texto no lugar do que a falha diria, e que não se resolve tentando de novo. */
  errorKey?: string
  onRetry: () => void
}) {
  return (
    <section
      className={`vault-history-half${single ? ' is-single' : ''}`} data-side={side} aria-label={label}
      aria-busy={result === null || undefined}
    >
      <p className="vault-history-label">{note ? `${label} · ${note}` : label}</p>
      {result === null ? <Loading /> : null}
      {result?.ok === false ? (
        <Failure
          errorKey={errorKey ?? result.errorKey}
          onRetry={errorKey !== undefined || FINAL_ERRORS.has(result.errorKey) ? undefined : onRetry}
        />
      ) : null}
      <HistoryFrame title={label} contentKey={contentKey} single={single} loading={<Loading />}>
        {result?.ok ? <HistoryNote key={contentKey} rendered={result.data.rendered} differs={differs} /> : null}
      </HistoryFrame>
    </section>
  )
}

function Loading() {
  const { t } = useI18n()
  return (
    <p className="vault-history-message" role="status">
      <span className="vault-history-spinner" aria-hidden="true" /> {t('history.loading')}
    </p>
  )
}

function Failure({ errorKey, onRetry }: { errorKey: string; onRetry?: () => void }) {
  const { t } = useI18n()
  return (
    <div className="vault-history-message" role="alert">
      <p>{t(errorKey)}</p>
      {onRetry ? <button type="button" className="vault-history-btn" onClick={onRetry}>{t('history.retry')}</button> : null}
    </div>
  )
}

function Strip({ errorKey }: { errorKey: string | null }) {
  const { t } = useI18n()
  return errorKey ? <div className="vault-history-strip" role="alert">{t(errorKey)}</div> : null
}

function HeadButtons({ restoreRef, label, short, primary = true, enabled, onRestore, onClose }: {
  restoreRef: RefObject<HTMLButtonElement | null>
  label: string
  /** O começo de `label`, que é o que cabe no celular. */
  short: string
  /** false = há outro botão principal à mostra (a confirmação). */
  primary?: boolean
  enabled: boolean
  onRestore: () => void
  onClose: () => void
}) {
  const { t } = useI18n()
  return (
    <>
      {/* aria-disabled, e não disabled: desligado ele continua a receber o foco de volta. */}
      <button
        ref={restoreRef} type="button" className={`vault-history-btn vault-history-restore${primary ? ' is-primary' : ''}`}
        aria-disabled={!enabled || undefined} onClick={() => { if (enabled) onRestore() }}
      >
        {label.startsWith(short) ? <>{short}<span className="vault-history-long">{label.slice(short.length)}</span></> : label}
      </button>
      <button type="button" className="vault-history-btn" onClick={onClose}>{t('history.close')}</button>
    </>
  )
}

// Só aparece no celular. Abrir uma versão esconde a lista, que tinha o foco: ele vem para cá, e não
// para o Restaurar, onde um segundo Enter agiria.
function BackButton({ label, view, onClick }: { label: string; view: 'list' | 'note'; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (view === 'note' && ref.current?.checkVisibility?.()) ref.current.focus()
  }, [view])
  return <button ref={ref} type="button" className="vault-history-btn vault-history-back" onClick={onClick}>{label}</button>
}

// ─── As versões de uma nota ───────────────────────────────────────────────────

interface WindowProps {
  slug: string
  /** Quem abriu a janela: recebe o foco de volta. */
  opener: HTMLElement | null
  onClose: () => void
  /** A nota voltou: o caminho dela no disco. */
  onRestored: (path: string) => void
  /**
   * Desfazer a operação `id`. Sem ela, nada oferece isso. A janela pede para fechar e chama em seguida,
   * no mesmo evento, e não mexe no foco: ele é de quem recebe, depois que a janela sair.
   */
  onUndoOperation?: (id: string) => void
}

function NoteHistory({ slug, opener, path, title, onClose, onRestored, onUndoOperation }: WindowProps & { path: string; title: string }) {
  const { t, locale } = useI18n()
  const [now] = useState(() => Date.now())
  const first = useRequest('list', signal => fetchHistory(slug, path, undefined, signal))
  const list = first.result?.ok ? first.result.data : null

  // As páginas depois da primeira. `next` undefined = nenhuma pedida ainda.
  const [older, setOlder] = useState<{ versions: VersionItem[]; next?: number | null }>({ versions: [] })
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const unmounted = useUnmountSignal()
  const versions = [...(list?.versions ?? []), ...older.versions]
  const next = older.next === undefined ? list?.next ?? null : older.next

  const [chosen, setChosen] = useState<number | null>(null)
  const selected = chosen ?? (list && pickVersion(list))
  const version = useRequest(
    selected === null ? null : String(selected), signal => fetchVersion(slug, path, selected!, signal),
  )
  const current = useRequest('current', signal => fetchVersion(slug, path, 'current', signal))

  const [side, setSide] = useState<'version' | 'current'>('version')
  const [mobileView, setMobileView] = useState<'list' | 'note'>('list')
  const restore = useRestore(slug, onRestored)
  const restoreRef = useRef<HTMLButtonElement>(null)

  const leaving = useRef(false)

  function undo(id: string) {
    if (restore.phase === 'busy') return
    leaving.current = true
    onClose()
    onUndoOperation?.(id)
  }

  async function loadMore() {
    if (loadingMore || next === null) return
    setLoadingMore(true)
    setMoreError(null)
    const signal = unmounted()
    const res = await fetchHistory(slug, path, next, signal)
    if (signal.aborted) return
    setLoadingMore(false)
    if (!res.ok) return setMoreError(res.errorKey)
    // Um item nunca entra duas vezes: ele é a chave da linha.
    const seen = new Set(versions.map(v => v.id))
    setOlder({ versions: [...older.versions, ...res.data.versions.filter(v => !seen.has(v.id))], next: res.data.next })
  }

  function choose(v: VersionItem) {
    if (restore.phase === 'busy') return
    restore.cancel()
    setChosen(v.id)
    setSide('version')
    setMobileView('note')
  }

  const shown = version.result?.ok ? version.result.data : null
  const today = current.result?.ok ? current.result.data : null
  const differs = shown && today ? differingKeys(shown.marks, today.marks) : NO_KEYS
  const item = versions.find(v => v.id === selected)
  const label = item
    ? `${dayLabel(t, locale, item.at, now)}, ${timeLabel(locale, item.at)} · ${originText(t, item)}` +
      (shown?.isCurrent ? ` · ${t('history.sameAsCurrent')}` : '')
    : ''
  const gone = list?.current === 'deleted'

  return (
    <Shell
      opener={opener} leaving={leaving} title={title} restoreRef={restoreRef} onEscape={restore.phase === 'confirm' ? restore.cancel : onClose}
      controls={
        <HeadButtons
          restoreRef={restoreRef} label={t('history.restore')} short={t('history.confirmYes')}
          primary={restore.phase === 'idle'} onRestore={restore.ask} onClose={onClose}
          enabled={shown !== null && !shown.isCurrent && restore.phase === 'idle'}
        />
      }
      strip={restore.phase === 'idle' ? <Strip errorKey={restore.errorKey} /> : (
        <div className="vault-history-strip vault-history-confirm" role="group" aria-label={t('history.restore')}>
          <span role="status">{t(restore.waiting ? 'history.waiting' : gone ? 'history.confirmDeleted' : 'history.confirm')}</span>
          <button
            type="button" className="vault-history-btn is-primary" aria-disabled={restore.phase === 'busy' || undefined}
            onClick={() => { if (restore.phase === 'confirm' && selected !== null) void restore.run(path, selected) }}
          >
            {t(restore.phase === 'busy' ? 'history.restoring' : 'history.confirmYes')}
          </button>
          {restore.phase === 'confirm' ? (
            <button type="button" className="vault-history-btn" autoFocus onClick={restore.cancel}>{t('common.cancel')}</button>
          ) : null}
        </div>
      )}
      body={
        <div className="vault-history-body" data-view={mobileView} data-side={selected === null ? 'current' : side}>
          <div className="vault-history-main">
            <div className="vault-history-tools">
              <BackButton label={t('history.back')} view={mobileView} onClick={() => setMobileView('list')} />
              {selected !== null ? (
                <div className="vault-history-switch" role="group" aria-label={t('history.compare')}>
                  {(['version', 'current'] as const).map(s => (
                    <button key={s} type="button" aria-pressed={side === s} onClick={() => setSide(s)}>
                      {t(s === 'version' ? 'history.thisVersion' : 'history.current')}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="vault-history-halves">
              {selected !== null ? (
                <Half contentKey={String(selected)} side="version" label={label} result={version.result} differs={differs} onRetry={version.reload} />
              ) : null}
              <Half
                side="current" contentKey="current" label={t('history.current')} single={selected === null}
                note={list && selected === null && versions.length > 0 ? t('history.onlyCurrent') : undefined}
                result={current.result} differs={differs}
                errorKey={gone ? 'history.noCurrent' : undefined} onRetry={current.reload}
              />
            </div>
          </div>
          <div className="vault-history-list">
            {first.result === null ? <Loading /> : null}
            {first.result?.ok === false ? <Failure errorKey={first.result.errorKey} onRetry={first.reload} /> : null}
            {list && versions.length === 0 ? <p className="vault-history-message">{t('history.empty')}</p> : null}
            {list && versions.length > 0 ? (
              <>
                {list.current === 'unsaved' ? <p className="vault-history-message">{t('history.unsaved')}</p> : null}
                <DayList
                  label={t('history.list')} items={versions} idOf={v => String(v.id)} onChoose={choose}
                  selected={selected === null ? null : String(selected)}
                  renderAction={({ operation }) => (onUndoOperation && operation?.undoable ? (
                    <button type="button" className="vault-history-undo" onClick={() => undo(operation.id)}>
                      {t('history.undoOperation')}
                    </button>
                  ) : null)}
                  renderItem={v => (
                    <VersionLine
                      version={v} oldest={next === null && v === versions.at(-1)}
                      isCurrent={list.current === 'saved' && v === versions[0]}
                    />
                  )}
                />
              </>
            ) : null}
            {moreError ? <p className="vault-history-message" role="alert">{t(moreError)}</p> : null}
            {next !== null ? (
              <button
                type="button" className="vault-history-btn vault-history-load" aria-disabled={loadingMore || undefined}
                onClick={() => void loadMore()}
              >
                {t(loadingMore ? 'history.loading' : 'history.loadMore')}
              </button>
            ) : null}
          </div>
        </div>
      }
    />
  )
}

// ─── As notas apagadas ────────────────────────────────────────────────────────

const deletedId = (n: DeletedNote) => `${n.versionId}:${n.path}`
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

function DeletedNotes({ slug, opener, onClose, onRestored }: WindowProps) {
  const { t, locale } = useI18n()
  const [now] = useState(() => Date.now())
  const list = useRequest('deleted', signal => fetchDeleted(slug, signal))
  const notes = list.result?.ok ? list.result.data.notes : null
  const [chosen, setChosen] = useState<DeletedNote | null>(null)
  const note = chosen ?? notes?.[0] ?? null
  const version = useRequest(note && deletedId(note), signal => fetchVersion(slug, note!.path, note!.versionId, signal))
  const [mobileView, setMobileView] = useState<'list' | 'note'>('list')
  const restore = useRestore(slug, onRestored)
  const restoreRef = useRef<HTMLButtonElement>(null)

  return (
    <Shell
      opener={opener} title={t('history.deletedNotes')} restoreRef={restoreRef} onEscape={onClose}
      controls={
        <HeadButtons
          restoreRef={restoreRef} label={t(restore.phase === 'busy' ? 'history.restoring' : 'history.recover')} short={t('history.recoverShort')} onClose={onClose}
          enabled={version.result?.ok === true && restore.phase === 'idle'}
          onRestore={() => { if (note) void restore.run(note.path, note.versionId) }}
        />
      }
      strip={restore.waiting
        ? <div className="vault-history-strip" role="status">{t('history.waiting')}</div>
        : <Strip errorKey={restore.errorKey} />}
      body={
        <div className="vault-history-body" data-view={mobileView} data-side="version">
          <div className="vault-history-main">
            <div className="vault-history-tools">
              <BackButton label={t('history.backDeleted')} view={mobileView} onClick={() => setMobileView('list')} />
            </div>
            <div className="vault-history-halves">
              {note ? (
                <Half
                  contentKey={deletedId(note)} side="version" single result={version.result} differs={NO_KEYS} onRetry={version.reload}
                  label={[note.title, folderOf(note.path), `${dayLabel(t, locale, note.at, now)}, ${timeLabel(locale, note.at)}`]
                    .filter(Boolean).join(' · ')}
                />
              ) : null}
            </div>
          </div>
          <div className="vault-history-list">
            {list.result === null ? <Loading /> : null}
            {list.result?.ok === false ? <Failure errorKey={list.result.errorKey} onRetry={list.reload} /> : null}
            {notes?.length === 0 ? <p className="vault-history-message">{t('history.deletedEmpty')}</p> : null}
            {notes && notes.length > 0 ? (
              <DayList
                label={t('history.deletedNotes')} items={notes} idOf={deletedId} selected={note && deletedId(note)}
                onChoose={n => {
                  if (restore.phase === 'busy') return
                  restore.cancel()
                  setChosen(n)
                  setMobileView('note')
                }}
                renderItem={n => (
                  <>
                    <span className="vault-history-when">{n.title}</span>
                    {folderOf(n.path) ? <span className="vault-history-summary"><span>{folderOf(n.path)}</span></span> : null}
                  </>
                )}
              />
            ) : null}
          </div>
        </div>
      }
    />
  )
}

/** `note` null = as notas apagadas do vault. Uma `key` por nota: trocar de nota começa do zero. */
export function HistoryWindow({ note, ...props }: WindowProps & { note: { path: string; title: string } | null }) {
  return note ? <NoteHistory {...props} path={note.path} title={note.title} /> : <DeletedNotes {...props} />
}
