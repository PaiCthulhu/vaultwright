'use client'

// As notas apagadas de um vault, por cima do admin: ver a última versão de cada uma, recuperá-la e
// levar para outra nota os comentários que ficaram sem ela. As peças são as da janela do histórico, e
// ela fica aberta depois de cada ação: diz o que aconteceu e relê a lista.

import { useEffect, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import {
  BackButton, DayList, Failure, Half, HeadButtons, Loading, NO_KEYS, Shell, Strip, useRequest, useRestore,
} from '@/components/viewer/HistoryWindow'
import { findCommentTargets, moveComments, type CommentTarget } from '@/lib/comment-client'
import { fetchDeleted, fetchVersion } from '@/lib/history-client'
import { dayLabel, timeLabel } from '@/lib/history-text'

interface Row {
  path: string
  title: string
  at: number
  /** null = o histórico não a tem: só os comentários a lembram. */
  versionId: number | null
  comments?: number
}

type Move =
  | { step: 'idle' }
  | { step: 'search' }
  | { step: 'confirm' | 'busy'; to: CommentTarget }

const rowId = (n: Row) => `${n.versionId ?? 'lost'}:${n.path}`
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))

export function DeletedNotesWindow({ slug, vaultName, opener, onClose }: {
  slug: string
  vaultName: string
  opener: HTMLElement | null
  onClose: () => void
}) {
  const { t, locale } = useI18n()
  const [now] = useState(() => Date.now())
  const list = useRequest('deleted', signal => fetchDeleted(slug, signal))
  const data = list.result?.ok ? list.result.data : null
  const notes: Row[] = data?.notes ?? []
  const lost: Row[] = (data?.lost ?? []).map(n => ({ ...n, at: 0, versionId: null }))
  const [chosen, setChosen] = useState<Row | null>(null)
  const note = data ? chosen ?? notes[0] ?? lost[0] ?? null : null
  const versionId = note?.versionId ?? null
  const version = useRequest(
    note && versionId !== null ? rowId(note) : null, signal => fetchVersion(slug, note!.path, versionId!, signal),
  )
  const [mobileView, setMobileView] = useState<'list' | 'note'>('list')
  // Sempre vazia: depois de uma ação a lista escolhe outra nota, e com o foco no Recuperar um segundo
  // Enter a traria de volta sem ninguém pedir. Pelo mesmo motivo `reload` tira o foco dele.
  const noRestore = useRef<HTMLButtonElement>(null)

  const [move, setMove] = useState<Move>({ step: 'idle' })
  const [moveError, setMoveError] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const busyOptions = useBusyOptions()

  function reload(message: string) {
    setDone(message)
    setChosen(null)
    setMobileView('list')
    list.reload()
    // Da janela, o foco vai para o item escolhido quando a lista chega.
    document.activeElement?.closest<HTMLElement>('[role="dialog"]')?.focus()
  }
  const restore = useRestore(slug, () => reload(t('history.recovered')))
  const busy = restore.phase === 'busy' || move.step === 'busy'

  function toMove(next: Move) {
    setMove(next)
    setMoveError(null)
    setDone(null)
  }

  async function runMove(from: string, to: CommentTarget) {
    toMove({ step: 'busy', to })
    const options = busyOptions(setWaiting)
    const res = await moveComments(slug, from, to.path, options)
    if (options.signal.aborted) return
    if (!res.ok) {
      setMove({ step: 'confirm', to })
      return setMoveError(res.errorKey)
    }
    setMove({ step: 'idle' })
    if (res.moved === 0) return setMoveError('comments.move.none')
    reload(t(res.left > 0 ? 'comments.move.partial' : 'comments.move.done', { to: to.title }))
  }

  function onEscape() {
    if (move.step === 'search') toMove({ step: 'idle' })
    else if (move.step === 'confirm') toMove({ step: 'search' })
    else onClose()
  }

  const countText = (n: number) => (n === 1 ? t('comments.move.one') : t('comments.move.many', { n }))
  const label = note
    ? [note.title, folderOf(note.path), versionId === null ? '' : `${dayLabel(t, locale, note.at, now)}, ${timeLabel(locale, note.at)}`]
      .filter(Boolean).join(' · ')
    : ''

  return (
    <Shell
      opener={opener} title={t('history.deletedOf', { name: vaultName })} restoreRef={noRestore} onEscape={onEscape}
      controls={
        <HeadButtons
          label={t(restore.phase === 'busy' ? 'history.restoring' : 'history.recover')}
          short={t('history.recoverShort')} onClose={onClose} primary={move.step === 'idle' || move.step === 'search'}
          enabled={version.result?.ok === true && !busy}
          onRestore={() => {
            if (!note || versionId === null) return
            toMove({ step: 'idle' })
            void restore.run(note.path, versionId)
          }}
        />
      }
      strip={
        <>
          {/* Sempre montada: o leitor de tela só anuncia uma troca de texto. */}
          <div className="vault-history-strip" role="status">{restore.waiting || waiting ? t('history.waiting') : done}</div>
          <Strip errorKey={restore.errorKey ?? moveError} />
          {note?.comments ? (
            <CommentsStrip
              key={rowId(note)} slug={slug} count={note.comments} move={move} onMove={toMove} disabled={restore.phase === 'busy'}
              onConfirm={to => void runMove(note.path, to)}
            />
          ) : null}
        </>
      }
      body={
        <div className="vault-history-body" data-view={mobileView} data-side="version">
          <div className="vault-history-main">
            <div className="vault-history-tools">
              <BackButton label={t('history.backDeleted')} view={mobileView} onClick={() => setMobileView('list')} />
            </div>
            <div className="vault-history-halves">
              {note && versionId !== null ? (
                <Half
                  contentKey={rowId(note)} side="version" single result={version.result} differs={NO_KEYS} onRetry={version.reload}
                  label={label}
                />
              ) : null}
              {note && versionId === null ? (
                <section className="vault-history-half is-single" data-side="version" aria-label={label}>
                  <p className="vault-history-label">{label}</p>
                  <p className="vault-history-message">{t('history.lostNote')}</p>
                </section>
              ) : null}
            </div>
          </div>
          <div className="vault-history-list">
            {list.result === null ? <Loading /> : null}
            {list.result?.ok === false ? <Failure errorKey={list.result.errorKey} onRetry={list.reload} /> : null}
            {data && !note ? <p className="vault-history-message">{t('history.deletedEmpty')}</p> : null}
            {note ? (
              <DayList
                label={t('history.deletedNotes')} items={notes} tail={{ label: t('history.lostNotes'), items: lost }}
                idOf={rowId} selected={rowId(note)}
                onChoose={n => {
                  if (busy) return
                  restore.cancel()
                  toMove({ step: 'idle' })
                  setChosen(n)
                  setMobileView('note')
                }}
                renderItem={n => {
                  const details = [folderOf(n.path), n.comments ? countText(n.comments) : ''].filter(Boolean).join(' · ')
                  return (
                    <>
                      <span className="vault-history-when"><span>{n.title}</span></span>
                      {details ? <span className="vault-history-summary"><span>{details}</span></span> : null}
                    </>
                  )
                }}
              />
            ) : null}
          </div>
        </div>
      }
    />
  )
}

// Um passo por vez, e cada um começa com o foco no que ele pede: o anterior sai da tela com o dele.
function CommentsStrip({ slug, count, move, disabled, onMove, onConfirm }: {
  slug: string
  count: number
  move: Move
  disabled: boolean
  onMove: (next: Move) => void
  onConfirm: (to: CommentTarget) => void
}) {
  const { t } = useI18n()
  // O botão recebe o foco ao voltar da busca, e não quando a nota é escolhida na lista.
  const [searched, setSearched] = useState(false)

  if (move.step === 'search') {
    return (
      <div className="vault-history-strip vault-history-comments" role="group" aria-label={t('comments.move.start')}>
        <TargetSearch slug={slug} onChoose={to => onMove({ step: 'confirm', to })} onCancel={() => onMove({ step: 'idle' })} />
      </div>
    )
  }
  if (move.step !== 'idle') {
    const busy = move.step === 'busy'
    return (
      <div className="vault-history-strip vault-history-comments" role="group" aria-label={t('comments.move.start')}>
        <span>{t('comments.move.confirm', { to: move.to.path })}</span>
        <button
          type="button" className="vault-history-btn is-primary" aria-disabled={busy || undefined}
          onClick={() => { if (!busy) onConfirm(move.to) }}
        >
          {t(busy ? 'comments.move.busy' : 'comments.move.yes')}
        </button>
        {busy ? null : (
          <button type="button" className="vault-history-btn" autoFocus onClick={() => onMove({ step: 'search' })}>{t('common.cancel')}</button>
        )}
      </div>
    )
  }
  return (
    <div className="vault-history-strip vault-history-comments">
      <span>{count === 1 ? t('comments.move.infoOne') : t('comments.move.infoMany', { n: count })}</span>
      <button
        type="button" className="vault-history-btn" autoFocus={searched} aria-disabled={disabled || undefined}
        onClick={() => {
          if (disabled) return
          setSearched(true)
          onMove({ step: 'search' })
        }}
      >
        {t('comments.move.start')}
      </button>
    </div>
  )
}

const DEBOUNCE_MS = 200

function TargetSearch({ slug, onChoose, onCancel }: {
  slug: string
  onChoose: (to: CommentTarget) => void
  onCancel: () => void
}) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [asked, setAsked] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setAsked(query.trim()), DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])

  const [found, setFound] = useState<{ notes: CommentTarget[]; errorKey: string | null } | null>(null)
  useEffect(() => {
    const ctrl = new AbortController()
    void findCommentTargets(slug, asked, ctrl.signal).then(res => {
      if (!ctrl.signal.aborted) setFound(res.ok ? { notes: res.notes, errorKey: null } : { notes: [], errorKey: res.errorKey })
    })
    return () => ctrl.abort()
  }, [slug, asked])

  return (
    <div className="vault-history-search">
      <div className="vault-history-search-row">
        <input
          type="text" className="vault-history-input" autoFocus autoComplete="off" value={query}
          aria-label={t('comments.move.search')} placeholder={t('comments.move.search')} onChange={e => setQuery(e.target.value)}
        />
        <button type="button" className="vault-history-btn" onClick={onCancel}>{t('common.cancel')}</button>
      </div>
      {found === null ? <Loading /> : null}
      {found?.errorKey ? <p className="vault-history-message" role="alert">{t(found.errorKey)}</p> : null}
      {found && !found.errorKey && found.notes.length === 0 ? (
        <p className="vault-history-message" role="status">{t('comments.move.empty')}</p>
      ) : null}
      {found && found.notes.length > 0 ? (
        <ul className="vault-history-results" aria-label={t('comments.move.results')}>
          {found.notes.map(n => (
            <li key={n.path}>
              {/* Sem a classe do item da lista de notas: as setas e o foco daquela não valem aqui. */}
              <button type="button" className="vault-history-target" onClick={() => onChoose(n)}>
                <span>{n.title}</span>
                {folderOf(n.path) ? <span className="vault-history-count">{folderOf(n.path)}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
