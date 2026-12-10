'use client'

import { useState, useCallback } from 'react'
import { Topbar } from '@/components/shared/Topbar'
import { AdminSidebar } from './AdminSidebar'
import { UsersTable } from './UsersTable'
import { UserDetailPanel } from './UserDetailPanel'
import { useI18n } from '@/components/i18n/I18nProvider'
import type { UserPublic, VaultConfig } from '@/types'

interface Props {
  initialUsers: UserPublic[]
  vaults: VaultConfig[]
  currentUsername: string
  isAdmin: boolean
}

export function AdminPageClient({ initialUsers, vaults, currentUsername, isAdmin }: Props) {
  const { t } = useI18n()
  const [users, setUsers] = useState(initialUsers)
  const [selected, setSelected] = useState<UserPublic | null | 'new'>(null)
  // Muda a cada "+ Novo usuário": o painel remonta limpo, mesmo se já estava aberto em 'new'
  // (senão um usuário criado pela metade continuaria sendo editado)
  const [newPanelKey, setNewPanelKey] = useState(0)

  // Um pedido em andamento no painel trava a troca de item: tabela e "+ Novo usuário".
  const [panelBusy, setPanelBusy] = useState(false)

  // Só recarrega a lista (o painel que o admin deixou para trás respondeu).
  const reloadUsers = useCallback(async () => {
    const res = await fetch('/api/admin/users')
    if (res.ok) {
      const data = await res.json()
      setUsers(data.users)
    }
  }, [])
  const refreshUsers = useCallback(async () => {
    await reloadUsers()
    setSelected(null)
  }, [reloadUsers])

  const panelUser = selected === 'new' ? null : selected
  const covered = selected !== null ? ' max-md:invisible' : ''

  return (
    <div className="flex h-screen flex-col overflow-hidden" style={{ background: 'var(--bg)' }}>
      <Topbar username={currentUsername} isAdmin={isAdmin} />
      <div className="flex flex-1 flex-col overflow-hidden md:flex-row">
        <AdminSidebar />
        <main className="relative flex flex-1 flex-col overflow-hidden">
          {/* Toolbar */}
          {/* Abaixo do md o painel cobre o main: o que fica atrás sai do Tab e da árvore de acessibilidade. */}
          <div className={'flex flex-shrink-0 items-center gap-3 border-b px-5 py-3.5' + covered} style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}>
            <h2 className="font-display text-xl text-[var(--text)] mr-auto">{t('admin.users.title')}</h2>
            <button
              onClick={() => {
                setSelected('new')
                setNewPanelKey((k) => k + 1)
              }}
              disabled={panelBusy}
              className="rounded-md bg-[var(--accent-strong)] px-4 py-1.5 text-sm font-semibold text-[var(--on-accent)] hover:brightness-110 transition disabled:cursor-not-allowed disabled:opacity-60"
            >
              {t('admin.users.new')}
            </button>
          </div>

          {/* Scrollable content: users table */}
          <div className={'flex-1 overflow-auto' + covered} style={{ background: 'var(--bg)' }}>
            <UsersTable
              users={users}
              selectedId={selected && selected !== 'new' ? selected.id : null}
              onSelect={(u) => setSelected(u)}
              disabled={panelBusy}
            />
          </div>

          {/* Detail panel (slide up via height) */}
          {selected !== null && (
            <UserDetailPanel
              key={newPanelKey}
              user={panelUser}
              vaults={vaults}
              onClose={() => setSelected(null)}
              onSaved={refreshUsers}
              onRefresh={reloadUsers}
              onBusyChange={setPanelBusy}
            />
          )}
        </main>
      </div>
    </div>
  )
}
