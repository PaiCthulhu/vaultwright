// @vitest-environment jsdom
// O Excluir dos painéis do admin confirma dentro do painel, nunca com o `confirm()` do navegador, e
// o foco nunca cai no body: abrir leva o foco ao Cancelar da confirmação; Cancelar e Esc a fecham e
// devolvem o foco ao Excluir; uma falha deixa a confirmação na tela com a mensagem e o foco no
// Excluir dela; excluir de fato recarrega a lista, fecha o painel e o `useReturnFocus` cuida do foco.
import React from 'react'
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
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

import { UserDetailPanel } from '@/components/admin/UserDetailPanel'
import { VaultDetailPanel } from '@/components/admin/VaultDetailPanel'
import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import type { UserPublic, VaultConfig } from '@/types'
import type { VaultRow } from '@/lib/vault-admin'

const confirmSpy = vi.fn(() => {
  throw new Error('confirm() do navegador não pode ser usado')
})

beforeEach(() => {
  confirmSpy.mockClear()
  vi.stubGlobal('confirm', confirmSpy)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const user: UserPublic = {
  id: 2, username: 'reader', displayName: null, isAdmin: false, createdAt: '2026-01-02T00:00:00Z',
  vaults: [{ slug: 'my-vault', level: 'reader' }],
}
const otherUser: UserPublic = { ...user, id: 3, username: 'writer' }
const vaultRows = [
  { slug: 'my-vault', name: 'my-vault', path: 'vault-a', pageCount: 1, builtAt: null },
  { slug: 'test-vault', name: 'test-vault', path: 'vault-b', pageCount: 1, builtAt: null },
] as VaultRow[]
const vaults = vaultRows as VaultConfig[]

type Answer = { ok: boolean; status: number; body: unknown }
const reply = ({ ok, status, body }: Answer) => ({ ok, status, json: async () => body }) as unknown as Response

// Como no navegador: o clique foca o botão antes de agir.
const press = async (b: HTMLElement) => {
  b.focus()
  await act(async () => { fireEvent.click(b) })
}
const esc = async (el: Element) => {
  await act(async () => { fireEvent.keyDown(el, { key: 'Escape' }) })
}
// O Excluir fica desligado durante o pedido, e o Chrome tira o foco de um botão desligado. O jsdom
// não tira: o teste passa o foco a um botão de fora e o remove, o que o deixa no body.
const dropFocus = () => {
  const tmp = document.createElement('button')
  document.body.appendChild(tmp)
  tmp.focus()
  tmp.remove()
  expect(document.activeElement).toBe(document.body)
}

const PANELS = [
  {
    name: 'usuário',
    deleteName: /Excluir usuário/,
    question: 'Deletar usuário "reader"?',
    url: '/api/admin/users/2',
    failed: 'Falha ao excluir',
    network: 'Erro de rede ao excluir',
    otherValue: 'writer',
    element: (onSaved: () => void, other = false) => (
      <UserDetailPanel user={other ? otherUser : user} vaults={vaults} onClose={() => {}} onSaved={onSaved} />
    ),
  },
  {
    name: 'vault',
    deleteName: /Excluir vault/,
    question: 'Excluir o vault "my-vault"? Isso remove o vault da configuração e apaga os dados de build (data/my-vault).',
    url: '/api/admin/vaults/my-vault',
    failed: 'Falha ao excluir',
    network: 'Erro de rede ao excluir',
    otherValue: 'test-vault',
    element: (onSaved: () => void, other = false) => (
      <VaultDetailPanel vault={vaultRows[other ? 1 : 0]} onClose={() => {}} onSaved={onSaved} />
    ),
  },
] as const

for (const p of PANELS) {
  describe(`painel do ${p.name}: o Excluir confirma dentro do painel`, () => {
    const mount = (onSaved: () => void) => render(p.element(onSaved))
    const deleteBtn = () => screen.getByRole('button', { name: p.deleteName })
    const dialog = () => screen.getByRole('alertdialog')
    const confirmBtn = () => within(dialog()).getByRole<HTMLButtonElement>('button', { name: p.deleteName })
    const cancelBtn = () => within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Cancelar' })

    it('abrir mostra a pergunta de hoje, sem `confirm()` e sem pedido; o foco vai ao Cancelar da confirmação', async () => {
      const fetchSpy = vi.fn()
      vi.stubGlobal('fetch', fetchSpy)
      mount(() => {})
      expect(screen.queryByRole('alertdialog')).toBeNull()
      await press(deleteBtn())
      expect(confirmSpy).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
      // A pergunta é o nome da confirmação (e está escrita nela).
      expect(screen.getByRole('alertdialog', { name: p.question })).toBe(dialog())
      expect(within(dialog()).getByText(p.question)).not.toBeNull()
      expect(document.activeElement).toBe(cancelBtn())
      // A confirmação toma o lugar dos botões do rodapé: um Cancelar só, o dela.
      expect(screen.getAllByRole('button', { name: 'Cancelar' })).toHaveLength(1)
      expect(screen.getAllByRole('button', { name: p.deleteName })).toHaveLength(1)
    })

    // A confirmação fica no rodapé, sobre o --bg-secondary do painel: o Excluir dela usa as cores do
    // Excluir de antes, que tests/lib/text-contrast-css.test.ts mede ali (.admin-danger-text sobre o
    // red-500/15 e, no hover, o /25), e o Cancelar, as do Cancelar do rodapé. O `not-aria-disabled:` do
    // hover do rodapé (nada realça um botão em pedido) não conta: a confirmação nunca fica aria-disabled.
    it('os botões da confirmação têm as cores dos botões do rodapé', async () => {
      mount(() => {})
      const colors = (el: Element) =>
        (el.getAttribute('class') ?? '').replace(/not-aria-disabled:/g, '').split(/\s+/).filter((c) => /red|danger|text-|bg-|border/.test(c)).sort()
      const footerDelete = colors(deleteBtn())
      const footerCancel = colors(screen.getByRole('button', { name: 'Cancelar' }))
      expect(footerDelete).toContain('admin-danger-text')
      await press(deleteBtn())
      expect(colors(confirmBtn())).toEqual(footerDelete)
      expect(colors(cancelBtn())).toEqual(footerCancel)
    })

    it('Cancelar fecha e devolve o foco ao Excluir', async () => {
      mount(() => {})
      await press(deleteBtn())
      await press(cancelBtn())
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(document.activeElement).toBe(deleteBtn())
    })

    it('Esc fecha e devolve o foco ao Excluir', async () => {
      mount(() => {})
      await press(deleteBtn())
      expect(document.activeElement).toBe(cancelBtn())
      await esc(document.activeElement!)
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(document.activeElement).toBe(deleteBtn())
    })

    it('confirmar manda o DELETE e chama onSaved', async () => {
      const fetchSpy = vi.fn(async () => reply({ ok: true, status: 200, body: { success: true } }))
      vi.stubGlobal('fetch', fetchSpy)
      const onSaved = vi.fn()
      mount(onSaved)
      await press(deleteBtn())
      await press(confirmBtn())
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(fetchSpy).toHaveBeenCalledWith(p.url, expect.objectContaining({ method: 'DELETE' }))
      expect(onSaved).toHaveBeenCalledTimes(1)
      expect(confirmSpy).not.toHaveBeenCalled()
    })

    it('durante o pedido os botões ficam desligados e o Esc não fecha; a falha deixa a confirmação com a mensagem e o foco no Excluir dela', async () => {
      let answer!: (a: Answer) => void
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { answer = (a) => r(reply(a)) })))
      const onSaved = vi.fn()
      mount(onSaved)
      await press(deleteBtn())
      await press(confirmBtn())
      expect(within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Excluindo…' }).disabled).toBe(true)
      expect(cancelBtn().disabled).toBe(true)
      await esc(dialog())
      expect(screen.queryByRole('alertdialog')).not.toBeNull()
      dropFocus()
      await act(async () => { answer({ ok: false, status: 500, body: { error: 'disco cheio' } }) })
      expect(onSaved).not.toHaveBeenCalled()
      expect(within(dialog()).getByRole('alert').textContent).toBe('disco cheio')
      expect(document.activeElement).toBe(confirmBtn())
      // O Esc segue fechando, e o foco volta ao Excluir do rodapé.
      await esc(document.activeElement!)
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(document.activeElement).toBe(deleteBtn())
    })

    it('a falha sem mensagem da API e a falha de rede têm o texto do painel', async () => {
      let fail: () => Promise<Response> = async () => reply({ ok: false, status: 500, body: {} })
      vi.stubGlobal('fetch', vi.fn(() => fail()))
      mount(() => {})
      await press(deleteBtn())
      await press(confirmBtn())
      expect(within(dialog()).getByRole('alert').textContent).toBe(p.failed)
      fail = async () => { throw new TypeError('Failed to fetch') }
      await press(confirmBtn())
      expect(within(dialog()).getByRole('alert').textContent).toBe(p.network)
      // Reabrir começa sem a mensagem.
      await press(cancelBtn())
      await press(deleteBtn())
      expect(within(dialog()).queryByRole('alert')).toBeNull()
    })

    it('trocar de item no painel fecha a confirmação', async () => {
      const { rerender } = mount(() => {})
      await press(deleteBtn())
      expect(screen.queryByRole('alertdialog')).not.toBeNull()
      await act(async () => { rerender(p.element(() => {}, true)) })
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(screen.getByRole('button', { name: p.deleteName })).not.toBeNull()
    })

    // O formulário recomeça a cada item: o que foi digitado no anterior não vaza.
    it('trocar de item no painel mostra os dados do item novo, sem o que foi digitado', async () => {
      const { container, rerender } = mount(() => {})
      const field = () => container.querySelector<HTMLInputElement>('input:not([readonly]):not(:disabled)')!
      const before = field().value
      await act(async () => { fireEvent.change(field(), { target: { value: 'digitado' } }) })
      expect(field().value).toBe('digitado')
      await act(async () => { rerender(p.element(() => {}, true)) })
      expect(field().value).toBe(p.otherValue)
      expect(field().value).not.toBe(before)
      // De volta ao primeiro: os dados dele, não o que ficou digitado.
      await act(async () => { rerender(p.element(() => {})) })
      expect(field().value).toBe(before)
    })
  })
}

describe('excluir de fato fecha o painel e o foco vai ao primeiro botão do main', () => {
  it('vaults: a linha do vault excluído sumiu', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      reply({ ok: true, status: 200, body: url === '/api/admin/vaults' ? { vaults: [vaultRows[1]] } : { success: true } }),
    ))
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    const row = container.querySelectorAll<HTMLTableRowElement>('tbody tr')[0]
    row.focus()
    await act(async () => { fireEvent.keyDown(row, { key: 'Enter' }) })
    await press(screen.getByRole('button', { name: /Excluir vault/ }))
    await press(within(screen.getByRole('alertdialog')).getByRole('button', { name: /Excluir vault/ }))
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(document.activeElement).toBe(within(container.querySelector('main')!).getAllByRole('button')[0])
    expect(confirmSpy).not.toHaveBeenCalled()
  })
})
