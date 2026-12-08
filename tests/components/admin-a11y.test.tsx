// @vitest-environment jsdom
// O admin pelo teclado e no tema claro. As linhas das tabelas abrem o painel com Enter e Espaço;
// fechar o painel devolve o foco à linha que o abriu, nunca ao body. Abaixo do `md`, o painel ocupa
// o `main` inteiro (no desktop, a faixa de baixo de antes). O texto colorido usa as classes de
// `globals.css` com uma cor por tema, não os tons claros do Tailwind.
import React from 'react'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { render, cleanup, screen, fireEvent, act, within } from '@testing-library/react'

vi.mock('@/components/i18n/I18nProvider', async () => {
  const { getDict, translate } = await import('@/lib/i18n')
  const dict = getDict('pt-BR')
  return {
    useI18n: () => ({
      t: (k: string, vars?: Record<string, string | number>) => translate(dict, k, vars),
      locale: 'pt-BR',
    }),
  }
})
vi.mock('next/navigation', () => ({ usePathname: () => '/admin' }))
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}))
vi.mock('@/components/shared/Topbar', () => ({ Topbar: () => null }))

import { AdminPageClient } from '@/components/admin/AdminPageClient'
import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import { UsersTable } from '@/components/admin/UsersTable'
import { VaultsTable } from '@/components/admin/VaultsTable'
import { UserDetailPanel } from '@/components/admin/UserDetailPanel'
import { VaultDetailPanel } from '@/components/admin/VaultDetailPanel'
import { AdminSidebar } from '@/components/admin/AdminSidebar'
import { useReturnFocus } from '@/components/admin/useReturnFocus'
import type { UserPublic, VaultConfig } from '@/types'
import type { VaultRow } from '@/lib/vault-admin'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const cls = (el: Element | null) => new Set((el?.getAttribute('class') ?? '').split(/\s+/).filter(Boolean))

const users: UserPublic[] = [
  { id: 1, username: 'admin', displayName: null, isAdmin: true, createdAt: '2026-01-01T00:00:00Z', vaults: [] },
  { id: 2, username: 'reader', displayName: null, isAdmin: false, createdAt: '2026-01-02T00:00:00Z', vaults: [{ slug: 'my-vault', level: 'editor' }] },
]
const vaultRows = [
  { slug: 'my-vault', name: 'my-vault', path: 'vault-a', pageCount: 1, builtAt: null },
  { slug: 'test-vault', name: 'test-vault', path: 'vault-b', pageCount: 1, builtAt: null },
] as VaultRow[]
const vaults = vaultRows as VaultConfig[]

const bodyRows = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLTableRowElement>('tbody tr'))
const press = async (b: HTMLElement) => {
  b.focus()
  await act(async () => { fireEvent.click(b) })
}
const key = async (el: HTMLElement, k: string) => {
  let prevented = false
  await act(async () => { prevented = !fireEvent.keyDown(el, { key: k }) })
  return prevented
}

describe('as linhas das tabelas pelo teclado', () => {
  const tables = [
    ['usuários', (onSelect: (x: unknown) => void) => <UsersTable users={users} selectedId={null} onSelect={onSelect} />],
    ['vaults', (onSelect: (x: unknown) => void) => <VaultsTable vaults={vaultRows} selectedSlug={null} onSelect={onSelect} />],
  ] as const

  for (const [name, table] of tables) {
    it(`${name}: cada linha entra no Tab e abre com Enter e Espaço; o Espaço não rola a página`, async () => {
      const onSelect = vi.fn()
      const { container } = render(table(onSelect))
      const [first, second] = bodyRows(container)
      expect(first.tabIndex).toBe(0)
      expect(cls(first).has('admin-row')).toBe(true)
      expect(await key(first, 'Enter')).toBe(true)
      expect(onSelect).toHaveBeenCalledTimes(1)
      expect(await key(second, ' ')).toBe(true)
      expect(onSelect).toHaveBeenCalledTimes(2)
      // Outra tecla não abre nem é engolida.
      expect(await key(first, 'a')).toBe(false)
      expect(onSelect).toHaveBeenCalledTimes(2)
    })
  }
})

describe('o painel abaixo do md ocupa o main; no md, a faixa de baixo', () => {
  it('usuário (40vh) e vault (46vh)', () => {
    const panels = [
      [render(<UserDetailPanel user={null} vaults={vaults} onClose={() => {}} onSaved={() => {}} />), 'md:h-[40vh]'],
      [render(<VaultDetailPanel vault={null} onClose={() => {}} onSaved={() => {}} />), 'md:h-[46vh]'],
    ] as const
    for (const [{ container, unmount }, height] of panels) {
      const panel = container.firstElementChild as HTMLElement
      const c = cls(panel)
      for (const k of ['absolute', 'inset-0', 'md:top-auto', height]) expect(c.has(k), k).toBe(true)
      expect(panel.style.height).toBe('')
      unmount()
    }
  })
})

// Abaixo do `md` o painel cobre o `main`: o foco vai para o título dele ao abrir, e a barra e a
// tabela que ficam atrás saem do Tab e da árvore de acessibilidade (`max-md:invisible`).
describe('abrir o painel leva o foco a ele; abaixo do md, o que fica atrás sai do Tab', () => {
  const hidden = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('main > div')).filter((d) => cls(d).has('max-md:invisible')).length

  for (const [name, page] of [
    ['usuários', () => <AdminPageClient initialUsers={users} vaults={vaults} currentUsername="admin" isAdmin />],
    ['vaults', () => <VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />],
  ] as const) {
    it(`${name}: Enter na linha foca o título do painel; outra linha também; fechar devolve tudo`, async () => {
      const { container } = render(page())
      expect(hidden(container)).toBe(0)
      const row = bodyRows(container)[1]
      row.focus()
      await key(row, 'Enter')
      const title = screen.getByRole('heading', { level: 3 })
      expect(document.activeElement).toBe(title)
      expect(title.tabIndex).toBe(-1)
      // A barra e a tabela; o painel, não.
      expect(hidden(container)).toBe(2)
      // No desktop a tabela segue visível: outra linha troca o item e o foco vai de novo ao painel.
      bodyRows(container)[0].focus()
      await key(bodyRows(container)[0], 'Enter')
      expect(document.activeElement).toBe(screen.getByRole('heading', { level: 3 }))
      await press(screen.getByRole('button', { name: '✕' }))
      expect(hidden(container)).toBe(0)
      expect(document.activeElement).toBe(bodyRows(container)[0])
    })
  }
})

describe('fechar o painel devolve o foco à linha que o abriu', () => {
  it('usuários: Enter na linha, ✕, o foco na linha; Cancelar também', async () => {
    const { container } = render(<AdminPageClient initialUsers={users} vaults={vaults} currentUsername="admin" isAdmin />)
    const row = bodyRows(container)[1]
    row.focus()
    await key(row, 'Enter')
    expect(screen.getByRole('heading', { level: 3 })).not.toBeNull()
    await press(screen.getByRole('button', { name: '✕' }))
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
    expect(document.activeElement).toBe(bodyRows(container)[1])
    await key(bodyRows(container)[1], ' ')
    await press(screen.getByRole('button', { name: 'Cancelar' }))
    expect(document.activeElement).toBe(bodyRows(container)[1])
  })

  it('vaults: Enter na linha, ✕ e Cancelar devolvem o foco à linha', async () => {
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    const row = bodyRows(container)[0]
    row.focus()
    await key(row, 'Enter')
    await press(screen.getByRole('button', { name: '✕' }))
    expect(document.activeElement).toBe(bodyRows(container)[0])
    await key(bodyRows(container)[0], 'Enter')
    await press(screen.getByRole('button', { name: 'Cancelar' }))
    expect(document.activeElement).toBe(bodyRows(container)[0])
  })

  it('salvar recarrega a lista e o foco volta à mesma linha', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, json: async () => (url === '/api/admin/users' ? { users: users.map((u) => ({ ...u })) } : {}),
    })))
    const { container } = render(<AdminPageClient initialUsers={users} vaults={vaults} currentUsername="admin" isAdmin />)
    const row = bodyRows(container)[1]
    row.focus()
    await key(row, 'Enter')
    await press(screen.getByRole('button', { name: 'Salvar' }))
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
    expect(document.activeElement).toBe(bodyRows(container)[1])
  })

  it('a linha sumiu (o item foi excluído): o foco vai ao primeiro botão do main', async () => {
    const confirmSpy = vi.fn(() => true)
    vi.stubGlobal('confirm', confirmSpy)
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, json: async () => (url === '/api/admin/users' ? { users: [users[0]] } : {}),
    })))
    const { container } = render(<AdminPageClient initialUsers={users} vaults={vaults} currentUsername="admin" isAdmin />)
    const row = bodyRows(container)[1]
    row.focus()
    await key(row, 'Enter')
    // A confirmação é a do painel (tests/components/admin-delete-confirm.test.tsx), não o confirm().
    await press(screen.getByRole('button', { name: /Excluir usuário/ }))
    await press(within(screen.getByRole('alertdialog')).getByRole('button', { name: /Excluir usuário/ }))
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
    expect(bodyRows(container)).toHaveLength(1)
    expect(document.activeElement).toBe(within(container.querySelector('main')!).getAllByRole('button')[0])
  })
})

// No StrictMode (o dev do Next), o React desmonta e remonta na montagem: essa desmontagem simulada
// não pode mandar o foco ao primeiro botão do `main` (o painel continua na tela).
describe('useReturnFocus no StrictMode', () => {
  function Panel() {
    const ref = React.useRef<HTMLDivElement>(null)
    useReturnFocus(ref)
    return <div ref={ref}>painel</div>
  }

  it('a montagem com o foco no body não move o foco', async () => {
    ;(document.activeElement as HTMLElement | null)?.blur()
    render(
      <React.StrictMode>
        <main><button type="button">primeiro</button><Panel /></main>
      </React.StrictMode>,
    )
    await act(async () => { await Promise.resolve() })
    expect(document.activeElement).toBe(document.body)
  })
})

// Os tons claros do Tailwind (300 e 400) como texto davam de 1,3 a 2,9:1 no tema claro; o `dark:`
// do Tailwind segue a mídia, não a classe `.dark` do next-themes.
describe('o texto colorido do admin e do login usa as classes por tema', () => {
  const files = ['components/admin', 'components/login'].flatMap((dir) =>
    readdirSync(join(process.cwd(), dir)).filter((f) => f.endsWith('.tsx')).map((f) => `${dir}/${f}`),
  )

  it('nenhum tom claro do Tailwind como cor de texto', () => {
    const found = files.flatMap((f) =>
      [...readFileSync(join(process.cwd(), f), 'utf8').matchAll(/text-(?:indigo|red|emerald)-[34]00\b/g)].map((m) => `${f}: ${m[0]}`),
    )
    expect(found).toEqual([])
  })

  it('o ativo da barra lateral, o selo e os chips usam a classe da cor de destaque', () => {
    const { container, unmount } = render(<AdminSidebar />)
    const active = container.querySelector('a[href="/admin"]')!
    expect(cls(active).has('admin-accent-text')).toBe(true)
    unmount()
    render(<UsersTable users={users} selectedId={null} onSelect={() => {}} />)
    expect(cls(screen.getByText('Admin')).has('admin-accent-text')).toBe(true)
    expect(cls(screen.getByText('my-vault').closest('span')).has('admin-accent-text')).toBe(true)
  })
})
