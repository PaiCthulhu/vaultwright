'use client'

import { usePathname } from 'next/navigation'
import Link from 'next/link'
import { useI18n } from '@/components/i18n/I18nProvider'

export function AdminSidebar() {
  const pathname = usePathname()
  const { t } = useI18n()
  const items = [
    { href: '/admin', label: t('admin.nav.users') },
    { href: '/admin/vaults', label: t('admin.nav.vaults') },
    { href: '/', label: t('admin.nav.back') },
  ]
  return (
    <aside className="flex w-full flex-shrink-0 flex-row flex-wrap items-center gap-1 border-b px-2 py-2 md:w-[200px] md:flex-col md:flex-nowrap md:items-stretch md:border-b-0 md:border-r md:py-4" style={{ background: 'var(--bg-secondary)', borderColor: 'var(--border)' }}>
      <p className="mb-2 hidden px-3 text-[0.68rem] font-semibold uppercase tracking-widest text-[var(--text-muted)] md:block">{t('admin.nav.section')}</p>
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          aria-current={pathname === item.href ? 'page' : undefined}
          className={`rounded-md px-3 py-2 text-[0.88rem] transition ${
            pathname === item.href
              ? 'admin-nav-active bg-[var(--accent-bg)] font-semibold admin-accent-text'
              : 'text-[var(--text-muted)] hover:bg-[var(--accent-bg)] hover:text-[var(--text)]'
          }`}
        >
          {item.label}
        </Link>
      ))}
    </aside>
  )
}
