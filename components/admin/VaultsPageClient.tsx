'use client'

import { useState, useCallback } from 'react'
import { Topbar } from '@/components/shared/Topbar'
import { AdminSidebar } from './AdminSidebar'
import { VaultsTable } from './VaultsTable'
import { VaultDetailPanel } from './VaultDetailPanel'
import { BuildAllModal } from './BuildAllModal'
import { DeletedNotesWindow } from './DeletedNotesWindow'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { VaultRow } from '@/lib/vault-admin'

interface Props {
  initialVaults: VaultRow[]
  currentUsername: string
  isAdmin: boolean
}

export function VaultsPageClient({ initialVaults, currentUsername, isAdmin }: Props) {
  const { t } = useI18n()
  const [vaults, setVaults] = useState(initialVaults)
  const [selected, setSelected] = useState<VaultRow | null | 'new'>(null)
  const [showBuildAll, setShowBuildAll] = useState(false)
  // As notas apagadas de um vault, e o botão que as abriu.
  const [deleted, setDeleted] = useState<{ slug: string; name: string; opener: HTMLElement } | null>(null)

  // Um pedido em andamento no painel trava a troca de item: tabela, "+ Novo" e "Gerar todos".
  const [panelBusy, setPanelBusy] = useState(false)

  // Só recarrega a lista (o painel que o admin deixou para trás, ou o build que acabou).
  const reload = useCallback(async () => {
    const res = await fetch('/api/admin/vaults')
    if (res.ok) {
      const data = await res.json()
      setVaults(data.vaults)
    }
  }, [])
  const refresh = useCallback(async () => {
    await reload()
    setSelected(null)
  }, [reload])

  const panelVault = selected === 'new' ? null : selected
  const covered = selected !== null ? ' max-md:invisible' : ''

  return (
    <>
    <div className="flex h-screen flex-col overflow-hidden" style={{ background: 'var(--bg)' }} inert={deleted !== null}>
      <Topbar username={currentUsername} isAdmin={isAdmin} />
      <div className="flex flex-1 flex-col overflow-hidden md:flex-row">
        <AdminSidebar />
        <main className="relative flex flex-1 flex-col overflow-hidden">
          {/* Toolbar */}
          {/* Abaixo do md o painel cobre o main: o que fica atrás sai do Tab e da árvore de acessibilidade. */}
          <div className={'flex flex-shrink-0 flex-wrap items-center gap-3 border-b px-5 py-3.5 md:flex-nowrap' + covered} style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}>
            <h2 className="font-display text-xl text-[var(--text)]">{t('admin.vaults.title')}</h2>
            <div className="flex flex-1 justify-center">
              {vaults.length >= 1 && (
                <button
                  onClick={() => setShowBuildAll(true)}
                  disabled={panelBusy}
                  className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-sm font-semibold text-[var(--text)] transition hover:bg-[var(--accent-bg)] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {t('admin.vaults.buildAll')}
                </button>
              )}
            </div>
            <button
              onClick={() => setSelected('new')}
              disabled={panelBusy}
              className="ml-auto rounded-md bg-[var(--accent-strong)] md:ml-0 px-4 py-1.5 text-sm font-semibold text-[var(--on-accent)] hover:brightness-110 transition disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('admin.vaults.new')}
            </button>
          </div>

          {/* Scrollable content */}
          <div className={'flex-1 overflow-auto' + covered} style={{ background: 'var(--bg)' }}>
            <VaultsTable
              vaults={vaults}
              selectedSlug={selected && selected !== 'new' ? selected.slug : null}
              onSelect={(v) => setSelected(v)}
              disabled={panelBusy}
            />
          </div>

          {/* Detail panel (slide up via height) */}
          {selected !== null && (
            <VaultDetailPanel
              vault={panelVault}
              onClose={() => setSelected(null)}
              onSaved={refresh}
              onRefresh={reload}
              onBusyChange={setPanelBusy}
              onOpenDeleted={(opener) => { if (panelVault) setDeleted({ slug: panelVault.slug, name: panelVault.name, opener }) }}
            />
          )}
          {showBuildAll && (
            <BuildAllModal
              vaults={vaults.map((v) => ({ slug: v.slug, name: v.name }))}
              onClose={() => setShowBuildAll(false)}
              onFinished={reload}
            />
          )}
        </main>
      </div>
    </div>
    {deleted && (
      <DeletedNotesWindow slug={deleted.slug} vaultName={deleted.name} opener={deleted.opener} onClose={() => setDeleted(null)} />
    )}
    </>
  )
}
