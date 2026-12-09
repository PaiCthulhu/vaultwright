'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'

interface Props {
  slug: string | null // null = vault novo, que ainda não tem pasta lida
  value: string
  onChange: (value: string) => void
  inputId: string
  labelId?: string // rótulo do painel, que dá nome à lista
}

type Found = { images: string[]; matched: number }

const DEBOUNCE_MS = 150

export function adminImageUrl(slug: string, rel: string): string {
  return `/api/admin/vaults/${encodeURIComponent(slug)}/image?path=${encodeURIComponent(rel)}`
}

const thumbCls = 'h-8 w-12 flex-shrink-0 rounded border border-[var(--border)] bg-[var(--bg)]'

function Thumb({ slug, rel }: { slug: string; rel: string }) {
  // Capa antiga com a caixa diferente da do disco: a rota exige o caminho exato, e a miniatura
  // quebrada some (a linha segue com o caminho e o Remover).
  const [broken, setBroken] = useState(false)
  if (broken) return null
  return (
    // A rota do admin serve a própria imagem, atrás da sessão, e o navegador a reduz: um next/image
    // não acrescentaria nada.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={adminImageUrl(slug, rel)} alt="" loading="lazy" width={48} height={32} className={thumbCls} style={{ objectFit: 'cover' }} onError={() => setBroken(true)} />
  )
}

function splitPath(rel: string): { name: string; dir: string } {
  const i = rel.lastIndexOf('/')
  return i < 0 ? { name: rel, dir: '' } : { name: rel.slice(i + 1), dir: rel.slice(0, i) }
}

export function CoverPicker({ slug, value, onChange, inputId, labelId }: Props) {
  const { t } = useI18n()
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const [found, setFound] = useState<Found | null>(null)
  const [failed, setFailed] = useState(false)
  const [active, setActive] = useState(-1)
  const abortRef = useRef<AbortController | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function cancelPending() {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    abortRef.current?.abort()
    abortRef.current = null
  }

  // Ao desmontar, nenhum pedido nem temporizador sobra.
  useEffect(() => cancelPending, [])

  async function load(q: string) {
    if (slug === null) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    try {
      // `redirect: 'manual'`: sem sessão o proxy redireciona para /login, e seguir o redirect leria a
      // página de login como sucesso. O redirect opaco não é `ok`.
      const res = await fetch(`/api/admin/vaults/${encodeURIComponent(slug)}/images?q=${encodeURIComponent(q)}`, {
        redirect: 'manual',
        signal: ctrl.signal,
      })
      if (!res.ok) throw new Error('resposta')
      const body = (await res.json()) as Found
      if (ctrl.signal.aborted) return
      setFound({ images: body.images, matched: body.matched })
      setFailed(false)
      setActive(-1)
    } catch {
      if (ctrl.signal.aborted) return
      setFound(null)
      setFailed(true)
      setActive(-1)
    }
  }

  function close() {
    cancelPending()
    setOpen(false)
    setActive(-1)
  }

  function choose(rel: string) {
    close()
    setQuery('')
    setFound(null)
    setFailed(false)
    onChange(rel)
  }

  function onType(next: string) {
    setQuery(next)
    setOpen(true)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void load(next)
    }, DEBOUNCE_MS)
  }

  function onFocus() {
    setOpen(true)
    void load(query)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    const count = found?.images.length ?? 0
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) {
        setOpen(true)
        void load(query)
        return
      }
      if (count === 0) return
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActive((a) => (a < 0 ? (step > 0 ? 0 : count - 1) : (a + step + count) % count))
    } else if (e.key === 'Enter') {
      if (open && found && active >= 0 && active < count) {
        e.preventDefault()
        choose(found.images[active])
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
  }

  // A opção ativa acompanha o teclado: a lista rola (até 50 linhas, em 16rem).
  useEffect(() => {
    if (!open || active < 0) return
    document.getElementById(`${listId}-opt-${active}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active, listId])

  if (slug === null) {
    return <p className="text-[0.82rem] text-[var(--text-muted)]">{t('admin.cover.saveFirst')}</p>
  }

  const images = found?.images ?? []
  const optionId = (i: number) => `${listId}-opt-${i}`

  return (
    <div className="relative">
      <div className="mb-2 flex min-h-8 items-center gap-2.5">
        {value ? (
          <>
            <Thumb slug={slug} rel={value} />
            <span className="min-w-0 flex-1 truncate text-[0.82rem] text-[var(--text)]" title={value}>{value}</span>
            <button
              type="button"
              onClick={() => {
                onChange('')
                inputRef.current?.focus()
              }}
              className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-1 text-[0.8rem] text-[var(--text-muted)] transition hover:bg-[var(--accent-bg)]"
            >
              {t('admin.cover.remove')}
            </button>
          </>
        ) : (
          <span className="text-[0.82rem] text-[var(--text-muted)]">{t('admin.cover.none')}</span>
        )}
      </div>

      <input
        ref={inputRef}
        id={inputId}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        value={query}
        placeholder={t('admin.cover.search')}
        onChange={(e) => onType(e.target.value)}
        onFocus={onFocus}
        onBlur={close}
        onKeyDown={onKeyDown}
        className="w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-[0.9rem] text-[var(--text)] outline-none focus:border-[var(--accent)]"
      />

      {open && (
        <div
          // Clicar na rolagem, no pé ou num espaço vazio da lista não tira o foco da busca.
          onMouseDown={(e) => e.preventDefault()}
          className={
            found === null && !failed
              ? 'absolute left-0 right-0 z-20'
              : 'absolute left-0 right-0 z-20 mt-1 max-h-64 overflow-auto rounded-md border border-[var(--border)] shadow-lg'
          }
          style={found === null && !failed ? undefined : { background: 'var(--bg-secondary)' }}
        >
          <ul id={listId} role="listbox" aria-labelledby={labelId} className="m-0 list-none p-0">
            {images.map((rel, i) => {
              const { name, dir } = splitPath(rel)
              return (
                <li
                  key={rel}
                  id={optionId(i)}
                  role="option"
                  aria-label={rel}
                  aria-selected={i === active}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    choose(rel)
                  }}
                  className={`flex cursor-pointer items-center gap-2.5 px-3 py-1.5 ${i === active ? 'bg-[var(--accent-bg)]' : ''}`}
                >
                  <Thumb slug={slug} rel={rel} />
                  <span className="min-w-0 flex-1 truncate text-[0.85rem] text-[var(--text)]" title={rel}>
                    {name}
                    {dir && <span className="ml-2 text-[0.75rem] text-[var(--text-muted)]">{dir}</span>}
                  </span>
                </li>
              )
            })}
          </ul>
          {failed && (
            <p role="alert" className="px-3 py-2 text-[0.82rem] admin-error-text">{t('admin.cover.loadError')}</p>
          )}
          {found && (
            <div role="status">
              {images.length === 0 && (
                <p className="px-3 py-2 text-[0.82rem] text-[var(--text-muted)]">{t('admin.cover.empty')}</p>
              )}
              <p className="border-t border-[var(--border)] px-3 py-1.5 text-[0.72rem] text-[var(--text-muted)]">
                {t('admin.cover.count', { n: images.length, m: found.matched })}
                {found.matched > images.length && ` · ${t('admin.cover.refine')}`}
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
