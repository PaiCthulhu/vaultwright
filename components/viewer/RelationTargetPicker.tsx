'use client'

// A escolha do alvo de uma relação (uma base ou uma pasta do vault) e do limite de uma página, no
// menu da propriedade e no "+ Adicionar propriedade". O foco fica no campo de busca: as setas andam
// pela lista (`aria-activedescendant`), o Enter escolhe e o Esc volta. Nomes entram sempre como texto.

import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useI18n } from '@/components/i18n/I18nProvider'
import { MenuIcon } from '@/components/viewer/MenuIcon'
import { matchesSearch, normalizeForSearch, searchTokens } from '@/lib/gallery-search'
import { foldKey, sameKey } from '@/lib/nfc'
import type { RelationSetting } from '@/lib/relation-target'

type TFunc = (key: string, vars?: Record<string, string | number>) => string

/** O nome curto de um alvo: o último segmento, sem o `.base`. */
export const targetName = (target: string): string => target.slice(target.lastIndexOf('/') + 1).replace(/\.base$/i, '')

export const relationSetting = (target: string, limited: boolean): RelationSetting => ({ target, ...(limited && { limit: 1 as const }) })

/** O alvo (o caminho inteiro) e o limite numa frase, para a confirmação de uma operação. */
export const relationSummary = (t: TFunc, { target, limit }: RelationSetting): string =>
  t(limit === 1 ? 'propertyOps.relation.summaryLimit' : 'propertyOps.relation.summary', { target })

interface Item {
  path: string
  name: string
  id: string
}

export function RelationTargetPicker({ targets, value, onChoose, onBack, busyReason }: {
  targets: { bases: string[]; folders: string[] }
  /** O alvo e o limite de agora, ou null quando ainda não há. */
  value: RelationSetting | null
  onChoose: (setting: RelationSetting) => void
  onBack: () => void
  /** Por que não se pode escolher agora, ou null. */
  busyReason: string | null
}) {
  const { t } = useI18n()
  const id = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState('')
  const [limited, setLimited] = useState(value?.limit === 1)
  const blocked = busyReason !== null

  const all = [...targets.bases, ...targets.folders]
  const isCurrent = (path: string) => value !== null && sameKey(path, value.target)
  const [active, setActive] = useState<string | null>(() => all.find(isCurrent) ?? null)

  const names = new Map<string, number>()
  for (const p of all) names.set(foldKey(targetName(p)), (names.get(foldKey(targetName(p))) ?? 0) + 1)
  const repeated = (name: string) => (names.get(foldKey(name)) ?? 0) > 1

  // Busca pelo nome; com uma barra no texto, pelo caminho.
  const matching = (paths: readonly string[], text: string) => {
    const tokens = searchTokens(text)
    return paths.filter(p => matchesSearch(normalizeForSearch(text.includes('/') ? p : targetName(p)), tokens))
  }
  const groups = (['bases', 'folders'] as const).map(kind => ({
    kind,
    items: matching(targets[kind], query).map((path): Item => ({
      path, name: targetName(path), id: `${id}-${kind}-${targets[kind].indexOf(path)}`,
    })),
  })).filter(g => g.items.length > 0)
  const shown = groups.flatMap(g => g.items)
  const activeItem = shown.find(i => i.path === active)

  // A opção ativa fica à vista rolando só a lista, nunca a página.
  const activeId = activeItem?.id
  useLayoutEffect(() => {
    const list = listRef.current
    const el = activeId === undefined ? null : document.getElementById(activeId)
    if (!list || !el) return
    const box = list.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    if (r.top < box.top) list.scrollTop -= box.top - r.top
    else if (r.bottom > box.bottom) list.scrollTop += r.bottom - box.bottom
  }, [activeId])

  function search(text: string) {
    setQuery(text)
    setActive((text.trim() === '' ? all.find(isCurrent) : matching(all, text)[0]) ?? null)
  }

  function choose(path: string) {
    if (!blocked) onChoose(relationSetting(path, limited))
  }

  // Sem alvo ainda, o limite espera a escolha; com um, muda já.
  function toggleLimit() {
    if (blocked) return
    if (value) onChoose(relationSetting(value.target, !limited))
    else setLimited(!limited)
  }

  function onInputKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      // Também não envia o formulário em volta.
      e.preventDefault()
      if (activeItem && !e.nativeEvent.isComposing) choose(activeItem.path)
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    if (shown.length === 0) return
    const i = activeItem ? shown.indexOf(activeItem) : -1
    const next = e.key === 'ArrowDown' ? (i + 1) % shown.length : i <= 0 ? shown.length - 1 : i - 1
    setActive(shown[next].path)
  }

  return (
    <div
      className="vault-prop-target" role="group" aria-label={t('propertyOps.relation.target')}
      // O foco segue onde está: um clique no que não é controle (uma opção, um cabeçalho, um aviso) o
      // levaria para o body, e o Esc e as setas parariam.
      onMouseDown={e => {
        if (!(e.target instanceof Element && e.target.closest('input, button'))) e.preventDefault()
      }}
      onKeyDown={e => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        onBack()
      }}
    >
      <input
        className="vault-prop-keymenu-field"
        role="combobox" aria-expanded="true" aria-autocomplete="list"
        aria-controls={id + '-list'} aria-activedescendant={activeId}
        aria-describedby={blocked ? id + '-why' : undefined}
        aria-label={t('propertyOps.relation.search')} placeholder={t('propertyOps.relation.search')}
        autoComplete="off" value={query}
        onChange={e => search(e.target.value)} onKeyDown={onInputKey}
      />
      {blocked ? <span id={id + '-why'} className="vault-prop-keymenu-why">{busyReason}</span> : null}
      <div
        ref={listRef} id={id + '-list'} className="vault-prop-target-list" role="listbox"
        // O Chrome põe na ordem do Tab o que rola; a lista se percorre pelas setas, da busca.
        tabIndex={-1}
        aria-label={t('propertyOps.relation.target')} hidden={shown.length === 0}
      >
        {groups.map(g => (
          <div key={g.kind} role="group" aria-labelledby={`${id}-${g.kind}`}>
            <span id={`${id}-${g.kind}`} className="vault-prop-option-label">{t('propertyOps.relation.' + g.kind)}</span>
            {g.items.map(i => (
              <div
                key={i.path} id={i.id} role="option" aria-selected={isCurrent(i.path)} aria-disabled={blocked ? 'true' : undefined}
                className={'vault-prop-target-option' + (i === activeItem ? ' is-active' : '')}
                onClick={() => choose(i.path)}
              >
                <span className="vault-prop-keymenu-text">
                  <span className="vault-prop-keymenu-label">{i.name}</span>
                  {repeated(i.name) ? <span className="vault-prop-keymenu-why">{i.path}</span> : null}
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="vault-prop-keymenu-status" role="status">
          {t(all.length === 0 ? 'propertyOps.relation.empty' : 'propertyOps.relation.noMatch')}
        </p>
      ) : null}
      <div className="vault-prop-keymenu-sep" role="separator" />
      <button
        type="button" role="switch" aria-checked={limited} aria-disabled={blocked ? 'true' : undefined}
        aria-describedby={blocked ? id + '-why' : undefined}
        className="vault-prop-keymenu-item vault-prop-target-limit" onClick={toggleLimit}
      >
        <MenuIcon name="page" />
        <span className="vault-prop-keymenu-text">
          <span className="vault-prop-keymenu-label">{t('propertyOps.relation.single')}</span>
        </span>
        <span className="vault-prop-switch" aria-hidden="true" />
      </button>
      <button type="button" className="vault-prop-keymenu-item is-back" onClick={onBack}>
        <MenuIcon name="back" />
        <span className="vault-prop-keymenu-text">
          <span className="vault-prop-keymenu-label">{t('propertyOps.menu.back')}</span>
        </span>
      </button>
    </div>
  )
}
