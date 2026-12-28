import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { verifyToken, COOKIE_NAME } from '@/lib/auth'
import { currentUsername } from '@/lib/db'
import { getVisibleVaults } from '@/lib/vaults'
import { getT } from '@/lib/i18n/server'
import { Topbar } from '@/components/shared/Topbar'
import { VaultCard } from '@/components/vault-list/VaultCard'
import { CelestialSky } from '@/components/vault-list/CelestialSky'

export default async function VaultListPage() {
  const cookieStore = await cookies()
  const token = cookieStore.get(COOKIE_NAME)?.value
  if (!token) redirect('/login')
  const user = await verifyToken(token)
  if (!user) redirect('/login')
  const vaults = getVisibleVaults(user)
  const t = await getT()

  return (
    <div className="flex min-h-screen flex-col" style={{ background: 'var(--bg)' }}>
      <Topbar username={currentUsername(user)} isAdmin={user.isAdmin} />
      <div className="relative flex-1">
      <CelestialSky />
      <main className="relative mx-auto w-full max-w-5xl px-8 py-14">
        <div className="mb-10">
          <h1 className="font-display mb-1.5 text-4xl text-[var(--text)]">{t('vaultList.title')}</h1>
          <p style={{ color: 'var(--text-muted)' }}>{t('vaultList.subtitle')}</p>
        </div>
        {vaults.length === 0 ? (
          <p style={{ color: 'var(--text-muted)' }}>{t('vaultList.empty')}</p>
        ) : (
          <div className="grid gap-6" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))' }}>
            {vaults.map((v) => (
              <VaultCard key={v.slug} {...v} />
            ))}
          </div>
        )}
      </main>
      </div>
    </div>
  )
}
