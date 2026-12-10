// @vitest-environment jsdom
// Pedido em andamento nos painéis do admin (salvar, regerar build, excluir): o painel avisa, a troca
// de item fica travada (linhas, + Novo, Gerar todos), sair pergunta dentro do painel, e a resposta de
// um painel que o admin deixou para trás nunca aparece no item novo nem o fecha: só recarrega a lista.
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

import { VaultsPageClient } from '@/components/admin/VaultsPageClient'
import { AdminPageClient } from '@/components/admin/AdminPageClient'
import type { UserPublic, VaultConfig } from '@/types'
import type { VaultRow } from '@/lib/vault-admin'

type Answer = { ok: boolean; status: number; body: unknown }
const reply = ({ ok, status, body }: Answer) => ({ ok, status, json: async () => body }) as unknown as Response
const OK: Answer = { ok: true, status: 200, body: { success: true } }
const FAIL: Answer = { ok: false, status: 500, body: { error: 'erro do servidor' } }

const vaultRows = [
  { slug: 'my-vault', name: 'my-vault', path: 'vault-a', pageCount: 1, builtAt: null },
  { slug: 'test-vault', name: 'test-vault', path: 'vault-b', pageCount: 1, builtAt: null },
] as VaultRow[]
const vaultConfigs = vaultRows as VaultConfig[]
const userA: UserPublic = {
  id: 2, username: 'reader', displayName: null, isAdmin: false, createdAt: '2026-01-02T00:00:00Z', vaults: [],
}
const userB: UserPublic = { ...userA, id: 3, username: 'writer' }

// `fetch` por "MÉTODO url": o que não tem rota responde ok. `hold` segura a resposta até o teste dá-la.
let calls: string[]
let routes: Map<string, () => Promise<Response>>
const hold = (key: string) => {
  let answer!: (a: Answer) => void
  routes.set(key, () => new Promise<Response>((r) => { answer = (a) => r(reply(a)) }))
  return (a: Answer) => answer(a)
}
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const settle = async (answer: (a: Answer) => void, a: Answer) => {
  await act(async () => { answer(a) })
  await flush()
}

// Cliques que chegaram à bolha do document (os que não foram segurados): cancelados, porque o jsdom
// não navega.
let seen: Element[] = []
const bubble = (e: Event) => {
  seen.push(e.target as Element)
  e.preventDefault()
}

beforeEach(() => {
  calls = []
  seen = []
  routes = new Map()
  document.addEventListener('click', bubble)
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    calls.push(key)
    return routes.get(key)?.() ?? Promise.resolve(reply(OK))
  }))
})
afterEach(() => {
  document.removeEventListener('click', bubble)
  cleanup()
  vi.unstubAllGlobals()
})

// Como no navegador: o clique foca o botão antes de agir.
const press = async (b: HTMLElement) => {
  b.focus()
  await act(async () => { fireEvent.click(b) })
}
const heading = () => screen.getByRole('heading', { level: 3 }).textContent
const rows = (c: HTMLElement) => [...c.querySelectorAll<HTMLTableRowElement>('tbody tr')]
const QUESTION_SAVE = 'Sair agora? As alterações podem ainda não ter sido salvas.'

const PAGES = [
  {
    name: 'vaults',
    titleA: 'Editar — my-vault',
    titleB: 'Editar — test-vault',
    saveKey: 'PATCH /api/admin/vaults/my-vault',
    listKey: 'GET /api/admin/vaults',
    setList: () => routes.set('GET /api/admin/vaults', async () => reply({ ...OK, body: { vaults: vaultRows } })),
    newBtn: '+ Novo vault',
    link: '📚 Vaults',
    mount: () => render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />),
  },
  {
    name: 'usuários',
    titleA: 'Editar — reader',
    titleB: 'Editar — writer',
    saveKey: 'PUT /api/admin/users/2',
    listKey: 'GET /api/admin/users',
    setList: () => routes.set('GET /api/admin/users', async () => reply({ ...OK, body: { users: [userA, userB] } })),
    newBtn: '+ Novo usuário',
    link: '👥 Usuários',
    mount: () =>
      render(<AdminPageClient initialUsers={[userA, userB]} vaults={vaultConfigs} currentUsername="admin" isAdmin />),
  },
] as const

for (const p of PAGES) {
  describe(`${p.name}: pedido pendente no painel`, () => {
    // Abre o item `i`, e (com `start`) começa a salvar segurando a resposta do PUT/PATCH.
    const open = async (c: HTMLElement, i: number) => {
      await act(async () => { fireEvent.click(rows(c)[i]) })
    }
    const startSave = async (c: HTMLElement) => {
      p.setList()
      const answer = hold(p.saveKey)
      await open(c, 0)
      await press(screen.getByRole('button', { name: 'Salvar' }))
      return answer
    }
    const newBtn = () => screen.getByRole<HTMLButtonElement>('button', { name: p.newBtn })

    it('salvar pendente: aviso no painel; linhas e + Novo desligados; clicar na linha do outro item não troca', async () => {
      const { container } = p.mount()
      await startSave(container)
      expect(screen.getByRole('status').textContent).toBe('Aguarde: as alterações estão sendo salvas.')
      for (const r of rows(container)) expect(r.getAttribute('aria-disabled')).toBe('true')
      expect(rows(container)[1].className).toContain('admin-row-disabled')
      expect(newBtn().disabled).toBe(true)
      if (p.name === 'vaults') {
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Gerar build de todos' }).disabled).toBe(true)
      }
      await press(rows(container)[1])
      await act(async () => { fireEvent.keyDown(rows(container)[1], { key: 'Enter' }) })
      expect(heading()).toBe(p.titleA)
    })

    it('✕ pendente pergunta; Ficar mantém o painel', async () => {
      const { container } = p.mount()
      await startSave(container)
      const close = screen.getByRole('button', { name: '✕' })
      await press(close)
      const dialog = screen.getByRole('alertdialog', { name: QUESTION_SAVE })
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Ficar' }))
      await press(within(dialog).getByRole('button', { name: 'Ficar' }))
      expect(screen.queryByRole('alertdialog')).toBeNull()
      expect(heading()).toBe(p.titleA)
      expect(document.activeElement).toBe(close)
    })

    it('Cancelar pendente pergunta', async () => {
      const { container } = p.mount()
      await startSave(container)
      await press(screen.getByRole('button', { name: 'Cancelar' }))
      expect(screen.getByRole('alertdialog', { name: QUESTION_SAVE })).not.toBeNull()
      expect(heading()).toBe(p.titleA)
    })

    it('link da lateral pendente pergunta; Sair mesmo assim deixa o clique passar', async () => {
      const { container } = p.mount()
      await startSave(container)
      const link = screen.getByRole('link', { name: p.link })
      seen = []
      await press(link)
      expect(seen).toEqual([])
      expect(screen.getByRole('alertdialog', { name: QUESTION_SAVE })).not.toBeNull()
      await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
      expect(seen.filter((el) => el === link)).toHaveLength(1)
    })

    // Sair mesmo assim desmonta o painel de A: o que isto prende é a trava e a desmontagem, não a ref `left`.
    it('depois de sair e abrir B, a falha tardia do salvar de A não aparece no painel de B', async () => {
      const { container } = p.mount()
      const answer = await startSave(container)
      await press(screen.getByRole('button', { name: '✕' }))
      await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
      expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
      await open(container, 1)
      expect(heading()).toBe(p.titleB)
      await settle(answer, FAIL)
      expect(screen.queryByText('erro do servidor')).toBeNull()
      expect(heading()).toBe(p.titleB)
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Salvar' }).disabled).toBe(false)
    })

    // A lista recarrega pelo `onRefresh` do painel deixado, e o painel de B não fecha.
    it('depois de sair e abrir B, o salvar tardio de A recarrega a lista e não fecha o painel de B', async () => {
      const { container } = p.mount()
      const answer = await startSave(container)
      await press(screen.getByRole('button', { name: '✕' }))
      await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
      await open(container, 1)
      expect(calls).not.toContain(p.listKey)
      await settle(answer, OK)
      expect(calls).toContain(p.listKey)
      expect(heading()).toBe(p.titleB)
    })

    it('salvar pendente: o foco fica no Salvar, que tem aria-disabled e não manda um segundo pedido num novo clique', async () => {
      const { container } = p.mount()
      const answer = await startSave(container)
      const save = screen.getByRole<HTMLButtonElement>('button', { name: /Salvando/ })
      expect(document.activeElement).toBe(save)
      expect(save.getAttribute('aria-disabled')).toBe('true')
      expect(save.disabled).toBe(false)
      await press(save)
      expect(calls.filter((c) => c === p.saveKey)).toHaveLength(1)
      expect(document.activeElement).toBe(save)
      await settle(answer, FAIL)
      expect(save.hasAttribute('aria-disabled')).toBe(false)
      expect(document.activeElement).toBe(save)
    })

    it('terminado o pedido, a tabela volta a responder', async () => {
      const { container } = p.mount()
      const answer = await startSave(container)
      await settle(answer, FAIL)
      expect(screen.getByText('erro do servidor')).not.toBeNull()
      for (const r of rows(container)) expect(r.hasAttribute('aria-disabled')).toBe(false)
      expect(newBtn().disabled).toBe(false)
      await open(container, 1)
      expect(heading()).toBe(p.titleB)
    })
  })
}

describe('StrictMode', () => {
  it('salvar com sucesso fecha o painel e libera a tabela depois da desmontagem simulada', async () => {
    const { container } = render(
      <React.StrictMode>
        <VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />
      </React.StrictMode>,
    )
    routes.set('GET /api/admin/vaults', async () => reply({ ...OK, body: { vaults: vaultRows } }))
    const answer = hold('PATCH /api/admin/vaults/my-vault')
    await act(async () => { fireEvent.click(rows(container)[0]) })
    await press(screen.getByRole('button', { name: 'Salvar' }))
    await settle(answer, OK)
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
    for (const r of rows(container)) expect(r.hasAttribute('aria-disabled')).toBe(false)
  })
})

describe('vaults: regerar build pendente', () => {
  const REBUILD = 'POST /api/admin/vaults/my-vault/rebuild'
  const startRebuild = async (c: HTMLElement) => {
    routes.set('GET /api/admin/vaults', async () => reply({ ...OK, body: { vaults: vaultRows } }))
    const answer = hold(REBUILD)
    await act(async () => { fireEvent.click(rows(c)[0]) })
    await press(screen.getByRole('button', { name: 'Regerar build' }))
    return answer
  }
  const built: Answer = { ok: true, status: 200, body: { ok: true, output: 'pronto' } }

  it('o aviso é o do build e a pergunta é a do build', async () => {
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    await startRebuild(container)
    expect(screen.getByRole('status').textContent).toBe('Aguarde: o build está rodando e pode levar alguns minutos.')
    await press(screen.getByRole('button', { name: '✕' }))
    expect(screen.getByRole('alertdialog', { name: /O build continua rodando/ })).not.toBeNull()
  })

  // Sair mesmo assim desmonta o painel de A: o que isto prende é a trava e a desmontagem, não a ref `left`.
  it('depois de sair e abrir B, o build tardio de A não deixa mensagem nem botão desligado no painel de B', async () => {
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    const answer = await startRebuild(container)
    await press(screen.getByRole('button', { name: '✕' }))
    await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
    await act(async () => { fireEvent.click(rows(container)[1]) })
    expect(heading()).toBe('Editar — test-vault')
    await settle(answer, built)
    expect(screen.queryByText(/Build concluído/)).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Regerar build' }).disabled).toBe(false)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Salvar' }).disabled).toBe(false)
    expect(heading()).toBe('Editar — test-vault')
  })

  it('regerar build recarrega a lista sem fechar o painel', async () => {
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    const answer = await startRebuild(container)
    expect(calls).not.toContain('GET /api/admin/vaults')
    await settle(answer, built)
    expect(calls).toContain('GET /api/admin/vaults')
    expect(heading()).toBe('Editar — my-vault')
    expect(screen.getByText(/Build concluído/)).not.toBeNull()
    for (const r of rows(container)) expect(r.hasAttribute('aria-disabled')).toBe(false)
  })

  it('regerar build pendente: o foco fica no botão, com aria-disabled, e um segundo clique não manda outro POST', async () => {
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    const answer = await startRebuild(container)
    const rebuild = screen.getByRole<HTMLButtonElement>('button', { name: /Gerando…/ })
    expect(document.activeElement).toBe(rebuild)
    expect(rebuild.getAttribute('aria-disabled')).toBe('true')
    expect(rebuild.disabled).toBe(false)
    await press(rebuild)
    expect(calls.filter((c) => c === REBUILD)).toHaveLength(1)
    expect(document.activeElement).toBe(rebuild)
    await settle(answer, built)
    const back = screen.getByRole<HTMLButtonElement>('button', { name: 'Regerar build' })
    expect(back.hasAttribute('aria-disabled')).toBe(false)
    expect(document.activeElement).toBe(back)
  })

  it('no vault novo o Regerar build segue disabled', async () => {
    render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    await press(screen.getByRole('button', { name: '+ Novo vault' }))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Regerar build' }).disabled).toBe(true)
  })

  it('um build recusado (429) não recarrega a lista', async () => {
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    const answer = await startRebuild(container)
    await settle(answer, { ok: false, status: 429, body: { retryAfterMs: 2000 } })
    expect(calls).not.toContain('GET /api/admin/vaults')
  })
})

describe('usuários: criar pendente', () => {
  it('sair mesmo assim, o usuário é criado e as permissões falham: a lista recarrega', async () => {
    routes.set('GET /api/admin/users', async () => reply({ ...OK, body: { users: [userA, userB] } }))
    routes.set('PUT /api/admin/users/9/permissions', async () => reply(FAIL))
    const answer = hold('POST /api/admin/users')
    const { container } = render(
      <AdminPageClient initialUsers={[userA, userB]} vaults={vaultConfigs} currentUsername="admin" isAdmin />,
    )
    await press(screen.getByRole('button', { name: '+ Novo usuário' }))
    const inputs = container.querySelectorAll('input')
    await act(async () => {
      fireEvent.change(inputs[0], { target: { value: 'novo' } })
      fireEvent.change(inputs[2], { target: { value: 'segredo' } })
    })
    await press(screen.getByRole('button', { name: 'Salvar' }))
    await press(screen.getByRole('button', { name: '✕' }))
    await press(screen.getByRole('button', { name: 'Sair mesmo assim' }))
    expect(calls).not.toContain('GET /api/admin/users')
    await settle(answer, { ...OK, body: { user: { id: 9, username: 'novo' } } })
    expect(calls).toContain('PUT /api/admin/users/9/permissions')
    expect(calls).toContain('GET /api/admin/users')
  })
})

describe('usuários: excluir pendente', () => {
  it('Excluir e a confirmação desligados; ✕ pergunta com o texto da exclusão', async () => {
    routes.set('GET /api/admin/users', async () => reply({ ...OK, body: { users: [userA, userB] } }))
    const answer = hold('DELETE /api/admin/users/2')
    const { container } = render(
      <AdminPageClient initialUsers={[userA, userB]} vaults={vaultConfigs} currentUsername="admin" isAdmin />,
    )
    await act(async () => { fireEvent.click(rows(container)[0]) })
    await press(screen.getByRole('button', { name: /Excluir usuário/ }))
    await press(within(screen.getByRole('alertdialog')).getByRole('button', { name: /Excluir usuário/ }))
    const confirm = within(screen.getByRole('alertdialog')).getByRole<HTMLButtonElement>('button', { name: 'Excluindo…' })
    expect(confirm.disabled).toBe(true)
    expect(screen.queryByRole('status')).toBeNull()
    for (const r of rows(container)) expect(r.getAttribute('aria-disabled')).toBe('true')

    await press(screen.getByRole('button', { name: '✕' }))
    expect(screen.getByRole('alertdialog', { name: 'Sair agora? A exclusão pode ainda não ter terminado.' })).not.toBeNull()
    await press(screen.getByRole('button', { name: 'Ficar' }))
    expect(screen.getByRole('alertdialog', { name: /Deletar usuário/ })).not.toBeNull()

    await settle(answer, OK)
    expect(calls).toContain('GET /api/admin/users')
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
  })
})

describe('vaults: Gerar todos com um painel aberto atrás', () => {
  it('ao terminar, recarrega a lista sem fechar o painel nem perder o que foi digitado', async () => {
    routes.set('GET /api/admin/vaults', async () => reply({ ...OK, body: { vaults: vaultRows } }))
    const { container } = render(<VaultsPageClient initialVaults={vaultRows} currentUsername="admin" isAdmin />)
    await act(async () => { fireEvent.click(rows(container)[0]) })
    const description = container.querySelector('textarea') as HTMLTextAreaElement
    await act(async () => { fireEvent.change(description, { target: { value: 'texto não salvo' } }) })
    await press(screen.getByRole('button', { name: 'Gerar build de todos' }))
    await press(screen.getByRole('button', { name: 'Confirmar' }))
    await flush()
    await press(screen.getByRole('button', { name: 'Fechar' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(calls).toContain('GET /api/admin/vaults')
    expect(heading()).toBe('Editar — my-vault')
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('texto não salvo')
  })
})
