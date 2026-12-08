'use client'

import { useTheme } from 'next-themes'
import { useI18n } from '@/components/i18n/I18nProvider'
import { useHydrated } from './useHydrated'

export function ThemeToggle({ className = '' }: { className?: string }) {
  const { theme, setTheme } = useTheme()
  const { t } = useI18n()
  // The theme is only known in the browser: nothing in the server's HTML, to avoid a hydration mismatch
  const hydrated = useHydrated()
  if (!hydrated) return null

  const isDark = theme === 'dark'

  return (
    <button
      onClick={() => setTheme(isDark ? 'light' : 'dark')}
      className={`rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] px-2 py-1 text-xs text-[var(--text-muted)] transition hover:text-[var(--text)] md:px-3 md:py-1.5 md:text-sm ${className}`}
      aria-label={t('theme.toggle')}
    >
      {isDark ? t('theme.light') : t('theme.dark')}
    </button>
  )
}
