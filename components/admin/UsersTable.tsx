'use client'

import { useI18n } from '@/components/i18n/I18nProvider'
import { openOnKey } from './row-keys'
import type { UserPublic } from '@/types'

interface Props {
  users: UserPublic[]
  selectedId: number | null
  onSelect: (user: UserPublic) => void
  // Com pedido em andamento num painel, a troca de item fica travada.
  disabled?: boolean
}

export function UsersTable({ users, selectedId, onSelect, disabled = false }: Props) {
  const { t } = useI18n()
  return (
    <div className="overflow-auto">
      <table className="w-full border-collapse text-[0.9rem]">
        <thead>
          <tr className="sticky top-0 border-b" style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}>
            <th className="px-4 py-2.5 text-left text-[0.72rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">{t('admin.users.colUser')}</th>
            <th className="px-4 py-2.5 text-left text-[0.72rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">{t('admin.users.colRole')}</th>
            <th className="px-4 py-2.5 text-left text-[0.72rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">{t('admin.users.colVaults')}</th>
            <th className="px-4 py-2.5 text-left text-[0.72rem] font-semibold uppercase tracking-wider text-[var(--text-muted)]">{t('admin.users.colCreated')}</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr
              key={u.id}
              tabIndex={0}
              aria-disabled={disabled ? true : undefined}
              onClick={disabled ? undefined : () => onSelect(u)}
              onKeyDown={disabled ? undefined : openOnKey(() => onSelect(u))}
              className={`admin-row border-b transition${disabled ? ' admin-row-disabled' : ' cursor-pointer'}${selectedId === u.id ? ' admin-row-selected' : ''}`}
              style={{ borderColor: 'var(--border)' }}
            >
              <td className="px-4 py-3 font-semibold text-[var(--text)]">{u.username}</td>
              <td className="px-4 py-3">
                <span className={`rounded px-2.5 py-0.5 text-xs font-semibold ${u.isAdmin ? 'bg-[var(--accent-bg)] admin-accent-text' : 'bg-[var(--bg-secondary)] text-[var(--text-muted)]'}`}>
                  {u.isAdmin ? t('admin.users.roleAdmin') : t('admin.users.roleUser')}
                </span>
              </td>
              <td className="px-4 py-3">
                {u.isAdmin ? (
                  <span className="text-[var(--text-muted)] text-sm">{t('admin.users.allVaults')}</span>
                ) : u.vaults.length > 0 ? (
                  u.vaults.map((v) => (
                    <span key={v.slug} className="mr-1.5 inline-block rounded border border-[var(--accent-border)] bg-[var(--accent-bg)] px-2 py-0.5 text-xs admin-accent-text">
                      {v.slug}
                      {v.level === 'editor' && (
                        <>
                          {' '}
                          <span className="text-[0.65rem] opacity-70">{t('admin.users.editorBadge')}</span>
                        </>
                      )}
                    </span>
                  ))
                ) : (
                  <span className="text-[var(--text-muted)] text-sm">{t('admin.users.noVaults')}</span>
                )}
              </td>
              <td className="px-4 py-3 text-[var(--text-muted)] text-sm">
                {new Date(u.createdAt).toLocaleDateString('pt-BR')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
