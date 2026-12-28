'use client'

import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useHydrated } from '@/components/shared/useHydrated'
import { useBusyOptions } from '@/components/shared/useBusyOptions'
import type { CommentThread, PageComment } from '@/builder/types'
import {
  NO_LOCAL, authorLabel, dropDeleted, findComment, localAdd, localDelete, localEdit, mergeThreads, pruneLocal,
  type LocalComments,
} from '@/lib/comment-threads'
import {
  MAX_COMMENT_CHARS, deleteComment, newCommentKey, normalizeDraft, patchComment, postComment,
} from '@/lib/comment-client'
import { onPageConfirmed } from './page-change'

export interface CommentStripProps {
  slug: string
  // Caminho da nota comentada (a mãe).
  pagePath: string
  // Conversas do `PageMeta`, na ordem do build; ausente = nenhuma.
  threads?: CommentThread[]
  // username → nome de exibição (`null` = sem nome); fora do mapa = autor desconhecido.
  displayNames: Record<string, string | null>
  username: string
  isAdmin: boolean
}

// Quantas conversas aparecem antes do "Ver todos".
export const VISIBLE_THREADS = 3

const NO_THREADS: CommentThread[] = []

// O que o usuário está fazendo na faixa. Uma coisa por vez: enquanto há um campo aberto,
// os outros botões ficam desligados, para um clique não jogar fora o texto digitado.
type Action =
  | { kind: 'new' }
  | { kind: 'reply'; path: string } // caminho do principal
  | { kind: 'edit'; path: string }
  | { kind: 'delete'; path: string }

// Para onde o foco vai quando o controle que o tinha sai da tela: o botão de ação de um
// comentário, ou `null` para o "Escrever comentário".
type FocusTarget = { path: string; action: 'reply' | 'edit' | 'delete' } | null

// O HTML do comentário (render restrito do builder). Memoizado: o React 19 reaplica o
// innerHTML a cada objeto `{__html}` novo, e a faixa re-renderiza a cada tecla.
const CommentBody = memo(function CommentBody({ html }: { html: string }) {
  const inner = useMemo(() => ({ __html: html }), [html])
  const ref = useRef<HTMLDivElement>(null)
  // Link externo abre em nova aba, como os da nota.
  useEffect(() => {
    ref.current?.querySelectorAll<HTMLAnchorElement>('a[href^="http://"], a[href^="https://"]').forEach(a => {
      a.setAttribute('target', '_blank')
      a.setAttribute('rel', 'noopener noreferrer')
    })
  }, [html])
  return <div ref={ref} className="vault-comment-body" dangerouslySetInnerHTML={inner} />
})

export function CommentStrip({ slug, pagePath, threads, displayNames, username, isAdmin }: CommentStripProps) {
  const { t, locale } = useI18n()
  // A data local do navegador não pode sair no HTML do servidor (outro fuso daria erro de hidratação).
  const hydrated = useHydrated()
  const server = threads ?? NO_THREADS

  const [local, setLocal] = useState<LocalComments>(NO_LOCAL)
  const [expanded, setExpanded] = useState(false)
  const [action, setAction] = useState<Action | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  // O servidor respondeu 429 e o cliente espera para reenviar: o aviso de aguarde no lugar do erro.
  const [waiting, setWaiting] = useState(false)
  const [errorKey, setErrorKey] = useState<string | null>(null)
  const sectionRef = useRef<HTMLElement>(null)
  // As opções do reenvio de um pedido: o aviso de aguarde, e a espera acaba se a faixa sai da tela.
  // Depois disso, nada vai para o estado.
  const busyOptions = useBusyOptions()
  const retry = () => busyOptions(setWaiting)
  // O destino do foco do último `close`; `undefined` = nenhum pendente.
  const focusAfter = useRef<FocusTarget | undefined>(undefined)

  // Chegou um `PageMeta` novo (refresh depois do build): esquece o local que ele já traz.
  const [seen, setSeen] = useState(server)
  if (seen !== server) {
    setSeen(server)
    setLocal(l => pruneLocal(server, l))
  }

  // O `PageMeta` mais recente, para o que roda depois de um `await` (a resposta da API
  // pode chegar depois de um refresh).
  const serverRef = useRef(server)
  useEffect(() => {
    serverRef.current = server
  }, [server])

  // O vigia conferiu que a página mostrada é a do disco: sai o comentário daqui que um build já
  // publicou e outra pessoa apagou enquanto a aba estava oculta.
  useEffect(() => onPageConfirmed(builtFrom => setLocal(l => dropDeleted(serverRef.current, l, builtFrom))), [])

  // O último envio de comentário novo ou de resposta. Reenviar o mesmo texto depois de uma falha leva
  // a mesma chave: se o primeiro pedido chegou a gravar, o servidor devolve o que já existe.
  const sent = useRef<{ parent: string; body: string; key: string } | null>(null)

  const merged = useMemo(() => mergeThreads(server, local), [server, local])

  // O comentário em que o usuário mexia saiu da faixa (outra pessoa o apagou). O texto digitado não
  // some com ele: o campo passa para o topo. A confirmação de apagar não tem mais o que confirmar.
  const lost = action !== null && action.kind !== 'new' && findComment(merged, action.path) === null

  const dateFormat = useMemo(() => {
    try {
      return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' })
    } catch {
      return new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })
    }
  }, [locale])
  const formatDate = (iso: string): string => {
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? '' : dateFormat.format(d)
  }

  const normalized = normalizeDraft(draft)
  const tooLong = normalized.length > MAX_COMMENT_CHARS
  const canSend = !busy && !lost && normalized !== '' && !tooLong

  function open(next: Action, text = '') {
    setAction(next)
    setDraft(text)
    setErrorKey(null)
  }

  // Fechar tira da tela o controle que tinha o foco (o campo, a confirmação). `target` diz para
  // onde ele vai, para não cair no body.
  function close(target: FocusTarget = null) {
    sent.current = null
    focusAfter.current = target
    setAction(null)
    setDraft('')
    setErrorKey(null)
  }

  // O campo mudou de lugar, ou a confirmação saiu da tela: se o foco estava ali, caiu no body.
  useEffect(() => {
    if (!lost) return
    const now = document.activeElement
    if (now && now !== document.body) return
    const root = sectionRef.current
    const input = root?.querySelector<HTMLElement>('.vault-comment-input')
    ;(input ?? root?.querySelector<HTMLElement>('.vault-comments-write'))?.focus()
  }, [lost])

  // Volta a quem abriu, depois de o React tirar o campo da tela. Se o foco já saiu da faixa
  // (a resposta da API demorou e o usuário foi para outro lugar), fica onde está. O botão que
  // sumiu (o comentário apagado, a conversa atrás do "Ver todos") cede ao "Escrever comentário".
  useEffect(() => {
    if (action !== null || focusAfter.current === undefined) return
    const target = focusAfter.current
    focusAfter.current = undefined
    const now = document.activeElement
    if (now && now !== document.body) return
    const root = sectionRef.current
    if (!root) return
    const owner = target
      ? Array.from(root.querySelectorAll<HTMLElement>('[data-comment-path]')).find(el => el.dataset.commentPath === target.path)
      : undefined
    const button = owner?.querySelector<HTMLButtonElement>(`:scope > .vault-comment-actions [data-action="${target?.action}"]`)
    const next = button && !button.disabled ? button : root.querySelector<HTMLButtonElement>('.vault-comments-write')
    next?.focus()
  }, [action])

  // Uma falha deixa o campo (ou a confirmação) na tela, sem `close`: o Enviar e o Excluir ficaram
  // desligados durante o pedido e o navegador tirou o foco deles. Volta ao campo, ou ao Excluir da
  // confirmação, onde o Esc ainda a fecha. Com o foco noutro lugar, fica onde está.
  useEffect(() => {
    if (busy || action === null) return
    const now = document.activeElement
    if (now && now !== document.body) return
    const root = sectionRef.current
    const next = action.kind === 'delete'
      ? root?.querySelector<HTMLElement>('.vault-comment-confirm .vault-comment-btn.is-danger')
      : root?.querySelector<HTMLElement>('.vault-comment-input')
    next?.focus()
  }, [busy, action])

  // O "Ver todos" sai da tela com o clique: o foco vai para a primeira conversa que ele mostrou
  // (focável só por script, `tabIndex={-1}`).
  const [revealed, setRevealed] = useState<string | null>(null)
  useEffect(() => {
    if (!expanded || revealed === null) return
    const now = document.activeElement
    if (now && now !== document.body) return
    Array.from(sectionRef.current?.querySelectorAll<HTMLElement>('.vault-comment-thread') ?? [])
      .find(el => el.dataset.thread === revealed)
      ?.focus()
  }, [expanded, revealed])

  // Para onde o foco volta ao fechar a ação aberta sem apagar nada.
  function origin(a: Action): FocusTarget {
    return a.kind === 'new' ? null : { path: a.path, action: a.kind }
  }

  async function submit() {
    if (!action || action.kind === 'delete' || !canSend) return
    const opts = retry()
    setBusy(true)
    setErrorKey(null)
    try {
      if (action.kind === 'edit') {
        const current = findComment(merged, action.path)
        if (!current) {
          setErrorKey('comments.error.gone')
          return
        }
        const res = await patchComment(slug, current, normalized, opts)
        if (opts.signal.aborted) return
        const now = serverRef.current
        if (res.ok) {
          setLocal(l => localEdit(l, res.comment, now))
          close(origin(action))
        } else {
          // 409: o arquivo mudou. Mostra o comentário como está no disco e mantém o texto
          // digitado; o próximo "Salvar" já vai com a versão nova.
          const onDisk = res.comment
          if (onDisk) setLocal(l => localEdit(l, onDisk, now))
          setErrorKey(res.errorKey)
        }
        return
      }
      const parent = action.kind === 'reply' ? action.path : pagePath
      if (sent.current?.parent !== parent || sent.current.body !== normalized) {
        sent.current = { parent, body: normalized, key: newCommentKey() }
      }
      const res = await postComment(slug, parent, normalized, sent.current.key, opts)
      if (opts.signal.aborted) return
      if (res.ok) {
        // Se o refresh chegou antes desta resposta, o servidor já traz o comentário: guardar
        // a cópia local o faria voltar caso alguém o apagasse depois.
        const known = findComment(serverRef.current, res.comment.path) !== null
        if (!known) setLocal(l => localAdd(l, res.comment, res.replyTo, res.writtenAt))
        close(origin(action))
      } else {
        setErrorKey(res.errorKey)
      }
    } finally {
      if (!opts.signal.aborted) setBusy(false)
    }
  }

  async function confirmDelete() {
    if (!action || action.kind !== 'delete' || busy) return
    const path = action.path
    const opts = retry()
    setBusy(true)
    setErrorKey(null)
    try {
      const res = await deleteComment(slug, path, opts)
      if (opts.signal.aborted) return
      // 404: o comentário já não existe; para a faixa dá no mesmo que apagado.
      if (res.ok || res.status === 404) {
        // O botão que abriu sumiu com o comentário: era resposta, vai ao Responder do principal.
        const principal = merged.find(th => th.replies.some(r => r.path === path))?.comment.path
        setLocal(l => localDelete(l, path))
        close(principal ? { path: principal, action: 'reply' } : null)
      } else {
        setErrorKey(res.errorKey)
      }
    } finally {
      if (!opts.signal.aborted) setBusy(false)
    }
  }

  // O aviso de que o pedido espera para reenviar, no lugar do erro. `.is-waiting` segura o refresh
  // da aba (`isUserBusy`).
  const waitNote = waiting
    ? <p className="vault-comment-wait is-waiting" role="status">{t('comments.waiting')}</p>
    : null

  // A conversa em que o usuário está mexendo não some atrás do "Ver todos" se a ordem mudar.
  const pinned = action && action.kind !== 'new' ? action.path : null
  const visible = expanded
    ? merged
    : merged.filter(
        (th, i) =>
          i < VISIBLE_THREADS ||
          (pinned !== null && (th.comment.path === pinned || th.replies.some(r => r.path === pinned))),
      )
  const idle = action === null || (lost && action.kind === 'delete' && !busy)

  function form(kind: 'new' | 'reply' | 'edit') {
    const label = t(kind === 'new' ? 'comments.newLabel' : kind === 'reply' ? 'comments.replyLabel' : 'comments.editLabel')
    const placeholder = t(kind === 'reply' ? 'comments.replyPlaceholder' : 'comments.placeholder')
    const sendLabel = kind === 'edit'
      ? t(busy ? 'common.saving' : 'common.save')
      : t(busy ? 'comments.sending' : 'comments.send')
    return (
      <form
        className="vault-comment-form"
        onSubmit={e => {
          e.preventDefault()
          void submit()
        }}
      >
        <textarea
          className="vault-comment-input"
          aria-label={label}
          placeholder={placeholder}
          rows={3}
          value={draft}
          readOnly={busy}
          autoFocus={!lost}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        {tooLong && (
          <p className="vault-comment-error" role="alert">
            {t('comments.tooLong', { max: MAX_COMMENT_CHARS, count: normalized.length })}
          </p>
        )}
        {(lost || errorKey) && (
          <p className="vault-comment-error" role="alert">{t(lost ? 'comments.error.gone' : errorKey!)}</p>
        )}
        {waitNote}
        <div className="vault-comment-form-actions">
          <button type="submit" className="vault-comment-btn is-primary" disabled={!canSend}>{sendLabel}</button>
          <button type="button" className="vault-comment-btn" disabled={busy} onClick={() => action && close(origin(action))}>{t('common.cancel')}</button>
        </div>
      </form>
    )
  }

  function comment(c: PageComment, replyCount: number | null) {
    const isPrincipal = replyCount !== null
    const { name, handle } = authorLabel(c.author, displayNames)
    const mine = c.author === username
    const editing = action?.kind === 'edit' && action.path === c.path
    const deleting = action?.kind === 'delete' && action.path === c.path
    const n = replyCount ?? 0
    return (
      <div className={'vault-comment' + (isPrincipal ? '' : ' is-reply')} data-comment-path={c.path}>
        <div className="vault-comment-meta">
          {name !== '' && <span className="vault-comment-name">{name}</span>}
          {handle !== '' && <span className="vault-comment-handle">{handle}</span>}
          {name === '' && handle === '' && (
            <span className="vault-comment-name is-unknown">{t('comments.unknownAuthor')}</span>
          )}
          {c.createdAt && (
            <time className="vault-comment-date" dateTime={c.createdAt}>
              {hydrated ? formatDate(c.createdAt) : ''}
            </time>
          )}
          {c.updatedAt && (
            <span className="vault-comment-edited" title={hydrated ? formatDate(c.updatedAt) : undefined}>
              {t('comments.edited')}
            </span>
          )}
        </div>

        {editing ? form('edit') : <CommentBody html={c.html} />}

        {deleting && (
          <div
            className="vault-comment-confirm"
            role="alertdialog"
            aria-label={t('comments.delete')}
            onKeyDown={e => {
              if (e.key === 'Escape' && !busy) close({ path: c.path, action: 'delete' })
            }}
          >
            <p className="vault-comment-confirm-text">
              {n === 0
                ? t('comments.deleteConfirm')
                : t(n === 1 ? 'comments.deleteConfirmOne' : 'comments.deleteConfirmMany', { count: n })}
            </p>
            {errorKey && <p className="vault-comment-error" role="alert">{t(errorKey)}</p>}
            {waitNote}
            <div className="vault-comment-form-actions">
              <button type="button" className="vault-comment-btn is-danger" disabled={busy} onClick={() => void confirmDelete()}>
                {t(busy ? 'comments.deleting' : 'comments.delete')}
              </button>
              {/* O foco vai para o "Cancelar": a barra de botões saiu da tela e, sem isto, ele cairia no body. */}
              <button type="button" className="vault-comment-btn" disabled={busy} autoFocus onClick={() => close({ path: c.path, action: 'delete' })}>{t('common.cancel')}</button>
            </div>
          </div>
        )}

        {!editing && !deleting && (
          <div className="vault-comment-actions">
            {isPrincipal && (
              <button type="button" className="vault-comment-action" data-action="reply" disabled={!idle} onClick={() => open({ kind: 'reply', path: c.path })}>
                {t('comments.reply')}
              </button>
            )}
            {mine && (
              <button type="button" className="vault-comment-action" data-action="edit" disabled={!idle} onClick={() => open({ kind: 'edit', path: c.path }, c.body)}>
                {t('comments.edit')}
              </button>
            )}
            {(mine || isAdmin) && (
              <button type="button" className="vault-comment-action" data-action="delete" disabled={!idle} onClick={() => open({ kind: 'delete', path: c.path })}>
                {t('comments.delete')}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <section ref={sectionRef} className="vault-comments" aria-label={t('comments.title')}>
      <div className="vault-comments-head">
        <span className="vault-comments-title">{t('comments.title')}</span>
        <button type="button" className="vault-comment-btn vault-comments-write" disabled={!idle} onClick={() => open({ kind: 'new' })}>
          {t('comments.write')}
        </button>
      </div>

      {action?.kind === 'new' && form('new')}
      {lost && action.kind !== 'delete' && form(action.kind)}

      {merged.length === 0 && <p className="vault-comments-empty">{t('comments.empty')}</p>}

      {visible.map(th => (
        <div
          key={th.comment.path}
          className="vault-comment-thread"
          data-thread={th.comment.path}
          tabIndex={th.comment.path === revealed ? -1 : undefined}
        >
          {comment(th.comment, th.replies.length)}
          {(th.replies.length > 0 || (action?.kind === 'reply' && action.path === th.comment.path)) && (
            <div className="vault-comment-replies">
              {th.replies.map(r => (
                <div key={r.path}>{comment(r, null)}</div>
              ))}
              {action?.kind === 'reply' && action.path === th.comment.path && form('reply')}
            </div>
          )}
        </div>
      ))}

      {!expanded && merged.length > visible.length && (
        <button
          type="button"
          className="vault-comments-more"
          onClick={() => {
            setRevealed(merged.find(th => !visible.includes(th))?.comment.path ?? null)
            setExpanded(true)
          }}
        >
          {t('comments.showAll', { count: merged.length })}
        </button>
      )}
    </section>
  )
}
