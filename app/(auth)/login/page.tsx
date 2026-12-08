import { getT } from '@/lib/i18n/server'
import { ConstellationCanvas } from '@/components/login/ConstellationCanvas'
import { LoginForm } from '@/components/login/LoginForm'
import { BrandMark } from '@/components/shared/BrandMark'
import { ThemeToggle } from '@/components/shared/ThemeToggle'

export default async function LoginPage() {
  const t = await getT()
  return (
    <div className="flex h-screen overflow-hidden">
      {/* Left panel: the night sky of the brand, the same in both themes */}
      <div className="brand-night relative hidden flex-[0_0_58%] overflow-hidden sm:flex">
        <ConstellationCanvas />
        <div className="relative z-10 flex h-full w-full flex-col items-end justify-center px-12 py-14 text-right">
          <BrandMark size={96} className="mb-7" />
          <h1 className="font-display mb-4 text-6xl leading-none">
            {t('login.title')}
          </h1>
          <p className="brand-night-dim max-w-xs text-[1.05rem] leading-relaxed">
            {t('login.tagline')}
          </p>
        </div>
      </div>

      {/* Right panel — form */}
      <div
        className="relative flex flex-1 flex-col items-stretch justify-center border-[var(--border)] px-16 sm:border-l"
        style={{ background: 'var(--bg-secondary)' }}
      >
        <ThemeToggle className="absolute right-5 top-4" />
        {/* Em tela estreita o painel da marca some: o símbolo e o nome vêm para cima do formulário. */}
        <div className="mb-8 flex items-center gap-2.5 text-[var(--text)] sm:hidden">
          <BrandMark variant="small" size={28} />
          <span className="font-display text-2xl leading-none">{t('login.title')}</span>
        </div>
        <LoginForm />
      </div>
    </div>
  )
}
