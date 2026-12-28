import Link from 'next/link'
import { redirect } from 'next/navigation'
import { NextResponse } from 'next/server'
import { userSession } from '@/lib/user-session'
import { getT } from '@/lib/i18n/server'
import { Topbar } from '@/components/shared/Topbar'
import { ProfileForm } from '@/components/profile/ProfileForm'

export default async function ProfilePage() {
  // O layout só confere o token: a conta apagada é barrada aqui
  const user = await userSession()
  if (user instanceof NextResponse) redirect('/login')
  const t = await getT()

  return (
    <div className="flex min-h-screen flex-col" style={{ background: 'var(--bg)' }}>
      <Topbar username={user.username} isAdmin={Boolean(user.is_admin)} />
      <main className="mx-auto w-full max-w-md px-4 py-10 md:py-14">
        <Link href="/" className="text-sm text-[var(--text-muted)] transition hover:text-[var(--text)]">
          ← {t('profile.back')}
        </Link>
        <h1 className="font-display mt-4 mb-8 text-4xl text-[var(--text)]">{t('profile.title')}</h1>
        <ProfileForm username={user.username} displayName={user.display_name ?? null} />
      </main>
    </div>
  )
}
